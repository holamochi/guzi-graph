// Runs the built engine as the cloud service does, with files kept in memory.
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const failure = (code, message) => Object.assign(new Error(message), { code });

export const createMemoryStore = () => {
  const files = new Map();
  const workspace = { id: "w1", name: "测试工作区" };
  const describe = (file) => ({ ...file, content: undefined });
  return {
    files,
    list: async () => [
      { ...workspace, folders: [], files: [...files.values()].map(describe) },
    ],
    read: async ({ id }) => {
      const file = files.get(id);
      if (!file) {
        throw failure("NOT_FOUND", "No such file.");
      }
      return { ...file };
    },
    create: async ({ path, content }) => {
      if ([...files.values()].some((file) => file.path === path)) {
        throw failure("PATH_EXISTS", "The path is taken.");
      }
      const file = {
        id: randomUUID(),
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        path,
        kind: path.endsWith(".excalidraw") ? "canvas" : "presentation",
        revision: 1,
        size: content.length,
        updatedAt: Date.now(),
        content,
      };
      files.set(file.id, file);
      return describe(file);
    },
    write: async ({ id, baseRevision, content }) => {
      const file = files.get(id);
      if (file.revision !== baseRevision) {
        throw failure("REVISION_CONFLICT", "The file has changed.");
      }
      Object.assign(file, { content, revision: baseRevision + 1 });
      return describe(file);
    },
  };
};

export const startEngine = async (store) => {
  const child = fork(
    fileURLToPath(new URL("../dist/engine.mjs", import.meta.url)),
    [],
    {
      serialization: "advanced",
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    },
  );
  const pending = new Map();
  let next = 0;
  const tools = await new Promise((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`Engine exited: ${code}`)));
    child.on("message", async (message) => {
      if (message.type === "ready") {
        resolve(message.tools);
      } else if (message.type === "result") {
        pending.get(message.id)(message.result);
        pending.delete(message.id);
      } else if (message.type === "store") {
        const answer = await store[message.method](message.input).then(
          (result) => ({ result }),
          ({ code, message }) => ({ error: { code, message } }),
        );
        child.send({ type: "stored", id: message.id, ...answer });
      }
    });
  });
  const call = (name, args = {}, scope = "user") =>
    new Promise((resolve) => {
      const id = String(next++);
      pending.set(id, resolve);
      child.send({ type: "call", id, scope, name, args });
    });
  return {
    tools,
    call,
    /** Calls a tool and returns its structured result; fails on an error. */
    async run(name, args) {
      const result = await call(name, args);
      if (result.isError) {
        throw Object.assign(new Error(result.content[0].text), {
          code: result.structuredContent.error.code,
        });
      }
      return { ...result.structuredContent, content: result.content };
    },
    close: () =>
      new Promise((resolve) => {
        child.once("exit", resolve);
        child.disconnect();
      }),
  };
};
