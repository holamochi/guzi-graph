import { createStore, del, get, set } from "idb-keyval";

/**
 * 还没有保存到云端的内容（断网、登录过期、空间不足时），留在本浏览器，
 * 下次打开同一个画布时接着保存。
 */
export interface CloudDraft {
  baseRevision: number;
  content: string;
}

const store = createStore("guzi-cloud-drafts-db", "drafts");

export const readDraft = (fileId: string) => get<CloudDraft>(fileId, store);

export const writeDraft = (fileId: string, draft: CloudDraft) =>
  set(fileId, draft, store);

export const removeDraft = (fileId: string) => del(fileId, store);
