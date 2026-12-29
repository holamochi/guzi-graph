import { useSyncExternalStore } from "react";

/**
 * 正在打开的云端画布写在地址里（`#file=<文件编号>`），刷新、收藏和前进后退都有效。
 * `visit` 每次打开加一，编辑器据此重新挂载。
 */
interface CloudRoute {
  fileId: string | null;
  visit: number;
}

const parse = () =>
  window.location.hash.match(/^#file=([A-Za-z0-9_-]{1,64})$/)?.[1] ?? null;

let route: CloudRoute = { fileId: parse(), visit: 0 };
const listeners = new Set<() => void>();

const update = (next: CloudRoute) => {
  route = next;
  listeners.forEach((listener) => listener());
};

const urlOf = (fileId: string | null) =>
  `${window.location.pathname}${fileId ? `#file=${fileId}` : ""}`;

const sync = () => {
  const fileId = parse();
  if (fileId !== route.fileId) {
    update({ fileId, visit: route.visit + 1 });
  }
};
window.addEventListener("hashchange", sync);
window.addEventListener("popstate", sync);

/** 打开一个云端画布；传 null 回到保存在本浏览器的画布。 */
export const openCloudFile = (fileId: string | null) => {
  if (fileId !== parse()) {
    window.history.pushState({}, "", urlOf(fileId));
  }
  update({ fileId, visit: route.visit + 1 });
};

/** 正在编辑的内容换了归属的文件（另存），编辑器保持原样。 */
export const replaceCloudFile = (fileId: string) => {
  window.history.replaceState({}, "", urlOf(fileId));
  update({ ...route, fileId });
};

export const useCloudRoute = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => route,
  );
