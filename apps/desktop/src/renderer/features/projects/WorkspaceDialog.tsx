import { useState } from "react";

import { Button } from "@excalidraw/excalidraw";
import { TextField } from "@excalidraw/excalidraw/components/TextField";

import { translate } from "../../shared/i18n/i18n";

import type { Workspace } from "../workspace/workspace";
import type { WorkspaceEdit } from "./WorkspaceSwitcher";

const sizeInMegabytes = (bytes: number) => (bytes / 1024 / 1024).toFixed(0);

/** The content of the dialog that creates, renames or removes a workspace. */
export const WorkspaceDialog = ({
  workspace,
  edit,
  onSettings,
  onClose,
}: {
  workspace: Workspace;
  edit: WorkspaceEdit;
  onSettings: () => void;
  onClose: () => void;
}) => {
  const t = (message: string, params?: Record<string, string | number>) =>
    translate(workspace.settings.language, message, params);
  const source = edit.kind === "create" ? edit.source : edit.workspace;
  const [name, setName] = useState(source?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const removing = edit.kind === "remove";
  const { signedIn, usage } = workspace.workspaces;

  if (edit.kind === "create" && !signedIn) {
    return (
      <>
        <div className="desktop-modal-body">
          <p>
            {t(
              "云端工作区需要谷子账号。请先在「设置 → 内置 MCP」里登录或注册。",
            )}
          </p>
        </div>
        <footer>
          <Button onSelect={onClose}>{t("取消")}</Button>
          <Button className="desktop-primary" onSelect={onSettings}>
            {t("打开设置")}
          </Button>
        </footer>
      </>
    );
  }

  const submit = async () => {
    if (busy || (!removing && !name.trim())) {
      return;
    }
    setBusy(true);
    setFailed(false);
    const succeeded = await (edit.kind === "create"
      ? workspace.createCloudWorkspace(name.trim(), edit.source?.id)
      : edit.kind === "rename"
      ? workspace.renameWorkspace(edit.workspace.id, name.trim())
      : workspace.removeWorkspace(edit.workspace.id));
    setBusy(false);
    if (succeeded) {
      onClose();
    } else {
      setFailed(true);
    }
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="desktop-modal-body">
        {!removing && (
          <label className="desktop-form-label">
            <TextField
              value={name}
              onChange={setName}
              label={t("工作区名称")}
              fullWidth
              selectOnRender
            />
          </label>
        )}
        {edit.kind === "create" && (
          <>
            <p>
              {edit.source
                ? t(
                    "「{name}」里的画布会复制一份到云端，这台电脑上的文件保持不变。",
                    { name: edit.source.name },
                  )
                : t(
                    "画布保存在云端，登录同一账号的电脑和网页都能打开。AI 客户端可以直接修改，不需要打开谷子画图。",
                  )}
            </p>
            {usage && (
              <p>
                {t("云端空间已用 {used} MB，共 {quota} MB。", {
                  used: sizeInMegabytes(usage.used),
                  quota: sizeInMegabytes(usage.quota),
                })}
              </p>
            )}
          </>
        )}
        {edit.kind === "remove" && (
          <p>
            {edit.workspace.kind === "cloud"
              ? t(
                  "「{name}」会从云端和所有登录的设备上删除。30 天内可以在账号网页上恢复。",
                  { name: edit.workspace.name },
                )
              : t("「{name}」会从列表中移除，文件夹和里面的画布保持不变。", {
                  name: edit.workspace.name,
                })}
          </p>
        )}
        {failed && (
          <p className="desktop-inline-error" role="alert">
            {workspace.error || t("操作失败，请重试。")}
          </p>
        )}
      </div>
      <footer>
        <Button onSelect={onClose} disabled={busy}>
          {t("取消")}
        </Button>
        <Button
          type="submit"
          onSelect={() => {}}
          className={removing ? "desktop-danger" : "desktop-primary"}
          disabled={busy || (!removing && !name.trim())}
        >
          {busy
            ? t("处理中…")
            : edit.kind === "create"
            ? t("创建")
            : edit.kind === "rename"
            ? t("确定")
            : edit.workspace.kind === "cloud"
            ? t("删除")
            : t("移除")}
        </Button>
      </footer>
    </form>
  );
};
