// The canvas packages read a few browser globals while they load or export.
// This module supplies them for Node and has to be imported before any other.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ENGINE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));

const ASSET_ORIGIN = "https://engine-assets.invalid/";

/** Describes a font; drawing goes through `fonts.ts` instead. */
class NodeFontFace {
  readonly style: string;
  readonly weight: string;
  readonly unicodeRange: string;

  constructor(
    readonly family: string,
    readonly source: string,
    descriptors: FontFaceDescriptors = {},
  ) {
    this.style = descriptors.style ?? "normal";
    this.weight = descriptors.weight ?? "400";
    this.unicodeRange = descriptors.unicodeRange ?? "U+0-10FFFF";
  }
}

/** The part of `FileReader` that loading a document uses. */
class NodeFileReader {
  static readonly DONE = 2;
  readyState = 0;
  result: string | null = null;
  onloadend: (() => void) | null = null;

  readAsText(blob: Blob) {
    void blob.text().then((text) => {
      this.readyState = NodeFileReader.DONE;
      this.result = text;
      this.onloadend?.();
    });
  }
}

/**
 * The engine never needs the network: documents may name any URL, so the only
 * thing `fetch` can reach is the font files shipped next to this bundle.
 */
const fetchAsset = async (input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const name = path.basename(url.pathname);
  if (
    `${url.origin}/` !== ASSET_ORIGIN ||
    url.pathname !== `/fonts/${name}` ||
    !/^[\w.-]+\.woff2$/.test(name)
  ) {
    throw new Error("Network access is disabled in the canvas engine.");
  }
  return new Response(
    new Uint8Array(await readFile(path.join(ENGINE_DIRECTORY, "fonts", name))),
  );
};

Object.assign(globalThis, {
  window: globalThis,
  FileReader: NodeFileReader,
  FontFace: NodeFontFace,
  fetch: fetchAsset,
  EXCALIDRAW_ASSET_PATH: ASSET_ORIGIN,
  EXCALIDRAW_EXPORT_SOURCE: "https://graph.guzilab.com",
});
