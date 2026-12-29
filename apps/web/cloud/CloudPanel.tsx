import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";
import {
  pencilIcon,
  PlusIcon,
  TrashIcon,
} from "@excalidraw/excalidraw/components/icons";
import Spinner from "@excalidraw/excalidraw/components/Spinner";
import { serializeAsJSON } from "@excalidraw/excalidraw/data/json";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { ACCOUNT_URL, CloudError, cloudApi, watchCloud } from "./api";
import { canvasPath, folderOf, freePath, titleOf } from "./paths";
import { openCloudFile } from "./route";

import "./cloud.scss";

import type {
  CloudFile,
  CloudTree,
  CloudUsage,
  CloudUser,
  CloudWorkspace,
} from "./api";

const LAST_WORKSPACE_KEY = "guzi-cloud-workspace";
const UNTITLED = "未命名画布";

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const LoginForm = ({ onSignedIn }: { onSignedIn: () => void }) => {
  const [mode, setMode] = useState<"password" | "code">("password");
  const [account, setAccount] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const byCode = mode === "code";

  const attempt = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      return true;
    } catch (failure) {
      setError(messageOf(failure));
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="cloud-login"
      onSubmit={async (event) => {
        event.preventDefault();
        const signedIn = await attempt(() =>
          byCode
            ? cloudApi.loginWithCode(account.trim(), secret.trim())
            : cloudApi.login(account.trim(), secret),
        );
        if (signedIn) {
          onSignedIn();
        }
      }}
    >
      <p>登录谷子账号后，画布保存在云端，换一台电脑也能接着画。</p>
      <label>
        {byCode ? "邮箱" : "用户名或邮箱"}
        <input
          key={mode}
          name="username"
          type={byCode ? "email" : "text"}
          autoComplete={byCode ? "email" : "username"}
          required
          value={account}
          onChange={(event) => setAccount(event.target.value)}
        />
      </label>
      <label>
        {byCode ? "验证码" : "密码"}
        <span className="cloud-login__secret">
          <input
            key={mode}
            name={byCode ? "code" : "password"}
            type={byCode ? "text" : "password"}
            inputMode={byCode ? "numeric" : undefined}
            autoComplete={byCode ? "one-time-code" : "current-password"}
            required
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
          />
          {byCode && (
            <button
              type="button"
              className="cloud-link"
              disabled={busy || !account.trim()}
              onClick={async () => {
                if (await attempt(() => cloudApi.requestCode(account.trim()))) {
                  setNotice("如果该邮箱已注册，验证码已发送。");
                }
              }}
            >
              发送验证码
            </button>
          )}
        </span>
      </label>
      {error && (
        <p className="cloud-error" role="alert">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      <button type="submit" className="cloud-submit" disabled={busy}>
        登录
      </button>
      <div className="cloud-login__links">
        <button
          type="button"
          className="cloud-link"
          onClick={() => {
            setMode(byCode ? "password" : "code");
            setSecret("");
            setError("");
          }}
        >
          {byCode ? "用密码登录" : "用邮箱验证码登录"}
        </button>
        <a href={ACCOUNT_URL} target="_blank" rel="noopener noreferrer">
          注册或找回密码
        </a>
      </div>
    </form>
  );
};

const FileRow = ({
  file,
  current,
  run,
  onOpen,
  onRenamed,
}: {
  file: CloudFile;
  current: boolean;
  run: (action: () => Promise<unknown>) => Promise<void>;
  onOpen: (fileId: string | null) => void;
  onRenamed?: (file: CloudFile) => void;
}) => {
  const [mode, setMode] = useState<"view" | "rename" | "remove">("view");
  const titleRef = useRef<HTMLButtonElement>(null);
  const title = titleOf(file.path);
  const [name, setName] = useState(title);

  // 改名、删除的按钮消失后把焦点放回这一行，否则键盘操作（包括 Esc）会失效
  const backToView = () => {
    flushSync(() => setMode("view"));
    titleRef.current?.focus();
  };

  if (mode === "rename") {
    return (
      <li>
        <form
          className="cloud-file"
          onSubmit={(event) => {
            event.preventDefault();
            backToView();
            const next = name.trim();
            if (next && next !== title) {
              run(async () => {
                const renamed = await cloudApi.rename(
                  file.id,
                  canvasPath(folderOf(file.path), next),
                );
                if (current) {
                  onRenamed?.(renamed.file);
                }
              });
            }
          }}
        >
          <input
            type="text"
            aria-label="新名称"
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <button type="submit" className="cloud-link">
            保存
          </button>
          <button type="button" className="cloud-link" onClick={backToView}>
            取消
          </button>
        </form>
      </li>
    );
  }

  if (mode === "remove") {
    return (
      <li className="cloud-file">
        <span className="cloud-file__title">
          删除「{title}」？30 天内可以在账号页恢复。
        </span>
        <button
          type="button"
          className="cloud-link cloud-link--danger"
          onClick={() =>
            run(async () => {
              await cloudApi.remove(file.id);
              if (current) {
                onOpen(null);
              }
            })
          }
        >
          删除
        </button>
        <button type="button" className="cloud-link" onClick={backToView}>
          取消
        </button>
      </li>
    );
  }

  const canvas = file.kind === "canvas";
  return (
    <li className="cloud-file" aria-current={current || undefined}>
      <button
        ref={titleRef}
        type="button"
        className="cloud-file__title"
        disabled={!canvas}
        title={canvas ? title : "演示文稿请在电脑端打开"}
        onClick={() => onOpen(file.id)}
      >
        {title}
        {!canvas && <small>演示文稿，请在电脑端打开</small>}
      </button>
      <time dateTime={new Date(file.updatedAt).toISOString()}>
        {new Date(file.updatedAt).toLocaleString("zh-CN", {
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        })}
      </time>
      {canvas && (
        <button
          type="button"
          className="cloud-icon"
          title="重命名"
          aria-label={`重命名「${title}」`}
          onClick={() => {
            setName(title);
            setMode("rename");
          }}
        >
          {pencilIcon}
        </button>
      )}
      <button
        type="button"
        className="cloud-icon"
        title="删除"
        aria-label={`删除「${title}」`}
        onClick={() => setMode("remove")}
      >
        {TrashIcon}
      </button>
    </li>
  );
};

export interface CloudPanelProps {
  currentFileId?: string | null;
  /** 当前画布只保存在本浏览器时提供：取出它的内容，用于存到云端 */
  getLocalContent?: () => string;
  /** 退出登录前，把正在编辑的画布存完；返回 false 表示没存成 */
  beforeSignOut?: () => Promise<boolean>;
  onSignedIn?: () => void;
  onRenamed?: (file: CloudFile) => void;
  onOpen?: () => void;
}

export const CloudPanel = ({
  currentFileId,
  getLocalContent,
  beforeSignOut,
  onSignedIn,
  onRenamed,
  onOpen,
}: CloudPanelProps) => {
  const [user, setUser] = useState<CloudUser | null | undefined>();
  const [workspaces, setWorkspaces] = useState<CloudWorkspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState(
    () => localStorage.getItem(LAST_WORKSPACE_KEY) ?? "",
  );
  const [usage, setUsage] = useState<CloudUsage | null>(null);
  const [tree, setTree] = useState<CloudTree | null>(null);
  const [newWorkspace, setNewWorkspace] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const { user } = await cloudApi.me();
      const list = await cloudApi.workspaces();
      setUser(user);
      setWorkspaces(list.workspaces);
      setUsage(list.usage);
      const active =
        list.workspaces.find((item) => item.id === workspaceId) ??
        list.workspaces[0];
      setTree(active ? await cloudApi.tree(active.id) : null);
    } catch (failure) {
      if (failure instanceof CloudError && failure.status === 401) {
        setUser(null);
      } else {
        setError(messageOf(failure));
      }
    }
  }, [workspaceId]);

  useEffect(() => {
    load();
  }, [load]);

  const signedIn = !!user;
  useEffect(
    () => (signedIn ? watchCloud(() => load()) : undefined),
    [signedIn, load],
  );

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await action();
      await load();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  };

  const open = (fileId: string | null) => {
    openCloudFile(fileId);
    onOpen?.();
  };

  const createCanvas = (folder: string, content?: string) =>
    run(async () => {
      if (!tree) {
        return;
      }
      const { file } = await cloudApi.create(
        tree.workspace.id,
        freePath(folder, UNTITLED, tree.files),
        content ?? serializeAsJSON([], {}, {}, "local"),
      );
      open(file.id);
    });

  const selectWorkspace = (id: string) => {
    localStorage.setItem(LAST_WORKSPACE_KEY, id);
    setWorkspaceId(id);
  };

  if (user === undefined) {
    return (
      <div className="cloud-panel">
        {error ? (
          <p className="cloud-error" role="alert">
            {error}
          </p>
        ) : (
          <Spinner />
        )}
      </div>
    );
  }

  if (!user) {
    return (
      <div className="cloud-panel">
        <LoginForm
          onSignedIn={() => {
            setError("");
            load();
            onSignedIn?.();
          }}
        />
      </div>
    );
  }

  const folders = tree
    ? [
        ...new Set([
          "",
          ...tree.folders,
          ...tree.files.map((file) => folderOf(file.path)),
        ]),
      ]
    : [];
  const megabytes = (size: number) => (size / 1024 / 1024).toFixed(1);

  return (
    <div className="cloud-panel">
      <div className="cloud-bar">
        {workspaces.length > 0 && (
          <select
            aria-label="云端工作区"
            value={tree?.workspace.id}
            onChange={(event) => selectWorkspace(event.target.value)}
          >
            {workspaces.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          className="cloud-link"
          onClick={() => setNewWorkspace(workspaces.length ? "" : "我的画布")}
        >
          新建工作区
        </button>
        <span className="cloud-bar__user">
          {user.nickname || user.username}
          <button
            type="button"
            className="cloud-link"
            disabled={busy}
            onClick={() =>
              run(async () => {
                if (beforeSignOut && !(await beforeSignOut())) {
                  throw new Error("当前画布还没有保存到云端，请稍后再退出。");
                }
                await cloudApi.logout();
                open(null);
              })
            }
          >
            退出登录
          </button>
        </span>
      </div>

      {newWorkspace !== null && (
        <form
          className="cloud-file"
          onSubmit={(event) => {
            event.preventDefault();
            run(async () => {
              const created = await cloudApi.createWorkspace(
                newWorkspace.trim(),
              );
              selectWorkspace(created.workspace.id);
              setNewWorkspace(null);
            });
          }}
        >
          <input
            type="text"
            aria-label="工作区名称"
            placeholder="工作区名称"
            autoFocus
            required
            value={newWorkspace}
            onChange={(event) => setNewWorkspace(event.target.value)}
          />
          <button type="submit" className="cloud-link" disabled={busy}>
            创建
          </button>
          <button
            type="button"
            className="cloud-link"
            onClick={() => setNewWorkspace(null)}
          >
            取消
          </button>
        </form>
      )}

      {error && (
        <p className="cloud-error" role="alert">
          {error}
        </p>
      )}

      {tree ? (
        <>
          <div className="cloud-bar">
            <FilledButton
              label="新建画布"
              icon={PlusIcon}
              disabled={busy}
              onClick={() => createCanvas("")}
            />
            {getLocalContent && (
              <FilledButton
                label="把当前画布存到云端"
                variant="outlined"
                disabled={busy}
                onClick={() => createCanvas("", getLocalContent())}
              />
            )}
          </div>
          <div className="cloud-files">
            {folders.map((folder) => {
              const files = tree.files.filter(
                (file) => folderOf(file.path) === folder,
              );
              return (
                <section key={folder}>
                  {folder && (
                    <h3>
                      {folder}
                      <button
                        type="button"
                        className="cloud-icon"
                        title="在这个文件夹里新建画布"
                        aria-label={`在「${folder}」里新建画布`}
                        disabled={busy}
                        onClick={() => createCanvas(folder)}
                      >
                        {PlusIcon}
                      </button>
                    </h3>
                  )}
                  <ul>
                    {files.map((file) => (
                      <FileRow
                        key={file.id}
                        file={file}
                        current={file.id === currentFileId}
                        run={run}
                        onOpen={open}
                        onRenamed={onRenamed}
                      />
                    ))}
                  </ul>
                </section>
              );
            })}
            {!tree.files.length && <p>这个工作区还没有画布。</p>}
          </div>
        </>
      ) : (
        <p>还没有云端工作区。新建一个，就可以把画布保存到云端。</p>
      )}

      {usage && (
        <p className="cloud-usage">
          已用 {megabytes(usage.used)} MB，共 {megabytes(usage.quota)} MB
        </p>
      )}
    </div>
  );
};
