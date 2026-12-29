// Build script: bundles content/background/options/popup/playlists entries and
// copies all static assets into a self-contained dist/ directory. The extension
// is loaded from dist/, never directly from this repository root.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(root, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(resolve(dist, "icons"), { recursive: true });

const common = {
  bundle: true,
  platform: "browser",
  target: "chrome120",
  logLevel: "info",
  sourcemap: false,
  minify: false,
};

await build({
  ...common,
  entryPoints: [resolve(root, "src/content/main.js")],
  outfile: resolve(dist, "content.js"),
  format: "iife",
});

await build({
  ...common,
  entryPoints: [resolve(root, "src/background/index.js")],
  outfile: resolve(dist, "bili-background.js"),
  format: "esm",
});

await build({
  ...common,
  entryPoints: [resolve(root, "src/options/options.js")],
  outfile: resolve(dist, "options.js"),
  format: "esm",
});

await build({
  ...common,
  entryPoints: [resolve(root, "src/popup/popup.js")],
  outfile: resolve(dist, "popup.js"),
  format: "esm",
});

await build({
  ...common,
  entryPoints: [resolve(root, "src/playlists/playlists.js")],
  outfile: resolve(dist, "playlists.js"),
  format: "esm",
});

execFileSync(process.execPath, [resolve(root, "scripts/make-icons.mjs")], {
  stdio: "inherit",
});

// Make dist/ a complete, self-contained unpacked extension directory.
copyFileSync(resolve(root, "src/options/options.css"), resolve(dist, "options.css"));

const optionsHtml = readFileSync(resolve(root, "src/options/options.html"), "utf8").replace(
  'src="../../dist/options.js"',
  'src="options.js"',
);
writeFileSync(resolve(dist, "options.html"), optionsHtml);

copyFileSync(resolve(root, "src/popup/popup.css"), resolve(dist, "popup.css"));
const popupHtml = readFileSync(resolve(root, "src/popup/popup.html"), "utf8").replace(
  'src="../../dist/popup.js"',
  'src="popup.js"',
);
writeFileSync(resolve(dist, "popup.html"), popupHtml);

copyFileSync(resolve(root, "src/playlists/playlists.css"), resolve(dist, "playlists.css"));
const playlistsHtml = readFileSync(resolve(root, "src/playlists/playlists.html"), "utf8").replace(
  'src="../../dist/playlists.js"',
  'src="playlists.js"',
);
writeFileSync(resolve(dist, "playlists.html"), playlistsHtml);

for (const size of [16, 48, 128]) {
  copyFileSync(
    resolve(root, `icons/icon${size}.png`),
    resolve(dist, `icons/icon${size}.png`),
  );
}

const manifest = JSON.parse(readFileSync(resolve(root, "manifest.json"), "utf8"));
manifest.background.service_worker = manifest.background.service_worker.replace(/^dist\//, "");
for (const script of manifest.content_scripts || []) {
  script.js = (script.js || []).map((file) => file.replace(/^dist\//, ""));
}
if (manifest.options_page) manifest.options_page = "options.html";
if (manifest.action?.default_popup) manifest.action.default_popup = "popup.html";
writeFileSync(resolve(dist, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

console.log("Build complete. Load the unpacked extension from: dist/");
