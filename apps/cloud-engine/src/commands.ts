import { randomUUID } from "node:crypto";

import { getCommonBounds, getNonDeletedElements } from "@excalidraw/element";
import { getDefaultAppState } from "@excalidraw/excalidraw/appState";
import { collectSubcanvasScenes } from "@excalidraw/excalidraw/subcanvas";

import {
  CANVAS_CAPABILITIES,
  CanvasCommandError,
  prepareCanvasOperations,
} from "../../desktop/src/renderer/features/plugins/canvasCommands";
import {
  copyPresentationScene,
  createPresentation,
  getSlideBounds,
} from "../../desktop/src/renderer/features/presentation/model";

import {
  applyToTarget,
  parseDocument,
  resolveTarget,
  serializeDocument,
  serializeScene,
} from "./documents";
import { exportSlide, exportSnapshot } from "./export";

import type {
  Presentation,
  PresentationSlide,
} from "../../desktop/src/renderer/features/presentation/model";
import type { SceneSnapshot } from "../../desktop/src/renderer/shared/model/document";
import type { OpenDocument } from "./documents";
import type { ImageFormat } from "./export";
import type { Store, StoredFile, StoredWorkspace } from "./store";
import type { CloudCommand } from "./tools";

const EXTENSIONS = {
  canvas: ".excalidraw",
  presentation: ".guzi-presentation",
} as const;

type Arguments = Record<string, any>;

const titleOf = (path: string) =>
  path
    .split("/")
    .at(-1)!
    .replace(/\.(?:excalidraw|guzi-presentation)$/i, "");

const describe = (file: StoredFile) => ({
  documentId: file.id,
  path: `${file.workspaceName}/${file.path}`,
  title: titleOf(file.path),
  revision: file.revision,
  dirty: false,
  initialized: true,
  kind: file.kind,
  workspaceId: file.workspaceId,
});

const describeDeck = (file: StoredFile, deck: Presentation) => ({
  ...describe(file),
  width: deck.width,
  height: deck.height,
  slides: deck.slides.map((slide, index) => ({
    id: slide.id,
    title: slide.title,
    index,
    bounds: getSlideBounds(slide, deck.width, deck.height),
    elementCount:
      slide.scene.elements?.filter((element) => !element.isDeleted).length ?? 0,
  })),
});

const emptyScene = (): SceneSnapshot => ({
  elements: [],
  appState: {
    ...getDefaultAppState(),
    width: 0,
    height: 0,
    offsetLeft: 0,
    offsetTop: 0,
  },
  files: {},
});

const open = async (store: Store, id: string) => {
  const { content, ...file } = await store.read({ id });
  return { file, document: await parseDocument(content) };
};

const openDeck = async (store: Store, id: string) => {
  const { file, document } = await open(store, id);
  if (document.kind !== "presentation") {
    throw new CanvasCommandError(
      "UNSUPPORTED_TARGET",
      "This command requires a presentation document.",
    );
  }
  return { file, document, deck: document.deck };
};

const assertRevision = (file: StoredFile, expected: number) => {
  if (file.revision !== expected) {
    throw new CanvasCommandError(
      "REVISION_CONFLICT",
      `Expected revision ${file.revision}. Read the document and retry.`,
    );
  }
};

const save = (store: Store, file: StoredFile, document: OpenDocument) =>
  store.write({
    id: file.id,
    baseRevision: file.revision,
    content: serializeDocument(document),
  });

/** Creates a file and, if the name is taken, numbers it as the app does. */
const create = async (
  store: Store,
  { title, folder, workspaceId }: Arguments,
  document: OpenDocument,
) => {
  if (/[\\/]/.test(title)) {
    throw new CanvasCommandError(
      "INVALID_ARGUMENT",
      "title must be a file name; use folder for the location.",
    );
  }
  const content = serializeDocument(document);
  const directory = folder ? `${folder.replace(/^\/+|\/+$/g, "")}/` : "";
  for (let number = 1; ; number++) {
    try {
      return await store.create({
        workspaceId,
        path: `${directory}${title}${number > 1 ? ` ${number}` : ""}${
          EXTENSIONS[document.kind]
        }`,
        content,
      });
    } catch (error) {
      if ((error as { code?: string }).code !== "PATH_EXISTS" || number >= 50) {
        throw error;
      }
    }
  }
};

const describeWorkspace = ({ id, name, folders, files }: StoredWorkspace) => ({
  workspaceId: id,
  name,
  folders,
  canvases: files.map(describe),
});

const findSlide = (deck: Presentation, id: unknown) => {
  if (typeof id !== "string") {
    throw new CanvasCommandError("INVALID_ARGUMENT", "slideId is required.");
  }
  const index = deck.slides.findIndex((slide) => slide.id === id);
  if (index < 0) {
    throw new CanvasCommandError("NOT_FOUND", "Slide does not exist.");
  }
  return index;
};

const updateDeck = async (
  store: Store,
  deck: Presentation,
  operation: Arguments,
) => {
  const { slides } = deck;
  switch (operation.type) {
    case "add": {
      const index = operation.afterSlideId
        ? findSlide(deck, operation.afterSlideId)
        : slides.length - 1;
      slides.splice(index + 1, 0, {
        id: randomUUID(),
        title: operation.title ?? `页面 ${slides.length + 1}`,
        scene: {
          appState: { viewBackgroundColor: "#ffffff", subscenes: {} },
          elements: [],
          files: {},
        },
      });
      return;
    }
    case "duplicate": {
      const index = findSlide(deck, operation.slideId);
      const source = slides[index];
      slides.splice(index + 1, 0, {
        ...source,
        id: randomUUID(),
        title: `${source.title} 副本`,
        scene: copyPresentationScene(source.scene),
      });
      return;
    }
    case "rename":
      slides[findSlide(deck, operation.slideId)].title = operation.title;
      return;
    case "move": {
      const index = findSlide(deck, operation.slideId);
      if (operation.toIndex >= slides.length) {
        throw new CanvasCommandError(
          "INVALID_ARGUMENT",
          "toIndex is outside the slide list.",
        );
      }
      slides.splice(operation.toIndex, 0, slides.splice(index, 1)[0]);
      return;
    }
    case "delete": {
      const index = findSlide(deck, operation.slideId);
      if (slides.length === 1) {
        throw new CanvasCommandError(
          "INVALID_ARGUMENT",
          "A presentation must retain at least one slide.",
        );
      }
      slides.splice(index, 1);
      return;
    }
    case "copy_from": {
      const source = await openDeck(store, operation.sourceDocumentId);
      const slide =
        source.deck.slides[findSlide(source.deck, operation.sourceSlideId)];
      const copy: PresentationSlide = {
        id: randomUUID(),
        title: slide.title,
        bounds: {
          ...getSlideBounds(slide, source.deck.width, source.deck.height),
        },
        scene: copyPresentationScene(slide.scene),
      };
      slides.push(copy);
      return;
    }
    default:
      throw new CanvasCommandError(
        "INVALID_ARGUMENT",
        "Unknown presentation operation.",
      );
  }
};

/** Runs one command; the arguments have been checked against its schema. */
export const runCommand = async (
  store: Store,
  command: CloudCommand,
  args: Arguments,
): Promise<unknown> => {
  switch (command) {
    case "get_capabilities":
      return {
        version: 2,
        storage: "cloud",
        maxRequestBytes: 2 * 1024 * 1024,
        canvas: CANVAS_CAPABILITIES,
        targets: {
          canvas: "documentId",
          slide: "documentId + slideId",
          subcanvas: "documentId + optional slideId + subsceneId",
        },
        presentations: {
          create: "create_presentation",
          read: "read_presentation",
          operations: [
            "add",
            "duplicate",
            "rename",
            "move",
            "delete",
            "copy_from",
          ],
          export: ["png", "svg"],
          format: "guzi-presentation",
          aspectRatio: "16:9",
        },
        defaults: {
          roughness: 1,
          strokeWidth: 2,
          fontFamily: 5,
          style: "hand-drawn unless explicitly requested otherwise",
        },
        requiresDesktopApp: [
          "local workspaces",
          "PDF export",
          "playback",
          "plugins",
          "undo and redo",
        ],
      };
    case "list_canvases":
      return { workspaces: (await store.list()).map(describeWorkspace) };
    case "open_canvas": {
      const files = (await store.list()).flatMap(({ files }) => files);
      const matches = files.filter(
        (file) =>
          file.id === args.path ||
          `${file.workspaceName}/${file.path}` === args.path,
      );
      if (matches.length !== 1) {
        throw new CanvasCommandError(
          "NOT_FOUND",
          matches.length
            ? "Several files have this path. Use the documentId from list_canvases."
            : "No cloud file has this path. Use a path from list_canvases.",
        );
      }
      const { file, document } = await open(store, matches[0].id);
      return document.kind === "presentation"
        ? describeDeck(file, document.deck)
        : describe(file);
    }
    case "create_canvas":
      return describe(
        await create(store, args, { kind: "canvas", scene: emptyScene() }),
      );
    case "create_presentation": {
      const source = args.sourceDocumentId
        ? resolveTarget((await open(store, args.sourceDocumentId)).document, {})
            .root
        : undefined;
      const deck = createPresentation(
        randomUUID(),
        "第 1 页",
        source ? JSON.parse(serializeScene(source)) : {},
      );
      const live = getNonDeletedElements(source?.elements ?? []);
      if (live.length) {
        const [x1, y1, x2, y2] = getCommonBounds(live);
        const width = Math.max(x2 - x1, ((y2 - y1) * 16) / 9, 128) / 0.9;
        const height = (width * 9) / 16;
        deck.slides[0].bounds = {
          x: (x1 + x2 - width) / 2,
          y: (y1 + y2 - height) / 2,
          width,
          height,
        };
      }
      return describeDeck(
        await create(store, args, { kind: "presentation", deck }),
        deck,
      );
    }
    case "read_presentation": {
      const { file, deck } = await openDeck(store, args.documentId);
      return describeDeck(file, deck);
    }
    case "update_presentation": {
      const { file, document, deck } = await openDeck(store, args.documentId);
      assertRevision(file, args.expectedRevision);
      if (args.operation.type === "select") {
        findSlide(deck, args.operation.slideId);
        return describeDeck(file, deck);
      }
      await updateDeck(store, deck, args.operation);
      return describeDeck(await save(store, file, document), deck);
    }
    case "save_canvas":
    case "save_presentation": {
      const { content: _content, ...file } = await store.read({
        id: args.documentId,
      });
      return describe(file);
    }
    case "export_presentation": {
      const { file, deck } = await openDeck(store, args.documentId);
      const slide = args.slideId
        ? deck.slides[findSlide(deck, args.slideId)]
        : deck.slides[0];
      return {
        documentId: file.id,
        revision: file.revision,
        slideId: slide.id,
        image: await exportSlide(deck, slide, args.format as ImageFormat),
      };
    }
  }

  const { file, document } = await open(store, args.documentId);
  if (command === "apply_operations") {
    assertRevision(file, args.expectedRevision);
  }
  const target = resolveTarget(document, args);
  const { snapshot } = target;
  const descriptor = {
    ...describe(file),
    ...(target.slide ? { slideId: target.slide.id } : {}),
    ...(target.subsceneId ? { subsceneId: target.subsceneId } : {}),
  };
  switch (command) {
    case "read_canvas":
      return {
        ...descriptor,
        elements: snapshot.elements.filter((element) => !element.isDeleted),
        appState: {
          viewBackgroundColor: snapshot.appState.viewBackgroundColor,
          gridModeEnabled: snapshot.appState.gridModeEnabled,
          gridSize: snapshot.appState.gridSize,
          objectsSnapModeEnabled: snapshot.appState.objectsSnapModeEnabled,
        },
        files: Object.values(snapshot.files).map(({ id, mimeType }) => ({
          id,
          mimeType,
        })),
        subscenes: Object.entries(
          collectSubcanvasScenes(
            snapshot.elements,
            snapshot.appState.subscenes,
          ),
        ).map(([id, scene]) => ({
          id,
          title: scene.title,
          elementCount: scene.elements.filter((element) => !element.isDeleted)
            .length,
        })),
      };
    case "apply_operations": {
      const prepared = prepareCanvasOperations(
        snapshot.elements,
        args.operations,
        snapshot.appState,
        { files: snapshot.files, subscenes: snapshot.appState.subscenes },
      );
      applyToTarget(document, target, prepared);
      const saved = await save(store, file, document);
      return {
        ...descriptor,
        revision: saved.revision,
        idMap: prepared.idMap,
      };
    }
    case "export_canvas":
      return {
        ...descriptor,
        image: await exportSnapshot(snapshot, args.format as ImageFormat),
      };
  }
};
