#!/usr/bin/env node
// Purpose: read-only check of an image folder's saved YOLO label files (label/*.txt) before the
//   measurement pipeline reads them. Checks every row has 5 fields (class cx cy w h), numeric
//   normalized values, w/h > 0, the box inside the image (same 1e-9 edge tolerance as
//   src/domain/yolo/yolo.ts), and, with --classes, that every class id is allowed.
//   Prints per-class box counts and every problem row. Writes nothing.
// Usage: node skills/easylabel-label-check/scripts/check-yolo-labels.mjs <image folder> [--labels label] [--classes 0,1,2] [--json]
// Exit codes: 0 = no problems, 1 = problems found, 2 = usage error or the label folder is missing.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const EDGE = 1e-9;
const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const folder = args.find((value, index) => !value.startsWith("--") && !["--labels", "--classes"].includes(args[index - 1]));
if (!folder) {
  console.error("usage: check-yolo-labels.mjs <image folder> [--labels label] [--classes 0,1,2] [--json]");
  process.exit(2);
}
const labelDir = join(folder, option("--labels") ?? "label");
if (!existsSync(labelDir)) {
  console.error(`label folder not found: ${labelDir}`);
  process.exit(2);
}
const allowed = option("--classes")?.split(",").map((id) => id.trim()).filter(Boolean);

const counts = {};
const problems = [];
const files = readdirSync(labelDir).filter((name) => name.toLowerCase().endsWith(".txt"));
for (const file of files) {
  readFileSync(join(labelDir, file), "utf8").split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return;
    const report = (reason) => problems.push({ file, line: index + 1, reason, text: line.trim() });
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 5) return report(`expected 5 fields, got ${fields.length}`);
    const [classId, ...rest] = fields;
    const [x, y, w, h] = rest.map(Number);
    if (![x, y, w, h].every(Number.isFinite)) return report("non-numeric coordinate");
    if (w <= 0 || h <= 0) return report("width or height <= 0");
    if (x - w / 2 < -EDGE || y - h / 2 < -EDGE || x + w / 2 > 1 + EDGE || y + h / 2 > 1 + EDGE) report("box outside the image");
    if (allowed && !allowed.includes(classId)) report(`class ${classId} not in --classes`);
    counts[classId] = (counts[classId] ?? 0) + 1;
  });
}

const summary = { labelFolder: labelDir, files: files.length, boxesByClass: counts, problems: problems.length };
if (args.includes("--json")) {
  console.log(JSON.stringify({ ...summary, problemRows: problems }, null, 2));
} else {
  console.log(JSON.stringify(summary));
  for (const p of problems) console.log(`${p.file}:${p.line} ${p.reason}: ${p.text}`);
}
process.exit(problems.length ? 1 : 0);
