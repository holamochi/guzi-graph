import { EVENT, MIME_TYPES, preventUnload } from "@excalidraw/common";
import { hashElementsVersion } from "@excalidraw/element";
import {
  CommandPalette,
  DEFAULT_CATEGORIES,
} from "@excalidraw/excalidraw/components/CommandPalette/CommandPalette";
import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";
import { OverwriteConfirmDialog } from "@excalidraw/excalidraw/components/OverwriteConfirm/OverwriteConfirm";
import Spinner from "@excalidraw/excalidraw/components/Spinner";
import { loadFromBlob } from "@excalidraw/excalidraw/data/blob";
import { serializeAsJSON } from "@excalidraw/excalidraw/data/json";
import { useHandleLibrary } from "@excalidraw/excalidraw/data/library";
import {
  DefaultSidebar,
  Excalidraw,
  Footer,
} from "@excalidraw/excalidraw/index";
import { cleanAppStateForExport } from "@excalidraw/excalidraw/appState";
import React, { useCallback, useEffect, useRef, useState } from "react";

import type { ExcalidrawElement } from "@excalidraw/element/types";
import type {
  AppState,
  BinaryFiles,
  ExcalidrawImperativeAPI,
  ExcalidrawInitialDataState,
} from "@excalidraw/excalidraw/types";

import { useSetAtom } from "../app-jotai";
import { useAppLangCode } from "../app-language/language-state";
import { AppMainMenu } from "../components/AppMainMenu";
import { LibraryIndexedDBAdapter } from "../data/LocalData";
import { useHandleAppTheme } from "../useHandleAppTheme";

import { watchCloud } from "./api";
import { CloudDialog, cloudDialogOpenAtom } from "./CloudDialog";
import { CloudDocument, openCloudFileContent } from "./CloudDocument";
import { CloudPanel } from "./CloudPanel";
import { titleOf } from "./paths";
import { openCloudFile, replaceCloudFile, useCloudRoute } from "./route";

import type { CloudSnapshot, CloudState } from "./CloudDocument";

interface EditorContent {
  elements: readonly ExcalidrawElement[];
  appState: AppState;
  files: BinaryFiles;
}

/** 重新载入时换一个 `key`，编辑器据此重新挂载。 */
interface EditorScene {
  key: number;
  initialData: ExcalidrawInitialDataState;
}

const STATUS_TEXT: Record<CloudState["status"], string> = {
  saved: "已保存到云端",
  saving: "正在保存…",
  offline: "暂时连不上云端，恢复后自动保存",
  "signed-out": "登录已过期，重新登录后继续保存",
  deleted: "这个画布已从云端删除",
  error: "没有保存",
};

const snapshotOf = ({
  elements,
  appState,
  files,
}: EditorContent): CloudSnapshot => {
  const { subscenes, ...state } = cleanAppStateForExport(appState);
  return {
    signature: JSON.stringify([
      elements.length,
      hashElementsVersion(elements),
      state,
      Object.entries(subscenes ?? {}).map(([id, scene]) => [
        id,
        scene.title,
        scene.elements.length,
        hashElementsVersion(scene.elements),
      ]),
      Object.keys(files).length,
    ]),
    busy:
      appState.cursorButton === "down" ||
      !!appState.newElement ||
      !!appState.editingTextElement,
    serialize: () =>
      serializeAsJSON(
        elements.filter((element) => !element.isDeleted),
        appState,
        files,
        "local",
      ),
  };
};

const loadScene = async (
  content: string,
  path: string,
  view?: AppState,
): Promise<ExcalidrawInitialDataState> => {
  const scene = await loadFromBlob(
    new Blob([content], { type: MIME_TYPES.excalidraw }),
    null,
    null,
  );
  return {
    ...scene,
    appState: {
      ...scene.appState,
      name: titleOf(path),
      ...(view && {
        scrollX: view.scrollX,
        scrollY: view.scrollY,
        zoom: view.zoom,
      }),
    },
    scrollToContent: !view,
  };
};

export const CloudEditor = () => {
  const [fileId] = useState(useCloudRoute().fileId!);
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState("");
  const [scene, setScene] = useState<EditorScene | null>(null);
  const [cloud, setCloud] = useState<CloudState | null>(null);
  const [excalidrawAPI, setExcalidrawAPI] =
    useState<ExcalidrawImperativeAPI | null>(null);
  const setDialogOpen = useSetAtom(cloudDialogOpenAtom);
  const { editorTheme, appTheme, setAppTheme } = useHandleAppTheme();
  const [langCode] = useAppLangCode();

  const documentRef = useRef<CloudDocument | null>(null);
  // 编辑器最近一次的内容；离开画布时编辑器已经卸载，仍要用它保存
  const contentRef = useRef<EditorContent | null>(null);
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const unsavedRef = useRef(false);

  useHandleLibrary({
    excalidrawAPI,
    libraryUrlImport: false,
    adapter: LibraryIndexedDBAdapter,
  });

  useEffect(() => {
    let active = true;
    let stopWatching = () => {};
    setFailure("");

    const show = async (content: string, view?: AppState) => {
      const path = documentRef.current!.file.path;
      const initialData = await loadScene(content, path, view);
      if (active) {
        // 新的编辑器载入完成之前，没有可以保存的内容
        contentRef.current = null;
        setScene((current) => ({ key: (current?.key ?? 0) + 1, initialData }));
      }
    };

    const start = async () => {
      const opened = await openCloudFileContent(fileId);
      if (!active) {
        return;
      }
      const cloudDocument = new CloudDocument(opened.file, {
        snapshot: () => contentRef.current && snapshotOf(contentRef.current),
        onState: setCloud,
        onMoved: (file) => replaceCloudFile(file.id),
        onReload: (content) => {
          show(content, contentRef.current?.appState).catch((error) =>
            setFailure(error.message),
          );
        },
        notify: (message) =>
          apiRef.current?.setToast({ message, duration: 12_000 }),
      });
      documentRef.current = cloudDocument;
      unsavedRef.current = opened.unsaved;
      await show(opened.content);
      if (!active) {
        return;
      }
      setCloud({ file: opened.file, status: "saved" });
      if (opened.notice) {
        setNotice(opened.notice);
      }
      stopWatching = watchCloud((workspaceId) => {
        if (!workspaceId || workspaceId === cloudDocument.file.workspaceId) {
          cloudDocument.checkRemote();
        }
      });
    };
    start().catch((error) => active && setFailure(error.message));

    return () => {
      active = false;
      stopWatching();
      documentRef.current?.dispose();
      documentRef.current = null;
    };
  }, [fileId, attempt]);

  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (notice && excalidrawAPI) {
      excalidrawAPI.setToast({ message: notice, duration: 12_000 });
      setNotice("");
    }
  }, [notice, excalidrawAPI]);

  useEffect(() => {
    const saveNow = () => {
      if (documentRef.current?.hasUnsavedChanges()) {
        documentRef.current.save();
      }
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        saveNow();
      }
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (documentRef.current?.hasUnsavedChanges()) {
        documentRef.current.save();
        preventUnload(event);
      }
    };
    window.addEventListener(EVENT.BLUR, saveNow);
    window.addEventListener("online", saveNow);
    window.addEventListener(EVENT.BEFORE_UNLOAD, onBeforeUnload);
    document.addEventListener(EVENT.VISIBILITY_CHANGE, onVisibilityChange);
    return () => {
      window.removeEventListener(EVENT.BLUR, saveNow);
      window.removeEventListener("online", saveNow);
      window.removeEventListener(EVENT.BEFORE_UNLOAD, onBeforeUnload);
      document.removeEventListener(EVENT.VISIBILITY_CHANGE, onVisibilityChange);
    };
  }, []);

  const onChange = useCallback(
    (
      elements: readonly ExcalidrawElement[],
      appState: AppState,
      files: BinaryFiles,
    ) => {
      if (contentRef.current) {
        contentRef.current = { elements, appState, files };
        documentRef.current?.changed();
      }
    },
    [],
  );

  const onInitialize = useCallback((api: ExcalidrawImperativeAPI) => {
    apiRef.current = api;
    contentRef.current = {
      elements: api.getSceneElementsIncludingDeleted(),
      appState: api.getAppState(),
      files: api.getFiles(),
    };
    documentRef.current?.loaded(unsavedRef.current);
    unsavedRef.current = false;
    setExcalidrawAPI(api);
  }, []);

  if (failure || !scene || !cloud) {
    return (
      <div className="excalidraw cloud-page">
        {failure ? (
          <main>
            <h1>云端文件</h1>
            <p role="alert">{failure}</p>
            <CloudPanel
              onSignedIn={() => setAttempt((current) => current + 1)}
            />
            <div className="cloud-bar">
              <FilledButton
                label="重试"
                variant="outlined"
                onClick={() => setAttempt((current) => current + 1)}
              />
              <FilledButton
                label="回到本浏览器的画布"
                variant="outlined"
                onClick={() => openCloudFile(null)}
              />
            </div>
          </main>
        ) : (
          <Spinner />
        )}
      </div>
    );
  }

  const title = titleOf(cloud.file.path);
  const statusText = cloud.message ?? STATUS_TEXT[cloud.status];

  return (
    <div style={{ height: "100%" }} className="excalidraw-app">
      <Excalidraw
        key={scene.key}
        aiEnabled={false}
        initialData={scene.initialData}
        onInitialize={onInitialize}
        onChange={onChange}
        name={title}
        langCode={langCode}
        theme={editorTheme}
        onThemeChange={setAppTheme}
        detectScroll={false}
        handleKeyboardGlobally={true}
        autoFocus={true}
        UIOptions={{
          textSelectionToolbar: true,
          libraryRemoteActions: false,
          canvasActions: { toggleTheme: true },
        }}
        renderTopRightUI={(isMobile) =>
          // 手机上这里放的是编辑器自己的按钮，只在需要用户处理时换成提示
          isMobile && ["saved", "saving"].includes(cloud.status) ? null : (
            <button
              type="button"
              className="cloud-status"
              data-status={cloud.status}
              title={`${title}：${statusText}`}
              onClick={() => setDialogOpen(true)}
            >
              {isMobile ? statusText : title}
            </button>
          )
        }
      >
        <AppMainMenu
          onCollabDialogOpen={() => {}}
          isCollaborating={false}
          isCollabEnabled={false}
          theme={appTheme}
          refresh={() => {}}
        />
        <OverwriteConfirmDialog>
          <OverwriteConfirmDialog.Actions.ExportToImage />
          <OverwriteConfirmDialog.Actions.SaveToDisk />
        </OverwriteConfirmDialog>
        <Footer>
          <div className="cloud-footer" data-status={cloud.status}>
            <span role="status">{statusText}</span>
            {cloud.status === "signed-out" && (
              <button
                type="button"
                className="cloud-link"
                onClick={() => setDialogOpen(true)}
              >
                登录
              </button>
            )}
            {cloud.status === "deleted" && (
              <button
                type="button"
                className="cloud-link"
                onClick={() => documentRef.current?.restore()}
              >
                重新保存一份
              </button>
            )}
          </div>
        </Footer>
        <DefaultSidebar />
        <CommandPalette
          customCommandPaletteItems={[
            {
              label: "云端文件",
              category: DEFAULT_CATEGORIES.app,
              predicate: true,
              keywords: ["cloud", "files"],
              perform: () => setDialogOpen(true),
            },
          ]}
        />
        <CloudDialog
          currentFileId={cloud.file.id}
          onRenamed={(file) => documentRef.current?.renamed(file)}
          onSignedIn={() => documentRef.current?.save()}
          beforeSignOut={async () => {
            await documentRef.current?.save();
            return !documentRef.current?.hasUnsavedChanges();
          }}
        />
      </Excalidraw>
    </div>
  );
};
