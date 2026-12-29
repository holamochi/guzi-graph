import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";

import { createMemoryStore, startEngine } from "./harness.mjs";

const { loadImage, createCanvas } = createRequire(import.meta.url)(
  "@napi-rs/canvas",
);
const store = createMemoryStore();
let engine;
before(async () => {
  engine = await startEngine(store);
});
after(() => engine.close());

let request = 0;
const newCanvas = async (title, operations) => {
  const { documentId } = await engine.run("create_canvas", { title });
  const written = await engine.run("apply_operations", {
    documentId,
    expectedRevision: 1,
    requestId: `request-${request++}`,
    operations,
  });
  return { documentId, ...written };
};
const text = (value, extra = {}) => ({
  type: "create",
  element: { type: "text", x: 0, y: 0, text: value, ...extra },
});
/** Counts the dark pixels in a part of a PNG. */
const ink = async (png, x, y, width, height) => {
  const image = await loadImage(Buffer.from(png, "base64"));
  const context = createCanvas(image.width, image.height).getContext("2d");
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(x, y, width, height);
  let count = 0;
  for (let index = 0; index < data.length; index += 4) {
    count += data[index] < 100 && data[index + 3] > 100 ? 1 : 0;
  }
  return count;
};

test("measures text as Chrome does", async () => {
  // Widths measured by Chrome at "20px Excalifont, Xiaolai".
  const widths = new Map([
    ["Cloud 云端画布", 140.14],
    ["MCP", 41.86],
    ["把想法、论文笔记和流程图画成自己的知识库", 400],
    ["The quick brown fox jumps over the lazy dog", 439.92],
  ]);
  const { documentId } = await newCanvas(
    "宽度",
    Array.from(widths.keys(), (value) => text(value, { fontSize: 20 })),
  );
  const { elements } = await engine.run("read_canvas", { documentId });
  for (const element of elements) {
    const expected = widths.get(element.text);
    assert.ok(
      Math.abs(element.width - expected) < 0.05,
      `${element.text}: ${element.width} instead of ${expected}`,
    );
  }
});

test("draws Chinese text in exported images", async () => {
  const { documentId } = await newCanvas("导出", [
    text("云端", { fontSize: 40 }),
  ]);
  const png = await engine.run("export_canvas", { documentId, format: "png" });
  assert.equal(png.content[0].mimeType, "image/png");
  assert.ok((await ink(png.content[0].data, 10, 10, 40, 50)) > 100);
  assert.ok((await ink(png.content[0].data, 50, 10, 40, 50)) > 100);

  const svg = await engine.run("export_canvas", { documentId, format: "svg" });
  const { text: markup } = svg.content[0].resource;
  assert.match(markup, /云端/);
  assert.match(markup, /font-family: Xiaolai; src: url\(data:font\/woff2/);
});

test("edits a nested canvas and keeps it when the parent changes", async () => {
  const { documentId } = await newCanvas("子画布", [
    {
      type: "create",
      element: { type: "subcanvas", x: 0, y: 0, title: "细节" },
    },
  ]);
  const parent = await engine.run("read_canvas", { documentId });
  const subsceneId = parent.subscenes[0].id;
  await engine.run("apply_operations", {
    documentId,
    subsceneId,
    expectedRevision: 2,
    requestId: "child",
    operations: [text("里面")],
  });
  await engine.run("apply_operations", {
    documentId,
    expectedRevision: 3,
    requestId: "parent",
    operations: [text("外面")],
  });
  const child = await engine.run("read_canvas", { documentId, subsceneId });
  assert.deepEqual(
    child.elements.map(({ text }) => text),
    ["里面"],
  );
});
