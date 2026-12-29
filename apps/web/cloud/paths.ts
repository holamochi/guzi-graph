import type { CloudFile } from "./api";

const EXTENSION = ".excalidraw";

export const folderOf = (path: string) =>
  path.slice(0, Math.max(0, path.lastIndexOf("/")));

export const titleOf = (path: string) =>
  path
    .slice(path.lastIndexOf("/") + 1)
    .replace(/\.(excalidraw|guzi-presentation)$/i, "");

export const canvasPath = (folder: string, title: string) =>
  `${folder ? `${folder}/` : ""}${title}${EXTENSION}`;

const keyOf = (path: string) => path.normalize("NFC").toLowerCase();

/** 在同一个文件夹里找一个没有被占用的名字：「名称」「名称 2」「名称 3」…… */
export const freePath = (
  folder: string,
  title: string,
  files: readonly CloudFile[],
) => {
  const taken = new Set(files.map((file) => keyOf(file.path)));
  for (let index = 1; ; index++) {
    const path = canvasPath(folder, index === 1 ? title : `${title} ${index}`);
    if (!taken.has(keyOf(path))) {
      return path;
    }
  }
};

/** 两边都有修改时，这一份另存的名字。和桌面端的写法一致。 */
export const conflictTitle = (path: string, now = new Date()) => {
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(
    now.getHours(),
  )}.${pad(now.getMinutes())}`;
  return `${titleOf(path)}（网页上的修改 ${stamp}）`;
};
