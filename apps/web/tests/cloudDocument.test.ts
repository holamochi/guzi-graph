import { vi } from "vitest";

import { CloudDocument, openCloudFileContent } from "../cloud/CloudDocument";

import type { CloudFile } from "../cloud/api";

/** 假的云端：和真实接口一样按版本号拒绝过期的保存。 */
const createServer = () => {
  const files = new Map<string, CloudFile & { content: string }>();
  let loseNextReply = false;
  const add = (path: string, content: string) => {
    const file: CloudFile & { content: string } = {
      id: `file-${files.size + 1}`,
      workspaceId: "w1",
      path,
      kind: "canvas",
      revision: 1,
      size: content.length,
      updatedAt: 1,
      content,
    };
    files.set(file.id, file);
    return file;
  };
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });

  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(init.body as string) : {};
    const file = files.get(url.split("/").at(-1)!)!;
    if (url.endsWith("/files")) {
      return init.method === "POST"
        ? reply({ file: { ...add(body.path, body.content) } })
        : reply({ files: [...files.values()] });
    }
    if (init.method === "PUT") {
      if (body.baseRevision !== file.revision) {
        return reply({ error: "revision_conflict", message: "冲突" }, 409);
      }
      file.content = body.content;
      file.revision++;
      if (loseNextReply) {
        loseNextReply = false;
        throw new TypeError("network");
      }
    }
    return reply({ file: { ...file }, content: file.content });
  });
  return { files, add, loseReply: () => (loseNextReply = true) };
};

const openDocument = async (fileId: string) => {
  const opened = await openCloudFileContent(fileId);
  const editor = { content: opened.content };
  const host = {
    snapshot: () => ({
      signature: editor.content,
      busy: false,
      serialize: () => editor.content,
    }),
    onState: vi.fn(),
    onMoved: vi.fn(),
    onReload: vi.fn(),
    notify: vi.fn(),
  };
  const document = new CloudDocument(opened.file, host);
  document.loaded(opened.unsaved);
  return { document, editor, host };
};

describe("cloud canvas saving", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps both versions when the canvas also changed elsewhere", async () => {
    const server = createServer();
    const original = server.add("项目/图.excalidraw", "旧");
    const { document, editor, host } = await openDocument(original.id);

    Object.assign(original, { content: "别处的修改", revision: 2 });
    editor.content = "这里的修改";
    await document.save();
    editor.content = "这里继续修改";
    await document.save();

    expect(
      [...server.files.values()].map(({ path, content }) => [path, content]),
    ).toEqual([
      ["项目/图.excalidraw", "别处的修改"],
      [
        expect.stringMatching(/^项目\/图（网页上的修改 .+）\.excalidraw$/),
        "这里继续修改",
      ],
    ]);
    expect(host.onMoved).toHaveBeenCalledTimes(1);
  });

  it("continues after a lost reply without making a copy", async () => {
    const server = createServer();
    const file = server.add("图.excalidraw", "旧");
    const { document, editor } = await openDocument(file.id);

    server.loseReply();
    editor.content = "第一次修改";
    await document.save();
    editor.content = "第二次修改";
    await document.save();
    document.dispose();

    expect(server.files.size).toBe(1);
    expect(file.content).toBe("第二次修改");
  });
});
