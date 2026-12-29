import { loadFromBlob } from "@excalidraw/excalidraw/data/blob";
import { serializeAsJSON } from "@excalidraw/excalidraw/data/json";
import { restoreAppState } from "@excalidraw/excalidraw/data/restore";
import { collectSubcanvasScenes } from "@excalidraw/excalidraw/subcanvas";

import type { ExcalidrawInitialDataState } from "@excalidraw/excalidraw/types";

import { CanvasCommandError } from "../../desktop/src/renderer/features/plugins/canvasCommands";
import {
  parsePresentation,
  serializePresentation,
} from "../../desktop/src/renderer/features/presentation/model";

import type { prepareCanvasOperations } from "../../desktop/src/renderer/features/plugins/canvasCommands";
import type {
  Presentation,
  PresentationSlide,
} from "../../desktop/src/renderer/features/presentation/model";
import type { SceneSnapshot } from "../../desktop/src/renderer/shared/model/document";

/** A parsed file: a canvas, or a presentation with a canvas per slide. */
export type OpenDocument =
  | { kind: "canvas"; scene: SceneSnapshot }
  | { kind: "presentation"; deck: Presentation };

/** The canvas, slide or nested canvas that a command names. */
export interface Target {
  slide?: PresentationSlide;
  subsceneId?: string;
  root: SceneSnapshot;
  snapshot: SceneSnapshot;
}

const toSnapshot = (scene: ExcalidrawInitialDataState): SceneSnapshot => ({
  elements: scene.elements ?? [],
  appState: {
    ...restoreAppState(scene.appState, null),
    width: 0,
    height: 0,
    offsetLeft: 0,
    offsetTop: 0,
  },
  files: scene.files ?? {},
});

export const parseDocument = async (content: string): Promise<OpenDocument> => {
  try {
    const deck = await parsePresentation(
      content,
      globalThis as unknown as Window,
    );
    return deck
      ? { kind: "presentation", deck }
      : {
          kind: "canvas",
          scene: toSnapshot(
            await loadFromBlob(new Blob([content]), null, null),
          ),
        };
  } catch {
    throw new CanvasCommandError(
      "OPEN_FAILED",
      "The file is damaged or is not a canvas or presentation.",
    );
  }
};

export const serializeScene = ({ elements, appState, files }: SceneSnapshot) =>
  serializeAsJSON(elements, appState, files, "local");

export const serializeDocument = (document: OpenDocument) =>
  document.kind === "canvas"
    ? serializeScene(document.scene)
    : serializePresentation(document.deck);

export const resolveTarget = (
  document: OpenDocument,
  { slideId, subsceneId }: { slideId?: string; subsceneId?: string },
): Target => {
  let slide: PresentationSlide | undefined;
  if (document.kind === "presentation") {
    slide = slideId
      ? document.deck.slides.find(({ id }) => id === slideId)
      : document.deck.slides[0];
    if (!slide) {
      throw new CanvasCommandError("NOT_FOUND", "Slide does not exist.");
    }
  } else if (slideId) {
    throw new CanvasCommandError(
      "INVALID_ARGUMENT",
      "slideId requires a presentation document.",
    );
  }
  const root =
    document.kind === "canvas" ? document.scene : toSnapshot(slide!.scene);
  if (!subsceneId) {
    return { slide, root, snapshot: root };
  }
  const scenes = collectSubcanvasScenes(root.elements, root.appState.subscenes);
  const subscene = scenes[subsceneId];
  if (!subscene) {
    throw new CanvasCommandError(
      "NOT_FOUND",
      "Subcanvas is not reachable from the requested canvas or slide.",
    );
  }
  return {
    slide,
    subsceneId,
    root,
    snapshot: toSnapshot({
      elements: subscene.elements,
      appState: { ...subscene.appState, subscenes: scenes },
      files: root.files,
    }),
  };
};

/** Puts the outcome of canvas operations back into the document. */
export const applyToTarget = (
  document: OpenDocument,
  { slide, subsceneId, root }: Target,
  prepared: ReturnType<typeof prepareCanvasOperations>,
) => {
  let next: SceneSnapshot;
  if (subsceneId) {
    const original = root.appState.subscenes[subsceneId];
    next = {
      ...root,
      files: prepared.files,
      appState: {
        ...root.appState,
        subscenes: {
          ...prepared.subscenes,
          [subsceneId]: {
            ...original,
            elements: prepared.elements,
            appState: { ...original.appState, ...prepared.appState },
          },
        },
      },
    };
  } else {
    next = {
      elements: prepared.elements,
      files: prepared.files,
      appState: {
        ...root.appState,
        ...prepared.appState,
        subscenes: prepared.subscenes,
      },
    };
  }
  if (slide) {
    slide.scene = next;
  } else if (document.kind === "canvas") {
    document.scene = next;
  }
};
