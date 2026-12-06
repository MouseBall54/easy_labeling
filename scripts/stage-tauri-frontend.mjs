// Copies the files the desktop app serves into src-tauri/frontend, which ships as a bundle resource
// that WebView2 serves straight from disk (see serve_frontend in src-tauri/src/main.rs).
// The sample dataset is left out: it ships as a bundle resource on disk
// (see src-tauri/tauri.conf.json).
// Release builds minify the app's own JS (dist/, workers/) so the installer does not ship readable
// source; debug builds (tauri:dev, TAURI_ENV_DEBUG) stay readable unless EL_MINIFY=1.
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { minify } from "rolldown/utils";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(root, "src-tauri", "frontend");
const entries = [
  "index.html", "privacy.html", "privacy_ko.html",
  "assets", "css", "dist", "vendor", "workers", "resources"
];

await rm(target, { recursive: true, force: true });
for (const entry of entries) {
  const destination = join(target, entry);
  await mkdir(dirname(destination), { recursive: true });
  await cp(join(root, entry), destination, {
    recursive: true,
    filter: (source) => !/assets\/sample(\/|$)/.test(source.replaceAll("\\", "/"))
  });
}

if (process.env.EL_MINIFY === "1" || process.env.TAURI_ENV_DEBUG !== "true") {
  let count = 0;
  for (const folder of ["dist", "workers"]) {
    for (const name of await readdir(join(target, folder), { recursive: true })) {
      if (!name.endsWith(".js")) continue;
      await writeFile(join(target, folder, name), await minifyFile(name, await readFile(join(target, folder, name), "utf8")));
      count += 1;
    }
  }
  console.log(`Minified ${count} JS files`);
}
console.log(`Staged desktop frontend in ${target}`);

async function minifyFile(name, source) {
  // main.rs#classic_script turns this file into an initialization script by dropping its
  // `export {};` line, so it is minified as a classic script and gets that line back.
  const bridge = name.replaceAll("\\", "/").endsWith("platform/tauri-desktop.js");
  const text = bridge ? source.replace(/^export \{\};\s*$/m, "") : source;
  // Files without import/export are classic scripts (importScripts workers): their top-level
  // names stay unmangled because other scripts may read them as globals.
  const module = !bridge && /^\s*(import|export)\b/m.test(text);
  const result = await minify(name, text, {
    module,
    compress: { keepNames: { function: true, class: true } },
    mangle: { keepNames: true }
  });
  if (result.errors.length) throw new Error(`Minifying ${name} failed: ${result.errors.map((error) => error.message).join("; ")}`);
  return bridge ? `${result.code}\nexport {};\n` : result.code;
}
