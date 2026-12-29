/**
 * 谷子账号的云端工作区接口。网页和 `/api` 同域名，登录状态放在 HttpOnly cookie 里，
 * 这里不接触也不保存任何凭据。
 */

export const ACCOUNT_URL = "https://account.guzilab.com";

export interface CloudUser {
  id: string;
  username: string;
  nickname: string;
}

export interface CloudWorkspace {
  id: string;
  name: string;
}

export interface CloudFile {
  id: string;
  workspaceId: string;
  path: string;
  kind: "canvas" | "presentation";
  revision: number;
  size: number;
  updatedAt: number;
}

export interface CloudTree {
  workspace: CloudWorkspace;
  folders: string[];
  files: CloudFile[];
}

export interface CloudUsage {
  used: number;
  quota: number;
}

export class CloudError extends Error {
  constructor(
    /** 0 表示请求没有到达服务器 */
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** 每个窗口一个编号：变化通知会带回它，用来忽略自己造成的变化。 */
const CLIENT_ID = crypto.randomUUID();

const request = async <T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> => {
  let response: Response;
  try {
    response = await fetch(`/api/v1/${path}`, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        "X-Guzi-Client": CLIENT_ID,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new CloudError(0, "offline", "连不上云端，请检查网络。");
  }
  // 没有部署云端服务的站点会返回网页或空内容
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    throw new CloudError(
      response.ok ? 503 : response.status,
      data?.error ?? "unavailable",
      data?.message ?? "云端服务暂时不可用，请稍后再试。",
    );
  }
  return data;
};

export const cloudApi = {
  me: () => request<{ user: CloudUser }>("GET", "me"),
  requestCode: (email: string) =>
    request<{ cooldownSeconds?: number }>("POST", "auth/code", {
      purpose: "login",
      channel: "email",
      target: email,
    }),
  login: (identifier: string, password: string) =>
    request("POST", "auth/login", { identifier, password }),
  loginWithCode: (email: string, code: string) =>
    request("POST", "auth/login/code", {
      channel: "email",
      target: email,
      code,
    }),
  logout: () => request("POST", "auth/logout", {}),

  workspaces: () =>
    request<{ workspaces: CloudWorkspace[]; usage: CloudUsage }>(
      "GET",
      "graph/workspaces",
    ),
  createWorkspace: (name: string) =>
    request<{ workspace: CloudWorkspace }>("POST", "graph/workspaces", {
      name,
    }),
  tree: (workspaceId: string) =>
    request<CloudTree>("GET", `graph/workspaces/${workspaceId}/files`),
  read: (fileId: string) =>
    request<{ file: CloudFile; content: string }>(
      "GET",
      `graph/files/${fileId}`,
    ),
  create: (workspaceId: string, path: string, content: string) =>
    request<{ file: CloudFile }>(
      "POST",
      `graph/workspaces/${workspaceId}/files`,
      { path, content },
    ),
  write: (fileId: string, baseRevision: number, content: string) =>
    request<{ file: CloudFile }>("PUT", `graph/files/${fileId}`, {
      baseRevision,
      content,
    }),
  rename: (fileId: string, path: string) =>
    request<{ file: CloudFile }>("PATCH", `graph/files/${fileId}`, { path }),
  remove: (fileId: string) => request("DELETE", `graph/files/${fileId}`),
};

/**
 * 其他窗口、电脑或 MCP 改动工作区时调用 `onChange`。
 * 重新连上后也调用一次（不带工作区编号），补上断线期间的变化。
 */
export const watchCloud = (onChange: (workspaceId: string | null) => void) => {
  let source: EventSource | null = null;
  let timer: number | undefined;
  const connect = () => {
    source = new EventSource("/api/v1/graph/events");
    source.addEventListener("ready", () => onChange(null));
    source.addEventListener("change", (event) => {
      const { workspaceId, client } = JSON.parse(event.data);
      if (client !== CLIENT_ID) {
        onChange(workspaceId);
      }
    });
    source.onerror = () => {
      // 网络中断时浏览器自己重连；服务器拒绝（例如登录过期）时会直接关闭
      if (source?.readyState === EventSource.CLOSED) {
        timer = window.setTimeout(connect, 30_000);
      }
    };
  };
  connect();
  return () => {
    window.clearTimeout(timer);
    source?.close();
  };
};
