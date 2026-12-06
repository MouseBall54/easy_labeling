// What a preset file holds, for the Preset Library: its preset names (a file can hold several: exported refine or
// preprocessing files, template matching preset documents) or, for a class file, its classes. Deleting a file
// deletes all of them, so the library shows them before it does.
import { parseClassContent } from "../class-files.js";

export interface PresetFileSummary {
  /** Preset names, or "id: name" per class for a class file. */
  items: string[];
  /** Set when the file cannot be read as this kind. */
  error?: string;
}

export function summarizePresetFile(kind: string, contents: string): PresetFileSummary {
  if (kind === "class-info") {
    return { items: [...parseClassContent(contents)].map(([id, name]) => `${id}: ${name}`) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return { items: [], error: "Not a valid JSON file." };
  }
  if (!parsed || typeof parsed !== "object") return { items: [], error: "Not a preset file." };
  const record = parsed as { name?: unknown; presets?: unknown };
  if (Array.isArray(record.presets)) {
    return { items: record.presets.map((preset: unknown, index) => presetName(preset) ?? `Preset ${index + 1}`) };
  }
  const name = presetName(record);
  return name ? { items: [name] } : { items: [], error: "No preset found in this file." };
}

function presetName(value: unknown): string | null {
  const name = value && typeof value === "object" ? (value as { name?: unknown }).name : undefined;
  return typeof name === "string" && name.trim() ? name.trim() : null;
}
