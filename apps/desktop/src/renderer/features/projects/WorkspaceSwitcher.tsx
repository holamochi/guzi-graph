import { useId, useState } from "react";

import {
  checkIcon,
  chevronDownIcon,
  CloseIcon,
  LoadIcon,
  PenModeIcon,
  PlusIcon,
  TrashIcon,
} from "@excalidraw/excalidraw/components/icons";

import { translate } from "../../shared/i18n/i18n";

import { ProjectContextMenu } from "./ProjectContextMenu";

import type { ProjectWorkspace } from "../../../shared/desktop-api";
import type { Workspace } from "../workspace/workspace";

export type WorkspaceEdit =
  | { kind: "create"; source?: ProjectWorkspace }
  | { kind: "rename" | "remove"; workspace: ProjectWorkspace };

export const FolderIcon = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
    <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4.6l2 2.2h8.4A1.5 1.5 0 0 1 21 9.7v7.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" />
  </svg>
);

export const CloudIcon = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
    <path d="M7 18.5a4.2 4.2 0 0 1-.5-8.4 5.6 5.6 0 0 1 10.8 1.1 3.7 3.7 0 0 1-.3 7.3z" />
  </svg>
);

export const activeWorkspace = ({ workspaces }: Workspace) =>
  workspaces.workspaces.find(({ id }) => id === workspaces.activeId);

/** Shows the open workspace and switches between local and cloud ones. */
export const WorkspaceSwitcher = ({
  root,
  workspace,
  onEdit,
}: {
  root: HTMLElement;
  workspace: Workspace;
  onEdit: (edit: WorkspaceEdit) => void;
}) => {
  const t = (message: string) =>
    translate(workspace.settings.language, message);
  const id = useId();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const active = activeWorkspace(workspace);
  const rect = anchor?.getBoundingClientRect();
  return (
    <>
      <button
        type="button"
        className="desktop-workspace-switcher"
        aria-label={t("切换工作区")}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        aria-controls={anchor ? id : undefined}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
      >
        {active?.kind === "cloud" ? CloudIcon : FolderIcon}
        <span>{active?.name ?? t("选择工作区")}</span>
        {chevronDownIcon}
      </button>
      {anchor && rect && (
        <ProjectContextMenu
          id={id}
          root={root}
          anchor={anchor}
          label={t("工作区")}
          left={rect.left}
          top={rect.bottom + 6}
          align="start"
          onClose={(restoreFocus) => {
            if (restoreFocus) {
              anchor.focus({ preventScroll: true });
            }
            setAnchor(null);
          }}
          items={[
            ...workspace.workspaces.workspaces.map((item) => ({
              label: item.name,
              icon:
                item === active
                  ? checkIcon
                  : item.kind === "cloud"
                  ? CloudIcon
                  : FolderIcon,
              title:
                item.kind === "cloud" ? t("云端工作区") : item.rootDirectory,
              onSelect: () => void workspace.openWorkspace(item.id),
            })),
            {
              label: t("添加本地文件夹…"),
              icon: LoadIcon,
              separatorBefore: workspace.workspaces.workspaces.length > 0,
              onSelect: () => void workspace.changeDirectory(),
            },
            {
              label: t("新建云端工作区…"),
              icon: PlusIcon,
              onSelect: () => onEdit({ kind: "create" }),
            },
            ...(active
              ? [
                  active.kind === "local"
                    ? {
                        label: t("把当前工作区复制到云端…"),
                        icon: CloudIcon,
                        separatorBefore: true,
                        onSelect: () =>
                          onEdit({ kind: "create", source: active }),
                      }
                    : {
                        label: t("把当前工作区复制到电脑…"),
                        icon: FolderIcon,
                        separatorBefore: true,
                        onSelect: () =>
                          void workspace.copyWorkspaceToComputer(active.id),
                      },
                  {
                    label: t("重命名当前工作区…"),
                    icon: PenModeIcon,
                    onSelect: () =>
                      onEdit({ kind: "rename", workspace: active }),
                  },
                  {
                    label:
                      active.kind === "cloud"
                        ? t("删除当前云端工作区…")
                        : t("从列表移除当前工作区…"),
                    icon: active.kind === "cloud" ? TrashIcon : CloseIcon,
                    danger: true,
                    onSelect: () =>
                      onEdit({ kind: "remove", workspace: active }),
                  },
                ]
              : []),
          ]}
        />
      )}
    </>
  );
};

/** Says where the files of the open workspace are and whether they are synced. */
export const WorkspaceStatus = ({ workspace }: { workspace: Workspace }) => {
  const t = (message: string, params?: Record<string, string | number>) =>
    translate(workspace.settings.language, message, params);
  const active = activeWorkspace(workspace);
  if (active?.kind !== "cloud") {
    return (
      <span className="desktop-local-label">{t("文件保存在这台电脑上")}</span>
    );
  }
  const { status, issues, message } = active;
  const text = issues.length
    ? t("{count} 个文件没有同步", { count: issues.length })
    : {
        synced: t("已同步到云端"),
        syncing: t("正在同步…"),
        offline: t("离线，联网后自动同步"),
        error: t("同步失败，稍后自动重试"),
      }[status];
  return (
    <span
      className={`desktop-local-label${
        status === "error" ? " desktop-inline-error" : ""
      }`}
      role="status"
      title={
        issues.map((issue) => `${issue.path}：${issue.message}`).join("\n") ||
        message
      }
    >
      {text}
    </span>
  );
};
