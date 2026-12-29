// The engine is a child process of the cloud service. It serves the canvas
// tools and asks its parent for the files of the user each call belongs to.
//
//   parent → engine  {type:"call", id, scope, name, args} | {type:"cancel", id}
//                    {type:"stored", id, result | error}
//   engine → parent  {type:"ready", tools} | {type:"result", id, result}
//                    {type:"store", id, callId, method, input}
import { createHash } from "node:crypto";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import {
  createCanvasServer,
  toToolResult,
} from "../../desktop/src/main/mcp-service.cjs";

import { runCommand } from "./commands";
import { cloudDescriptions, cloudSchemas } from "./tools";

import type { Store } from "./store";
import type { CloudCommand } from "./tools";

type Message =
  | { type: "call"; id: string; scope: string; name: string; args: unknown }
  | { type: "cancel"; id: string }
  | {
      type: "stored";
      id: number;
      result?: unknown;
      error?: { code: string; message: string };
    };

const send = (message: Record<string, unknown>) => process.send!(message);
const failure = (code: string, message: string) =>
  Object.assign(new Error(message), { code });

const cancelled = new Set<string>();
const requests = new Map<
  number,
  { resolve(value: unknown): void; reject(error: Error): void }
>();
let nextRequest = 0;

const createStore = (callId: string): Store => {
  const request =
    (method: keyof Store) =>
    (input?: unknown): Promise<any> => {
      if (cancelled.has(callId)) {
        return Promise.reject(failure("CANCELLED", "The call was cancelled."));
      }
      const id = nextRequest++;
      return new Promise((resolve, reject) => {
        requests.set(id, { resolve, reject });
        send({ type: "store", id, callId, method, input });
      });
    };
  return {
    list: request("list"),
    read: request("read"),
    create: request("create"),
    write: request("write"),
  };
};

// A client repeats a write when it did not see the answer. The answers of
// recent writes are kept so that the repetition does not apply them twice.
const REMEMBERED_WRITES = 2000;
const writes = new Map<string, { fingerprint: string; result: unknown }>();

const execute = async (id: string, scope: string, name: string, input: any) => {
  const schema = cloudSchemas[name as CloudCommand];
  if (!Object.hasOwn(cloudSchemas, name)) {
    throw failure(
      "UNKNOWN_COMMAND",
      `${name} is not available for cloud workspaces.`,
    );
  }
  const parsed = schema.safeParse(input ?? {});
  if (!parsed.success) {
    throw failure(
      "INVALID_ARGUMENT",
      parsed.error.issues
        .slice(0, 5)
        .map(({ path, message }) => `${path.join(".") || name}: ${message}`)
        .join("; "),
    );
  }
  const args = parsed.data as Record<string, any>;
  const key = args.requestId
    ? JSON.stringify([scope, name, args.documentId, args.requestId])
    : null;
  const fingerprint = key
    ? createHash("sha256").update(JSON.stringify(args)).digest("hex")
    : "";
  const previous = key ? writes.get(key) : undefined;
  if (previous) {
    if (previous.fingerprint !== fingerprint) {
      throw failure(
        "REQUEST_ID_CONFLICT",
        "requestId was already used with different arguments.",
      );
    }
    return previous.result;
  }
  const result = await runCommand(createStore(id), name as CloudCommand, args);
  if (key) {
    writes.set(key, { fingerprint, result });
    if (writes.size > REMEMBERED_WRITES) {
      writes.delete(writes.keys().next().value!);
    }
  }
  return result;
};

// Parsing and drawing are synchronous and share caches and the registry of
// custom fonts, so calls run one after another.
let queue = Promise.resolve();
const call = ({ id, scope, name, args }: Message & { type: "call" }) => {
  queue = queue.then(async () => {
    if (!cancelled.has(id)) {
      const response = await execute(id, scope, name, args).then(
        (result) => ({ result }),
        (error) => ({
          error: {
            code: error.code ?? "COMMAND_FAILED",
            message: error.message ?? "The command failed.",
          },
        }),
      );
      send({ type: "result", id, result: toToolResult(response) });
    }
    cancelled.delete(id);
  });
};

process.on("message", (message: Message) => {
  if (message.type === "call") {
    call(message);
  } else if (message.type === "cancel") {
    cancelled.add(message.id);
  } else if (message.type === "stored") {
    const request = requests.get(message.id);
    requests.delete(message.id);
    if (message.error) {
      request?.reject(failure(message.error.code, message.error.message));
    } else {
      request?.resolve(message.result);
    }
  }
});
process.on("disconnect", () => process.exit(0));

const listTools = async () => {
  const server = createCanvasServer(async () => ({}), {
    schemas: cloudSchemas,
    descriptions: cloudDescriptions,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "guzi-cloud-engine", version: "1.0.0" });
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  await client.close();
  return tools;
};
send({ type: "ready", tools: await listTools() });
