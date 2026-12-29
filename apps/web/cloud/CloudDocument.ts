import { CloudError, cloudApi } from "./api";
import { readDraft, removeDraft, writeDraft } from "./drafts";
import { conflictTitle, folderOf, freePath, titleOf } from "./paths";

import type { CloudFile } from "./api";

const SAVE_DELAY = 2_000;
const RETRY_DELAY = 10_000;
const BUSY_DELAY = 1_000;

export type CloudStatus =
  | "saved"
  | "saving"
  | "offline"
  | "signed-out"
  | "deleted"
  | "error";

export interface CloudState {
  file: CloudFile;
  status: CloudStatus;
  message?: string;
}

/** 编辑器此刻的内容。 */
export interface CloudSnapshot {
  /** 内容不变它就不变，用来判断有没有未保存的修改 */
  signature: string;
  /** 正在拖动或输入文字，此时不能换掉画布 */
  busy: boolean;
  serialize: () => string;
}

interface CloudDocumentHost {
  /** 编辑器还没准备好时返回 null */
  snapshot: () => CloudSnapshot | null;
  onState: (state: CloudState) => void;
  /** 当前内容另存成了新文件，之后都保存到新文件 */
  onMoved: (file: CloudFile) => void;
  /** 云端有新内容，而这里没有未保存的修改 */
  onReload: (content: string) => void;
  notify: (message: string) => void;
}

const saveCopy = async (file: CloudFile, title: string, content: string) => {
  const { files } = await cloudApi.tree(file.workspaceId);
  const path = freePath(folderOf(file.path), title, files);
  return (await cloudApi.create(file.workspaceId, path, content)).file;
};

/** 读取云端画布，并接上本浏览器里还没保存成功的内容。 */
export const openCloudFileContent = async (fileId: string) => {
  const { file, content } = await cloudApi.read(fileId);
  if (file.kind !== "canvas") {
    throw new CloudError(415, "unsupported", "演示文稿请在电脑端打开。");
  }
  const draft = await readDraft(fileId);
  if (!draft || draft.content === content) {
    await removeDraft(fileId);
    return { file, content, unsaved: false };
  }
  if (draft.baseRevision === file.revision) {
    return { file, content: draft.content, unsaved: true };
  }
  const copy = await saveCopy(file, conflictTitle(file.path), draft.content);
  await removeDraft(fileId);
  return {
    file,
    content,
    unsaved: false,
    notice: `上次没来得及保存的修改已另存为「${titleOf(copy.path)}」。`,
  };
};

/**
 * 一个正在编辑的云端画布：自动保存，跟随其他地方的修改。
 *
 * 每次保存都带上所依据的版本号。云端已经有更新的版本时不覆盖它：
 * 云端的版本保留原名，这里的内容另存一份并继续编辑。
 */
export class CloudDocument {
  private state: CloudState;
  private savedSignature: string | null = null;
  private saving: Promise<void> | null = null;
  private saveTimer: number | undefined;
  private checkTimer: number | undefined;
  /** 发出去了但没有收到回应的内容，云端可能已经存下 */
  private unconfirmed: string | null = null;
  private disposed = false;

  constructor(file: CloudFile, private readonly host: CloudDocumentHost) {
    this.state = { file, status: "saved" };
  }

  get file() {
    return this.state.file;
  }

  /** 编辑器载入完成。`unsaved` 表示载入的内容还没有存到云端。 */
  loaded(unsaved = false) {
    this.savedSignature = unsaved
      ? null
      : this.host.snapshot()?.signature ?? null;
    if (unsaved) {
      this.changed();
    }
  }

  hasUnsavedChanges() {
    const snapshot = this.host.snapshot();
    return !!snapshot && snapshot.signature !== this.savedSignature;
  }

  /** 编辑器内容可能变了，稍后保存。 */
  changed() {
    this.scheduleSave(SAVE_DELAY);
  }

  renamed(file: CloudFile) {
    this.setState({ file: { ...this.file, path: file.path } });
  }

  /** 立即保存；已经在保存时，等它把后来的修改也存完。 */
  save(): Promise<void> {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    this.saving ??= this.saveChanges().finally(() => {
      this.saving = null;
    });
    return this.saving;
  }

  /** 云端的文件已被删除，把当前内容重新存一份。 */
  async restore() {
    const snapshot = this.host.snapshot();
    if (!snapshot) {
      return;
    }
    try {
      const copy = await saveCopy(
        this.file,
        titleOf(this.file.path),
        snapshot.serialize(),
      );
      await this.moveTo(copy, snapshot.signature);
    } catch (error) {
      this.host.notify((error as Error).message);
    }
  }

  /** 云端有变化时调用，短时间内的多次变化合并成一次检查。 */
  checkRemote(delay = 200) {
    window.clearTimeout(this.checkTimer);
    this.checkTimer = window.setTimeout(() => {
      this.followRemote().catch((error) => {
        // 断网和登录过期由保存流程提示；重新连上后会再检查一次
        if (error instanceof CloudError && error.status === 404) {
          this.setState({ status: "deleted" });
        }
      });
    }, delay);
  }

  /** 离开画布：停止跟随，并把剩下的修改存完。 */
  dispose() {
    window.clearTimeout(this.checkTimer);
    const pending = this.hasUnsavedChanges() ? this.save() : null;
    this.disposed = true;
    return pending;
  }

  private setState(next: Partial<CloudState>) {
    this.state = { ...this.state, message: undefined, ...next };
    if (!this.disposed) {
      this.host.onState(this.state);
    }
  }

  private scheduleSave(delay: number) {
    if (!this.disposed) {
      this.saveTimer ??= window.setTimeout(() => this.save(), delay);
    }
  }

  private async saveChanges() {
    while (true) {
      const snapshot = this.host.snapshot();
      if (!snapshot || snapshot.signature === this.savedSignature) {
        return;
      }
      const content = snapshot.serialize();
      this.setState({ status: "saving" });
      try {
        await this.write(content, snapshot.signature);
      } catch (error) {
        await this.saveFailed(error as Error, content);
        return;
      }
    }
  }

  private async write(content: string, signature: string) {
    const { id, revision } = this.file;
    try {
      const { file } = await cloudApi.write(id, revision, content);
      this.unconfirmed = null;
      this.savedSignature = signature;
      await removeDraft(id);
      this.setState({ file, status: "saved" });
    } catch (error) {
      if (!(error instanceof CloudError)) {
        throw error;
      }
      if (error.code !== "revision_conflict") {
        this.unconfirmed = content;
        throw error;
      }
      const current = await cloudApi.read(id);
      if (current.content === content || current.content === this.unconfirmed) {
        // 云端的新版本就是这里上一次发出的内容，接着它保存
        this.unconfirmed = null;
        this.setState({ file: current.file });
        return;
      }
      const copy = await saveCopy(
        this.file,
        conflictTitle(this.file.path),
        content,
      );
      const title = titleOf(this.file.path);
      await this.moveTo(copy, signature);
      this.host.notify(
        `「${title}」同时在别处被修改，两份都已保留。你正在编辑的这份另存为「${titleOf(
          copy.path,
        )}」。`,
      );
    }
  }

  private async moveTo(file: CloudFile, signature: string) {
    await removeDraft(this.file.id);
    this.unconfirmed = null;
    this.savedSignature = signature;
    this.setState({ file, status: "saved" });
    if (!this.disposed) {
      this.host.onMoved(file);
    }
  }

  private async saveFailed(error: Error, content: string) {
    await writeDraft(this.file.id, {
      baseRevision: this.file.revision,
      content,
    }).catch(() => {});
    const status = error instanceof CloudError ? error.status : -1;
    if (status === 404) {
      this.setState({ status: "deleted" });
    } else if (status === 401) {
      this.setState({ status: "signed-out" });
    } else if (status === 0 || status === 429 || status >= 500) {
      this.setState({ status: "offline", message: error.message });
      this.scheduleSave(RETRY_DELAY);
    } else {
      // 空间不足、文件太大等：再次修改时重试
      this.setState({ status: "error", message: error.message });
    }
  }

  private async followRemote() {
    await this.saving;
    const { files } = await cloudApi.tree(this.file.workspaceId);
    const remote = files.find((file) => file.id === this.file.id);
    if (!remote) {
      this.setState({ status: "deleted" });
      return;
    }
    if (remote.path !== this.file.path) {
      this.renamed(remote);
    }
    if (remote.revision <= this.file.revision) {
      return;
    }
    const { file, content } = await cloudApi.read(this.file.id);
    // 读取期间用户可能又动了画布，所以在换内容之前的最后一刻再判断
    if (this.disposed || file.revision <= this.file.revision) {
      return;
    }
    const snapshot = this.host.snapshot();
    if (this.saving || !snapshot || snapshot.busy) {
      this.checkRemote(BUSY_DELAY);
    } else if (snapshot.signature !== this.savedSignature) {
      await this.save();
    } else {
      this.setState({ file, status: "saved" });
      this.host.onReload(content);
    }
  }
}
