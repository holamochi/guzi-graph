// 工作区：本地工作区是用户自己的文件夹；云端工作区的文件在谷子云上，
// 在这台电脑上有一份同步副本（userData/cloud-workspaces/<用户>/<工作区>/files），
// 离线时照常打开和保存，联网后自动同步。
//
// 同步以「上次同步时两边的样子」（sync.json）为准，分别判断本地和云端改了什么：
// 只有一边改过就更新另一边；两边都改过，云端的留在原位置，本地的另存一份。
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

const { translate } = require("./i18n/i18n.cjs");
const {
  atomicWrite,
  categoryParts,
  DOCUMENT_EXTENSIONS,
  inside,
} = require("./storage.cjs");

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_PASSES = 5;
const POLL_INTERVAL = 5 * 60_000;
const RECONNECT_MIN = 2000;
const RECONNECT_MAX = 60_000;
const RETRY_DELAY = 10_000;

const hashOf = (content) => createHash("sha256").update(content).digest("hex");
const keyOf = (value) => value.normalize("NFC").toLowerCase();
const parentOf = (value) => path.posix.dirname(value).replace(/^\.$/, "");
// The server keeps the case of a folder that exists, so only the name counts.
const samePath = (left, right) =>
  keyOf(left) === keyOf(right) &&
  path.posix.basename(left) === path.posix.basename(right);
const isDocument = (name) =>
  DOCUMENT_EXTENSIONS.has(path.extname(name).toLowerCase());
const sleep = (milliseconds, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, milliseconds);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
const readJson = async (file) => {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) {
      throw error;
    }
    return null;
  }
};

/** The canvases, presentations and folders in a directory. */
async function scan(root) {
  const files = [];
  const folders = [];
  const visit = async (directory, parent) => {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const relative = parent ? `${parent}/${entry.name}` : entry.name;
      if (entry.name.startsWith(".")) {
        continue;
      }
      if (entry.isDirectory()) {
        folders.push(relative);
        await visit(path.join(directory, entry.name), relative);
      } else if (entry.isFile() && isDocument(entry.name)) {
        files.push(relative);
      }
    }
  };
  await visit(root, "");
  return { files, folders };
}

class Workspaces {
  constructor({ storage, link = null, trashItem, send, log = console.warn }) {
    this.storage = storage;
    this.link = link;
    this.trashItem = trashItem;
    this.send = send;
    this.log = log;
    this.client = randomUUID();
    this.userId = null;
    this.usage = null;
    this.clouds = new Map();
    this.account = Promise.resolve();
    this.connection = null;
    this.poll = null;
  }

  t(message, params) {
    return translate(this.storage.getSettings().language, message, params);
  }

  async initialize() {
    if (this.link) {
      this.link.on("state", () => void this.followAccount());
    }
    await this.followAccount();
    return this;
  }

  dispose() {
    this.connection?.abort();
    this.connection = null;
    clearInterval(this.poll);
    for (const cloud of this.clouds.values()) {
      clearTimeout(cloud.timer);
    }
  }

  // ---------- 账号 ----------

  followAccount() {
    this.account = this.account
      .then(async () => {
        const { signedIn, user } = this.link?.getState() ?? {};
        const userId = signedIn && ID.test(user?.id) ? user.id : null;
        if (userId !== this.userId) {
          await this.switchAccount(userId);
        }
        this.emit();
      })
      .catch((error) => this.log("[workspaces]", error));
    return this.account;
  }

  async switchAccount(userId) {
    this.dispose();
    this.clouds.clear();
    this.usage = null;
    this.userId = userId;
    const saved = userId ? await readJson(this.listFile()) : null;
    for (const item of Array.isArray(saved) ? saved : []) {
      if (ID.test(item?.id) && typeof item.name === "string") {
        await this.addCloud(item);
      }
    }
    await this.leaveMissingRoot();
    if (userId) {
      this.connect();
      this.poll = setInterval(() => void this.syncAll(), POLL_INTERVAL);
      this.poll.unref?.();
    }
  }

  /** Opens a local workspace if the open one is a cloud workspace that is gone. */
  async leaveMissingRoot() {
    this.storage.mirrorRoots = new Set(
      Array.from(this.clouds.values(), ({ root }) => root),
    );
    const { rootDirectory, workspaces } = this.storage.getSettings();
    if (
      rootDirectory &&
      inside(this.storage.mirrorDirectory, rootDirectory) &&
      !this.storage.mirrorRoots.has(rootDirectory)
    ) {
      for (const { rootDirectory: next } of [
        ...workspaces,
        { rootDirectory: null },
      ]) {
        try {
          this.send("settings", await this.storage.openWorkspace(next));
          return;
        } catch {
          // The directory of this workspace is gone; try the next one.
        }
      }
    }
  }

  listFile() {
    return path.join(
      this.storage.mirrorDirectory,
      this.userId,
      "workspaces.json",
    );
  }

  async saveList() {
    await fs.mkdir(path.dirname(this.listFile()), { recursive: true });
    await atomicWrite(
      this.listFile(),
      JSON.stringify(
        Array.from(this.clouds.values(), ({ id, name }) => ({ id, name })),
      ),
    );
  }

  async addCloud({ id, name }) {
    const directory = path.join(this.storage.mirrorDirectory, this.userId, id);
    const root = path.join(directory, "files");
    const known = await readJson(path.join(directory, "sync.json"));
    // Without the directory nothing is known: files that are missing on this
    // computer must not count as deleted by the user.
    const complete = await fs.stat(root).then(
      () => true,
      () => false,
    );
    await fs.mkdir(root, { recursive: true });
    if (this.clouds.has(id)) {
      return this.clouds.get(id);
    }
    const cloud = {
      id,
      name,
      directory,
      root,
      files: new Map((complete && known?.files) || []),
      folders: new Set((complete && known?.folders) || []),
      status: "syncing",
      message: "",
      issues: [],
      // Files that the server has refused, with their content.
      refused: new Map(),
      running: null,
      again: false,
      timer: null,
    };
    this.clouds.set(id, cloud);
    this.storage.mirrorRoots.add(root);
    return cloud;
  }

  connect() {
    this.connection?.abort();
    const { signal } = (this.connection = new AbortController());
    void (async () => {
      let delay = RECONNECT_MIN;
      const receive = ({ type, data }) => {
        delay = RECONNECT_MIN;
        if (type === "change" && data.client === this.client) {
          return;
        }
        const cloud = this.clouds.get(data.workspaceId);
        void (cloud ? this.sync(cloud) : this.refresh());
      };
      while (!signal.aborted) {
        try {
          await this.link.graphEvents(receive, signal);
        } catch (error) {
          if (!signal.aborted) {
            this.log(`[workspaces] ${error.message}`);
            this.offline();
          }
        }
        await sleep(delay, signal);
        delay = Math.min(delay * 2, RECONNECT_MAX);
      }
    })();
  }

  /** After the computer wakes up: reconnects without waiting. */
  reconnect() {
    if (this.userId) {
      this.connect();
    }
  }

  offline() {
    for (const cloud of this.clouds.values()) {
      if (!cloud.running) {
        cloud.status = "offline";
      }
    }
    this.emit();
  }

  request(method, route, body) {
    return this.link.graph(method, route, body, { client: this.client });
  }

  /** A request of a sync, which ends when the user signs out meanwhile. */
  cloudRequest(cloud, method, route, body) {
    if (this.clouds.get(cloud.id) !== cloud) {
      throw new Error("同步已停止。");
    }
    return this.request(method, route, body);
  }

  /** Reads the list of cloud workspaces and syncs each of them. */
  async refresh() {
    const { userId } = this;
    try {
      const { workspaces, usage } = await this.request("GET", "workspaces");
      if (userId !== this.userId) {
        return;
      }
      this.usage = usage;
      const current = new Set(workspaces.map(({ id }) => id));
      for (const cloud of this.clouds.values()) {
        if (!current.has(cloud.id)) {
          await this.forgetCloud(cloud);
        }
      }
      for (const { id, name } of workspaces.filter(({ id }) => ID.test(id))) {
        const cloud = this.clouds.get(id);
        if (cloud) {
          cloud.name = name;
        } else {
          await this.addCloud({ id, name });
        }
      }
      await this.saveList();
      this.emit();
    } catch (error) {
      this.log(`[workspaces] ${error.message}`);
      this.offline();
      return;
    }
    await this.syncAll();
  }

  /** A workspace that was deleted: its copy on this computer goes to the trash. */
  async forgetCloud(cloud) {
    clearTimeout(cloud.timer);
    this.clouds.delete(cloud.id);
    await cloud.running;
    await this.leaveMissingRoot();
    const { files } = await scan(cloud.root).catch(() => ({ files: [] }));
    if (files.length) {
      await this.trashItem(cloud.directory);
      this.send("workspace-files", {
        updated: [],
        moved: [],
        removed: files.map((file) => path.join(cloud.root, file)),
        notices: [],
      });
    } else {
      await fs.rm(cloud.directory, { recursive: true, force: true });
    }
  }

  // ---------- 界面 ----------

  getState() {
    const { rootDirectory, workspaces } = this.storage.getSettings();
    const items = [
      ...workspaces.map((workspace) => ({ ...workspace, kind: "local" })),
      ...Array.from(
        this.clouds.values(),
        ({ id, name, root, status, message, issues }) => ({
          id,
          name,
          kind: "cloud",
          rootDirectory: root,
          status,
          message,
          issues,
        }),
      ),
    ];
    return {
      signedIn: this.userId !== null,
      usage: this.usage,
      activeId:
        items.find((item) => item.rootDirectory === rootDirectory)?.id ?? null,
      workspaces: items,
    };
  }

  emit() {
    this.send("workspaces", this.getState());
  }

  find(id) {
    const workspace = this.getState().workspaces.find((item) => item.id === id);
    if (!workspace) {
      throw new Error("找不到这个工作区。");
    }
    return workspace;
  }

  cloudOf(target) {
    return Array.from(this.clouds.values()).find(({ root }) =>
      inside(root, target),
    );
  }

  async open(id) {
    const { rootDirectory } = this.find(id);
    const settings = await this.storage.openWorkspace(rootDirectory);
    this.emit();
    if (this.clouds.has(id)) {
      void this.sync(this.clouds.get(id));
    }
    return settings;
  }

  /** Adds a folder of the user as a local workspace and opens it. */
  async addLocal(directory) {
    const settings = await this.storage.chooseRoot(directory);
    this.emit();
    return settings;
  }

  /** Creates and opens a cloud workspace, with a copy of another one's files. */
  async createCloud(name, sourceId) {
    if (!this.userId) {
      throw new Error("请先登录谷子账号。");
    }
    const source = sourceId ? this.find(sourceId) : null;
    const { workspace } = await this.request("POST", "workspaces", { name });
    const cloud =
      this.clouds.get(workspace.id) ?? (await this.addCloud(workspace));
    await this.saveList();
    if (source) {
      await this.copyDocuments(source.rootDirectory, cloud.root);
    }
    return this.open(cloud.id);
  }

  /** Copies a workspace into a new folder of the directory and opens that. */
  async copyToDirectory(id, directory) {
    const { name: title, rootDirectory } = this.find(id);
    const name = title.replace(/[<>:"|?*]/g, "-");
    const create = async (index) => {
      const target = path.join(
        directory,
        index === 1 ? name : `${name} ${index}`,
      );
      try {
        await fs.mkdir(target);
        return target;
      } catch (error) {
        if (error.code !== "EEXIST") {
          throw error;
        }
        return create(index + 1);
      }
    };
    const target = await create(1);
    await this.copyDocuments(rootDirectory, target);
    return this.addLocal(target);
  }

  async copyDocuments(source, target) {
    const { files, folders } = await scan(source);
    for (const folder of folders) {
      await fs.mkdir(path.join(target, folder), { recursive: true });
    }
    for (const file of files) {
      if (!this.storage.hiddenPaths.has(path.join(source, file))) {
        await fs.copyFile(path.join(source, file), path.join(target, file));
      }
    }
  }

  async rename(id, name) {
    if (typeof name !== "string" || !name.trim() || name.trim().length > 60) {
      throw new Error("工作区名称需为 1–60 个字。");
    }
    const cloud = this.clouds.get(id);
    if (cloud) {
      const { workspace } = await this.request("PATCH", `workspaces/${id}`, {
        name,
      });
      cloud.name = workspace.name;
      await this.saveList();
    } else {
      this.find(id);
      await this.storage.renameWorkspace(id, name.trim());
    }
    this.emit();
  }

  /** Local: only leaves the list. Cloud: moves to the recycle bin for 30 days. */
  async remove(id) {
    const cloud = this.clouds.get(id);
    if (cloud) {
      await this.sync(cloud);
      await this.request("DELETE", `workspaces/${id}`);
      await this.forgetCloud(cloud);
      await this.saveList();
    } else {
      this.find(id);
      await this.storage.removeWorkspace(id);
    }
    this.emit();
    return this.storage.getSettings();
  }

  // ---------- 同步 ----------

  /** Called after the app has changed something in a directory. */
  touched(...targets) {
    for (const cloud of new Set(
      targets.filter(Boolean).map((target) => this.cloudOf(target)),
    )) {
      if (cloud) {
        clearTimeout(cloud.timer);
        cloud.timer = setTimeout(() => void this.sync(cloud), 200);
      }
    }
  }

  syncAll() {
    return Promise.all(
      Array.from(this.clouds.values(), (cloud) => this.sync(cloud)),
    );
  }

  /** Before quitting: uploads what is left, but does not hold the user up. */
  async flush(milliseconds) {
    await Promise.race([this.syncAll(), sleep(milliseconds)]);
  }

  sync(cloud) {
    clearTimeout(cloud.timer);
    if (cloud.running) {
      cloud.again = true;
      return cloud.running;
    }
    cloud.running = (async () => {
      cloud.status = "syncing";
      this.emit();
      try {
        let passes = 0;
        do {
          cloud.again = false;
          await this.pass(cloud).catch((error) => {
            // The user has moved or removed a file meanwhile.
            if (error.code !== "ENOENT") {
              throw error;
            }
            cloud.again = true;
          });
        } while (
          cloud.again &&
          ++passes < MAX_PASSES &&
          this.clouds.get(cloud.id) === cloud
        );
        cloud.status = cloud.issues.length ? "error" : "synced";
        cloud.message = "";
        if (cloud.again) {
          clearTimeout(cloud.timer);
          cloud.timer = setTimeout(() => void this.sync(cloud), RETRY_DELAY);
        }
      } catch (error) {
        this.log(`[workspaces] ${error.stack || error.message}`);
        cloud.status = error.code === "network" ? "offline" : "error";
        cloud.message = this.t(error.message);
        if (error.status === 404 && this.clouds.get(cloud.id) === cloud) {
          // The workspace was deleted somewhere else.
          setImmediate(() => void this.refresh());
        }
      } finally {
        cloud.running = null;
        this.emit();
      }
    })();
    return cloud.running;
  }

  async readLocal(cloud, relative) {
    const target = path.join(cloud.root, ...relative.split("/"));
    const handle = await fs.open(target, "r");
    try {
      const { mtimeMs, size } = await handle.stat();
      const content = await handle.readFile("utf8");
      return {
        path: relative.normalize("NFC"),
        target,
        content,
        hash: hashOf(content),
        modifiedAt: mtimeMs,
        size,
      };
    } finally {
      await handle.close();
    }
  }

  async readLocalFiles(cloud, names) {
    const known = new Map(
      Array.from(cloud.files.values(), (file) => [keyOf(file.path), file]),
    );
    const files = new Map();
    for (const name of names) {
      const target = path.join(cloud.root, ...name.split("/"));
      const { mtimeMs: modifiedAt, size } = await fs.stat(target);
      const before = known.get(keyOf(name));
      if (before?.modifiedAt === modifiedAt && before.size === size) {
        const { hash } = before;
        const normalized = name.normalize("NFC");
        files.set(keyOf(name), {
          path: normalized,
          target,
          hash,
          modifiedAt,
          size,
        });
      } else {
        const file = await this.readLocal(cloud, name);
        delete file.content;
        files.set(keyOf(name), file);
      }
    }
    return files;
  }

  /** Compares both sides with the last sync once and transfers what changed. */
  async pass(cloud) {
    const route = `workspaces/${cloud.id}`;
    const remote = await this.cloudRequest(cloud, "GET", `${route}/files`);
    cloud.name = remote.workspace.name;
    const listing = await scan(cloud.root);
    const local = await this.readLocalFiles(cloud, listing.files);
    const remoteFiles = new Map(
      remote.files
        .filter((file) => {
          categoryParts(file.path, "win32");
          return ID.test(file.id) && isDocument(file.path);
        })
        .map((file) => [file.id, file]),
    );
    const report = { updated: [], moved: [], removed: [], notices: [] };
    const issues = [];
    const targetOf = (relative) =>
      path.join(cloud.root, ...relative.split("/"));
    const record = (file, { modifiedAt, size }) =>
      cloud.files.set(file.id, {
        path: file.path,
        revision: file.revision,
        hash: file.hash,
        modifiedAt,
        size,
      });
    /** Sends one change. Returns null if the server has refused it. */
    const attempt = async (relative, method, target, body) => {
      try {
        return await this.cloudRequest(cloud, method, target, body);
      } catch (error) {
        if (error.status === 409 || error.status === 404) {
          cloud.again = true;
        } else if (error.status === 400 || error.status === 413) {
          issues.push({ path: relative, message: error.message });
          if (body?.content && error.code !== "quota_exceeded") {
            cloud.refused.set(relative, {
              hash: hashOf(body.content),
              message: error.message,
            });
          }
        } else {
          throw error;
        }
        return null;
      }
    };
    const download = async (file, expected) => {
      const latest = await attempt(file.path, "GET", `files/${file.id}`);
      if (!latest) {
        return;
      }
      const { file: current, content } = latest;
      if (hashOf(content) !== current.hash) {
        throw new Error("下载的内容不完整，稍后自动重试。");
      }
      const target = expected?.target ?? targetOf(file.path);
      const written = await this.storage.writeSynced(target, content, expected);
      if (!written) {
        cloud.again = true;
        return;
      }
      record({ ...current, path: file.path }, written);
      cloud.again ||= !samePath(current.path, file.path);
      report.updated.push(target);
    };
    const upload = async (id, file, baseRevision) => {
      const refused = cloud.refused.get(file.path);
      if (refused?.hash === file.hash) {
        issues.push({ path: file.path, message: refused.message });
        return;
      }
      const current = await this.readLocal(
        cloud,
        path.relative(cloud.root, file.target).split(path.sep).join("/"),
      );
      const body = { content: current.content };
      const saved = await (id
        ? attempt(file.path, "PUT", `files/${id}`, { ...body, baseRevision })
        : attempt(file.path, "POST", `${route}/files`, {
            ...body,
            path: current.path,
          }));
      if (saved) {
        record(saved.file, current);
      }
    };
    /** Both sides have changed: the local version moves to a file of its own. */
    const conflictPath = (relative) => {
      const extension = path.posix.extname(relative);
      const base = relative.slice(0, -extension.length);
      const time = new Date();
      const digits = (value) => String(value).padStart(2, "0");
      const stamp = `${digits(time.getMonth() + 1)}-${digits(
        time.getDate(),
      )} ${digits(time.getHours())}.${digits(time.getMinutes())}`;
      for (let index = 1; ; index++) {
        const candidate = `${base}（${this.t("这台电脑的修改")} ${stamp}${
          index === 1 ? "" : ` ${index}`
        }）${extension}`;
        if (!local.has(keyOf(candidate))) {
          return candidate;
        }
      }
    };
    const notifyConflict = (relative) =>
      report.notices.push(
        this.t("「{title}」在这台电脑和云端都有修改，两份都已保留。", {
          title: path.posix.basename(relative),
        }),
      );

    try {
      // Files that the user has renamed or moved are found by their content.
      const tracked = new Set(
        Array.from(cloud.files.values(), (file) => keyOf(file.path)),
      );
      const untracked = Array.from(local.values()).filter(
        (file) => !tracked.has(keyOf(file.path)),
      );
      const localOf = (known) => {
        const inPlace = local.get(keyOf(known.path));
        if (inPlace) {
          return inPlace;
        }
        const same = untracked.filter((file) => file.hash === known.hash);
        const name = path.posix.basename(known.path);
        const moved =
          same.find((file) => path.posix.basename(file.path) === name) ??
          same[0];
        if (moved) {
          untracked.splice(untracked.indexOf(moved), 1);
        }
        return moved;
      };

      for (const [id, known] of Array.from(cloud.files)) {
        const file = remoteFiles.get(id);
        let mine = localOf(known);
        if (!mine) {
          if (file?.revision === known.revision) {
            if (await attempt(known.path, "DELETE", `files/${id}`)) {
              remoteFiles.delete(id);
            } else {
              continue;
            }
          }
          // Deleted here, but changed in the cloud since: it comes back below.
          cloud.files.delete(id);
          continue;
        }
        if (!file) {
          cloud.files.delete(id);
          if (mine.hash === known.hash) {
            if (
              await this.storage.removeFile(
                mine.target,
                "trash",
                this.trashItem,
                mine,
              )
            ) {
              report.removed.push(mine.target);
            } else {
              cloud.again = true;
            }
          } else {
            untracked.push(mine);
          }
          continue;
        }
        let current = file;
        if (!samePath(file.path, known.path)) {
          if (!samePath(file.path, mine.path)) {
            const target = targetOf(file.path);
            if (!(await this.storage.moveSynced(mine.target, target, mine))) {
              cloud.again = true;
              continue;
            }
            report.moved.push({ from: mine.target, to: target });
            const { mtimeMs: modifiedAt } = await fs.stat(target);
            mine = { ...mine, path: file.path, target, modifiedAt };
          }
        } else if (!samePath(mine.path, known.path)) {
          const moved = await attempt(mine.path, "PATCH", `files/${id}`, {
            path: mine.path,
          });
          if (!moved) {
            continue;
          }
          current = { ...file, path: moved.file.path };
        }
        const mineChanged = mine.hash !== known.hash;
        if (mine.hash === current.hash) {
          record(current, mine);
        } else if (current.revision === known.revision) {
          await upload(id, mine, known.revision);
        } else if (!mineChanged) {
          await download(current, mine);
        } else {
          const { content } = await this.readLocal(
            cloud,
            path.relative(cloud.root, mine.target).split(path.sep).join("/"),
          );
          const copy = conflictPath(mine.path);
          if (await this.storage.writeSynced(targetOf(copy), content, null)) {
            await download(current, mine);
            notifyConflict(mine.path);
          }
          cloud.again = true;
        }
      }

      for (const file of remoteFiles.values()) {
        if (cloud.files.has(file.id)) {
          continue;
        }
        const index = untracked.findIndex(
          (item) => keyOf(item.path) === keyOf(file.path),
        );
        const [mine] = index < 0 ? [] : untracked.splice(index, 1);
        if (!mine) {
          await download(file, null);
        } else if (mine.hash === file.hash) {
          record(file, mine);
        } else {
          const target = targetOf(conflictPath(mine.path));
          if (await this.storage.moveSynced(mine.target, target, mine)) {
            report.moved.push({ from: mine.target, to: target });
            notifyConflict(mine.path);
          }
          cloud.again = true;
        }
      }
      for (const file of untracked) {
        await upload(null, file);
      }
      await this.syncFolders(cloud, {
        remote,
        folders: listing.folders,
        attempt,
      });
    } finally {
      cloud.issues = issues;
      await atomicWrite(
        path.join(cloud.directory, "sync.json"),
        JSON.stringify({
          files: [...cloud.files],
          folders: [...cloud.folders],
        }),
      );
      if (Object.values(report).some((items) => items.length)) {
        this.send("workspace-files", report);
      }
    }
  }

  async syncFolders(cloud, { remote, folders, attempt }) {
    const route = `workspaces/${cloud.id}/folders`;
    const known = new Set(Array.from(cloud.folders, keyOf));
    const here = new Map(
      folders.map((folder) => [keyOf(folder), folder.normalize("NFC")]),
    );
    const there = new Map(
      remote.folders.map((folder) => [keyOf(folder), folder]),
    );
    const used = new Set();
    for (const { path: file } of cloud.files.values()) {
      for (let folder = parentOf(file); folder; folder = parentOf(folder)) {
        used.add(keyOf(folder));
      }
    }
    const next = new Set();
    const deepestFirst = ([, a], [, b]) => b.length - a.length;
    for (const [key, folder] of [...here].sort(deepestFirst)) {
      if (there.has(key) || used.has(key)) {
        next.add(folder);
      } else if (!known.has(key)) {
        if (await attempt(folder, "POST", route, { path: folder })) {
          next.add(folder);
        }
      } else {
        // Deleted in the cloud. A folder that still holds something stays.
        const target = path.join(cloud.root, ...folder.split("/"));
        await fs.rm(path.join(target, ".DS_Store"), { force: true });
        await fs.rmdir(target).catch(() => next.add(folder));
      }
    }
    const deleted = [];
    for (const [key, folder] of there) {
      if (here.has(key) || used.has(key)) {
        continue;
      }
      if (known.has(key)) {
        deleted.push(folder);
      } else {
        categoryParts(folder, "win32");
        await fs.mkdir(path.join(cloud.root, ...folder.split("/")), {
          recursive: true,
        });
        next.add(folder);
      }
    }
    for (const folder of deleted.sort((a, b) => b.length - a.length)) {
      await attempt(folder, "POST", `${route}/remove`, { path: folder });
    }
    cloud.folders = next;
  }
}

module.exports = { Workspaces };
