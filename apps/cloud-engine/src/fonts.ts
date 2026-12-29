import path from "node:path";

import { createCanvas, GlobalFonts, Image, Path2D } from "@napi-rs/canvas";

import { setCustomTextMetricsProvider } from "@excalidraw/element/textMeasurements";
import { CascadiaFontFaces } from "@excalidraw/excalidraw/fonts/Cascadia";
import { ComicShannsFontFaces } from "@excalidraw/excalidraw/fonts/ComicShanns";
import { ExcalifontFontFaces } from "@excalidraw/excalidraw/fonts/Excalifont";
import { LiberationFontFaces } from "@excalidraw/excalidraw/fonts/Liberation";
import { LilitaFontFaces } from "@excalidraw/excalidraw/fonts/Lilita";
import { NunitoFontFaces } from "@excalidraw/excalidraw/fonts/Nunito";
import { VirgilFontFaces } from "@excalidraw/excalidraw/fonts/Virgil";
import { XiaolaiFontFaces } from "@excalidraw/excalidraw/fonts/Xiaolai";

import type { RenderEnvironment } from "@excalidraw/element/renderEnvironment";
import type { ExcalidrawFontFaceDescriptor } from "@excalidraw/excalidraw/fonts/Fonts";

import { ENGINE_DIRECTORY } from "./globals";

// Each bundled family is split into many files by `unicode-range`: Xiaolai
// alone has 209. A browser picks the file for every character. Skia keeps one
// file per family name and takes the rest from system fonts, which changes the
// width of Chinese text by about 10% and draws the wrong glyphs. So every file
// is registered under a name of its own, and text is measured and drawn in
// runs that share a file, as a browser does.

interface Face {
  name: string;
  file: string;
  /** The characters of this file; absent where the file is the whole font. */
  ranges?: [first: number, last: number][];
  registered: boolean;
}

const parseRanges = (value: string): Face["ranges"] =>
  value.split(",").map((range) => {
    const [first, last = first] = range.trim().replace(/^U\+/i, "").split("-");
    return [parseInt(first, 16), parseInt(last, 16)];
  });

const faces = (
  family: string,
  descriptors: ExcalidrawFontFaceDescriptor[],
): Face[] =>
  descriptors.map(({ uri, descriptors }, index) => ({
    name: `guzi-${family}-${index}`,
    file: path.join(ENGINE_DIRECTORY, uri),
    ranges: descriptors?.unicodeRange
      ? parseRanges(descriptors.unicodeRange)
      : undefined,
    registered: false,
  }));

const liberation = faces("liberation", LiberationFontFaces);
const FAMILIES = new Map<string, Face[]>([
  ["Excalifont", faces("excalifont", ExcalifontFontFaces)],
  ["Virgil", faces("virgil", VirgilFontFaces)],
  ["Nunito", faces("nunito", NunitoFontFaces)],
  ["Lilita One", faces("lilita", LilitaFontFaces)],
  ["Comic Shanns", faces("comic-shanns", ComicShannsFontFaces)],
  ["Cascadia", faces("cascadia", CascadiaFontFaces)],
  ["Xiaolai", faces("xiaolai", XiaolaiFontFaces)],
  // Helvetica is a system font on the desktop; Liberation Sans has its widths.
  ["Helvetica", liberation],
  ["Liberation Sans", liberation],
  ["sans-serif", liberation],
]);

/** For characters that no bundled font has, such as emoji. */
const SYSTEM_FALLBACK =
  '"Noto Sans CJK SC", "Noto Color Emoji", "PingFang SC", "Hiragino Sans GB", "Apple Color Emoji", sans-serif';

interface ParsedFont {
  /** What precedes the families: style, weight and size. */
  prefix: string;
  faces: Face[];
  /** The face of each code point seen so far; null for the system fallback. */
  resolved: Map<number, Face | null>;
}

const parsedFonts = new Map<string, ParsedFont>();
const resolvedByFamilies = new Map<string, ParsedFont["resolved"]>();

const parseFont = (font: string): ParsedFont => {
  let parsed = parsedFonts.get(font);
  if (!parsed) {
    const match = /^(.*?[\d.]+px(?:\/\S+)?)\s+(.+)$/.exec(font);
    const families = match?.[2] ?? "sans-serif";
    let resolved = resolvedByFamilies.get(families);
    if (!resolved) {
      resolved = new Map();
      resolvedByFamilies.set(families, resolved);
    }
    parsed = {
      prefix: match?.[1] ?? "10px",
      faces: families
        .split(",")
        .flatMap(
          (family) =>
            FAMILIES.get(family.trim().replace(/^(["'])(.*)\1$/, "$2")) ?? [],
        )
        .concat(liberation),
      resolved,
    };
    // Font sizes are free numbers, so the cache has to stay bounded.
    if (parsedFonts.size > 2000) {
      parsedFonts.clear();
    }
    parsedFonts.set(font, parsed);
  }
  return parsed;
};

const register = (face: Face) => {
  if (!face.registered) {
    if (!GlobalFonts.registerFromPath(face.file, face.name)) {
      throw new Error(`Unable to load the font ${path.basename(face.file)}.`);
    }
    face.registered = true;
  }
  return face.name;
};

const probe = createCanvas(24, 24).getContext("2d");
const drawGlyph = (name: string, text: string) => {
  probe.clearRect(0, 0, 24, 24);
  probe.font = `16px "${name}"`;
  probe.fillText(text, 2, 18);
  return Buffer.from(probe.getImageData(0, 0, 24, 24).data);
};
/** Compares a glyph with the box a font draws for a character it lacks. */
const hasGlyph = (name: string, cluster: string) =>
  /^\s/u.test(cluster) ||
  !drawGlyph(name, cluster).equals(drawGlyph(name, "\u{10FFFE}"));

const isEmoji = /^(?:\p{Emoji_Presentation}|.\uFE0F)/su;

const faceFor = (font: ParsedFont, cluster: string): Face | null => {
  if (isEmoji.test(cluster)) {
    return null;
  }
  const codePoint = cluster.codePointAt(0)!;
  let face = font.resolved.get(codePoint);
  if (face === undefined) {
    face =
      font.faces.find((candidate) =>
        candidate.ranges
          ? candidate.ranges.some(
              ([first, last]) => codePoint >= first && codePoint <= last,
            )
          : hasGlyph(register(candidate), cluster),
      ) ?? null;
    font.resolved.set(codePoint, face);
  }
  return face;
};

const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
const isPlain = /^[\x20-\x7e]*$/;

interface Run {
  text: string;
  font: string;
}

const splitRuns = (text: string, font: string): Run[] => {
  const parsed = parseFont(font);
  const runs: { text: string; face: Face | null }[] = [];
  const clusters = isPlain.test(text)
    ? text
    : Array.from(segmenter.segment(text), ({ segment }) => segment);
  for (const cluster of clusters) {
    const face = faceFor(parsed, cluster);
    const previous = runs.at(-1);
    if (previous && previous.face === face) {
      previous.text += cluster;
    } else {
      runs.push({ text: cluster, face });
    }
  }
  return runs.map(({ text, face }) => ({
    text,
    font: `${parsed.prefix} ${face ? `"${register(face)}"` : SYSTEM_FALLBACK}`,
  }));
};

type Context = ReturnType<ReturnType<typeof createCanvas>["getContext"]>;

const METRICS = [
  "actualBoundingBoxAscent",
  "actualBoundingBoxDescent",
  "fontBoundingBoxAscent",
  "fontBoundingBoxDescent",
] as const;

/** Replaces the text methods of a context by ones that draw in runs. */
const withBundledFonts = (context: Context) => {
  const native = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(context),
    "font",
  )!;
  const setNativeFont = (font: string) => native.set!.call(context, font);
  const measureText = context.measureText.bind(context);
  const save = context.save.bind(context);
  const restore = context.restore.bind(context);
  const saved: string[] = [];
  let font = "10px sans-serif";

  const measure = (text: string) => {
    const metrics = {
      width: 0,
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: 0,
      actualBoundingBoxAscent: 0,
      actualBoundingBoxDescent: 0,
      fontBoundingBoxAscent: 0,
      fontBoundingBoxDescent: 0,
    };
    for (const run of splitRuns(text, font)) {
      setNativeFont(run.font);
      const part = measureText(run.text) as unknown as TextMetrics;
      metrics.width += part.width;
      for (const key of METRICS) {
        metrics[key] = Math.max(metrics[key], part[key] ?? 0);
      }
    }
    metrics.actualBoundingBoxRight = metrics.width;
    return metrics;
  };
  const paintText = {
    fillText: context.fillText,
    strokeText: context.strokeText,
  };
  const draw =
    (method: keyof typeof paintText) =>
    (text: string, x: number, y: number) => {
      const align = context.textAlign;
      const rtl = context.direction === "rtl";
      let left = x;
      if (align === "center") {
        left -= measure(text).width / 2;
      } else if (align === "right" || align === (rtl ? "start" : "end")) {
        left -= measure(text).width;
      }
      context.textAlign = "left";
      const runs = splitRuns(text, font);
      for (const run of rtl ? runs.reverse() : runs) {
        setNativeFont(run.font);
        paintText[method].call(context, run.text, left, y);
        left += measureText(run.text).width;
      }
      context.textAlign = align;
    };
  Object.defineProperties(context, {
    font: {
      configurable: true,
      get: () => font,
      set: (value: string) => {
        font = value;
      },
    },
    save: {
      value: () => {
        saved.push(font);
        save();
      },
    },
    restore: {
      value: () => {
        font = saved.pop() ?? font;
        restore();
      },
    },
    measureText: { value: measure },
    fillText: { value: draw("fillText") },
    strokeText: { value: draw("strokeText") },
  });
  return context;
};

export const createEngineCanvas = (width = 1, height = 1) => {
  const canvas = createCanvas(width, height);
  const getContext = canvas.getContext.bind(canvas) as (
    ...args: unknown[]
  ) => Context;
  let context: Context | undefined;
  Object.defineProperties(canvas, {
    getContext: {
      value: (...args: unknown[]) =>
        (context ??= withBundledFonts(getContext(...args))),
    },
    // The renderer sets the writing direction on the element.
    setAttribute: {
      value: (name: string, value: string) => {
        if (name === "dir" && context) {
          context.direction = value as CanvasDirection;
        }
      },
    },
    isConnected: { value: true },
  });
  return canvas;
};

const measuring = createEngineCanvas().getContext("2d");
const textMetrics: RenderEnvironment["textMetrics"] = {
  getLineWidth(text, font) {
    measuring.font = font;
    return measuring.measureText(text).width;
  },
};
setCustomTextMetricsProvider(textMetrics);

export const renderEnvironment = {
  createCanvas: () => createEngineCanvas() as unknown as HTMLCanvasElement,
  createImage: () => new Image() as unknown as HTMLImageElement,
  createPath: (svgPath: string) =>
    new Path2D(svgPath) as unknown as globalThis.Path2D,
  textMetrics,
  // Files are registered when a character first needs them.
  loadFonts: async () => {},
};
