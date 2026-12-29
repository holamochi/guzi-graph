import { parseHTML } from "linkedom";

import { getNonDeletedElements } from "@excalidraw/element";
import {
  restoreAppState,
  restoreElements,
} from "@excalidraw/excalidraw/data/restore";
import {
  exportScene,
  getExportConfigFromAppState,
} from "@excalidraw/excalidraw/scene/export";

import type { AppState } from "@excalidraw/excalidraw/types";

import {
  CanvasCommandError,
  canvasExportDimensions,
} from "../../desktop/src/renderer/features/plugins/canvasCommands";
import { getSlideBounds } from "../../desktop/src/renderer/features/presentation/model";
import { renderSlideSvg } from "../../desktop/src/renderer/features/presentation/renderSlide";

import { renderEnvironment } from "./fonts";

import type { SceneSnapshot } from "../../desktop/src/renderer/shared/model/document";
import type {
  Presentation,
  PresentationSlide,
} from "../../desktop/src/renderer/features/presentation/model";

export type ImageFormat = "png" | "svg";

const MAX_EXPORT_BYTES = 16 * 1024 * 1024;

const createDocument = () =>
  parseHTML("<!doctype html><html><head></head><body></body></html>")
    .document as unknown as Document;

const image = (data: Buffer, mimeType: string) => {
  if (data.byteLength > MAX_EXPORT_BYTES) {
    throw new CanvasCommandError(
      "EXPORT_TOO_LARGE",
      "Export exceeds 16 MiB. Reduce the document size.",
    );
  }
  return { data: data.toString("base64"), mimeType };
};

const encodePng = async (canvas: HTMLCanvasElement) =>
  image(
    await (
      canvas as unknown as { encode(format: "png"): Promise<Buffer> }
    ).encode("png"),
    "image/png",
  );

const encodeSvg = (svg: SVGSVGElement) =>
  image(Buffer.from(svg.outerHTML, "utf8"), "image/svg+xml");

export const exportSnapshot = async (
  snapshot: SceneSnapshot,
  format: ImageFormat,
) => {
  const data = {
    elements: getNonDeletedElements(snapshot.elements),
    appState: snapshot.appState,
    files: snapshot.files,
  };
  const config = getExportConfigFromAppState({
    ...snapshot.appState,
    exportEmbedScene: false,
  } as AppState);
  if (format === "svg") {
    return encodeSvg(
      await exportScene({
        type: "svg",
        data,
        config: {
          ...config,
          environment: { ...renderEnvironment, document: createDocument() },
        },
      }),
    );
  }
  return encodePng(
    await exportScene({
      type: "canvas",
      data,
      config: {
        ...config,
        scale: (width: number, height: number) =>
          canvasExportDimensions(width, height).scale,
        environment: renderEnvironment,
      },
    }),
  );
};

export const exportSlide = async (
  deck: Presentation,
  slide: PresentationSlide,
  format: ImageFormat,
) => {
  if (format === "svg") {
    return encodeSvg(
      await renderSlideSvg(slide, deck.width, deck.height, createDocument()),
    );
  }
  const { scale } = canvasExportDimensions(deck.width, deck.height);
  const bounds = getSlideBounds(slide, deck.width, deck.height);
  const appState = restoreAppState(slide.scene.appState, null);
  return encodePng(
    await exportScene({
      type: "canvas",
      data: {
        elements: getNonDeletedElements(
          restoreElements(slide.scene.elements, null, {
            deleteInvisibleElements: true,
          }),
        ),
        appState,
        files: slide.scene.files ?? {},
      },
      config: {
        ...bounds,
        fit: "none",
        padding: 0,
        scale: (deck.width * scale) / bounds.width,
        canvasBackgroundColor: appState.viewBackgroundColor,
        frames: {
          ...(appState.frameRendering.enabled
            ? appState.frameRendering
            : { outline: false, clip: false }),
          name: false,
        },
        environment: renderEnvironment,
      },
    }),
  );
};
