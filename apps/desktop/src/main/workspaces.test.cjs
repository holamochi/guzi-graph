// 同步出错会丢用户的画布，这里只覆盖两种最危险的情况。
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { DesktopStorage } = require("./storage.cjs");
const { Workspaces } = require("./workspaces.cjs");

const canvas = (text) => JSON.stringify({ type: "excalidraw", text });

/** The cloud with one workspace, kept in memory. */
class MemoryCloud extends EventEmitter {
  files = new Map();

  getState() {
    return { signedIn: true, user: { id: "user" } };
  }

  graphEvents(_receive, signal) {
    return new Promise((resolve) => signal.addEventListener("abort", resolve));
  }

  save(id, file) {
    const hash = createHash("sha256").update(file.content).digest("hex");
    const saved = { ...this.files.get(id), ...file, id, hash };
    this.files.set(id, saved);
    return { file: saved };
  }

  async graph(method, route, body) {
    const [kind, id] = route.split("/");
    const workspace = { id: "cloud", name: "云端" };
    if (route === "workspaces") {
      return { workspace, workspaces: [workspace], usage: null };
    }
    if (kind === "workspaces") {
      return method === "GET"
        ? { workspace, folders: [], files: [...this.files.values()] }
        : this.save(randomUUID(), { ...body, revision: 1 });
    }
    const file = this.files.get(id);
    if (method === "GET") {
      return { file, content: file.content };
    }
    if (method === "PUT") {
      assert.equal(body.baseRevision, file.revision);
      return this.save(id, { ...body, revision: file.revision + 1 });
    }
    assert.equal(method, "DELETE");
    this.files.delete(id);
    return { ok: true };
  }
}

const start = async (t) => {
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), "guzi-sync-"));
  const storage = await new DesktopStorage(userData).initialize();
  const link = new MemoryCloud();
  const notices = [];
  const workspaces = await new Workspaces({
    storage,
    link,
    trashItem: (target) => fs.rm(target),
    send: (channel, value) => notices.push(...(value.notices ?? [])),
  }).initialize();
  t.after(async () => {
    workspaces.dispose();
    await fs.rm(userData, { recursive: true, force: true });
  });
  await workspaces.createCloud("云端");
  const cloud = workspaces.clouds.get("cloud");
  const target = path.join(cloud.root, "图.excalidraw");
  await fs.writeFile(target, canvas("原来"));
  await workspaces.sync(cloud);
  return { workspaces, link, cloud, target, notices };
};

test("keeps both versions when a canvas was changed on both sides", async (t) => {
  const { workspaces, link, cloud, target, notices } = await start(t);
  const [{ id }] = link.files.values();
  link.save(id, { content: canvas("云端改的"), revision: 2 });
  await fs.writeFile(target, canvas("电脑改的"));
  await workspaces.sync(cloud);

  assert.equal(await fs.readFile(target, "utf8"), canvas("云端改的"));
  assert.deepEqual(
    Array.from(link.files.values(), ({ content }) => content).sort(),
    [canvas("云端改的"), canvas("电脑改的")].sort(),
  );
  assert.equal((await fs.readdir(cloud.root)).length, 2);
  assert.equal(notices.length, 1);
});

test("downloads the files again when the sync folder is lost, without deleting them in the cloud", async (t) => {
  const { workspaces, link, cloud, target } = await start(t);
  await fs.rm(cloud.root, { recursive: true });
  await workspaces.sync(cloud);
  assert.equal(link.files.size, 1);

  await workspaces.switchAccount(null);
  await workspaces.switchAccount("user");
  await workspaces.sync(workspaces.clouds.get("cloud"));
  assert.equal(link.files.size, 1);
  assert.equal(await fs.readFile(target, "utf8"), canvas("原来"));
});
