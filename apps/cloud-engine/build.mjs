// Bundles the engine into dist/ or the given directory: engine.mjs, the fonts it draws with, and
// @napi-rs/canvas, whose native part cannot be bundled.
//
// Usage: node build.mjs [--platform linux-x64-gnu] [--out <directory>]
// Without --platform the native part of this machine is used.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { build } from "esbuild";

const directory = path.dirname(fileURLToPath(import.meta.url));
const repository = path.resolve(directory, "../..");
const { platform, out } = parseArgs({
  options: { platform: { type: "string" }, out: { type: "string" } },
}).values;
const output = path.resolve(out ?? path.join(directory, "dist"));
const require = createRequire(import.meta.url);

const PACKAGE = /^@excalidraw\/([^/]+)(?:\/(.*))?$/;
const resolveFile = (candidate) =>
  [
    candidate,
    ...[".ts", ".tsx", "/index.ts", "/index.tsx"].map(
      (suffix) => candidate + suffix,
    ),
  ].find((file) => fs.existsSync(file) && fs.statSync(file).isFile());

fs.rmSync(output, { recursive: true, force: true });
await build({
  entryPoints: { engine: path.join(directory, "src/main.ts") },
  outdir: output,
  outExtension: { ".js": ".mjs" },
  assetNames: "fonts/[name]",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  jsx: "automatic",
  external: ["@napi-rs/canvas", "canvas"],
  loader: { ".woff2": "file", ".svg": "empty", ".png": "empty" },
  define: {
    "import.meta.env": JSON.stringify({
      MODE: "production",
      PROD: true,
      DEV: false,
      // As in the desktop app: embed the font files that a drawing uses whole.
      VITE_DISABLE_FONT_SUBSETTING: "true",
    }),
  },
  banner: {
    js: 'import { createRequire as createEngineRequire } from "node:module"; const require = createEngineRequire(import.meta.url); const __dirname = import.meta.dirname;',
  },
  logLevel: "error",
  plugins: [
    {
      name: "workspace-packages",
      setup({ onResolve, onLoad }) {
        onResolve({ filter: PACKAGE }, ({ path: id }) => {
          const [, name, file] = PACKAGE.exec(id);
          const root = path.join(repository, "packages", name);
          const source = resolveFile(path.join(root, "src", file ?? "index"));
          const resolved =
            source ?? resolveFile(path.join(root, file ?? "index"));
          return resolved && { path: resolved };
        });
        onLoad({ filter: /\.s?css$/ }, () => ({ contents: "", loader: "js" }));
      },
    },
  ],
});

const canvasRoot = path.dirname(
  require.resolve("@napi-rs/canvas/package.json"),
);
const { version } = JSON.parse(
  fs.readFileSync(path.join(canvasRoot, "package.json"), "utf8"),
);
const modules = path.join(output, "node_modules/@napi-rs");
fs.mkdirSync(modules, { recursive: true });
const copyPackage = (source, name) =>
  fs.cpSync(source, path.join(modules, name), {
    recursive: true,
    dereference: true,
    filter: (file) =>
      !file.includes(`${path.sep}node_modules${path.sep}@`) ||
      file.startsWith(source),
  });
copyPackage(canvasRoot, "canvas");
if (platform) {
  // npm checks the archive against the integrity value of the registry.
  const name = `canvas-${platform}`;
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "guzi-engine-"));
  try {
    execFileSync(
      "npm",
      [
        "pack",
        `@napi-rs/${name}@${version}`,
        "--silent",
        "--pack-destination",
        temporary,
      ],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
    const [archive] = fs.readdirSync(temporary);
    execFileSync("tar", [
      "-xzf",
      path.join(temporary, archive),
      "-C",
      temporary,
    ]);
    copyPackage(path.join(temporary, "package"), name);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
} else {
  for (const name of fs.readdirSync(path.dirname(canvasRoot))) {
    if (name.startsWith("canvas-")) {
      copyPackage(path.join(path.dirname(canvasRoot), name), name);
    }
  }
}

const { version: engineVersion } = JSON.parse(
  fs.readFileSync(path.join(directory, "package.json"), "utf8"),
);
const commit = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: repository,
  encoding: "utf8",
}).trim();
fs.writeFileSync(
  path.join(output, "engine.json"),
  `${JSON.stringify(
    { version: engineVersion, commit, platform: platform ?? "native" },
    null,
    2,
  )}\n`,
);
