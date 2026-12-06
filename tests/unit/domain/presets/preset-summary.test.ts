import { describe, expect, it } from "vitest";

import { summarizePresetFile } from "../../../../src/domain/presets/preset-summary.js";
import { serializeRefinePresets } from "../../../../src/domain/refine/settings.js";
import { serializePreprocessingPresets } from "../../../../src/features/segmentation/preprocessing-presets.js";

describe("summarizePresetFile", () => {
  it("lists every preset of a multi-preset file", () => {
    const refine = serializeRefinePresets([
      { name: "fine", params: {} },
      { name: "coarse", params: {} }
    ] as unknown as Parameters<typeof serializeRefinePresets>[0]);
    expect(summarizePresetFile("refine", refine)).toEqual({ items: ["fine", "coarse"] });
    expect(summarizePresetFile("preprocessing", serializePreprocessingPresets([{ name: "SEM", config: {} }] as unknown as Parameters<typeof serializePreprocessingPresets>[0]))).toEqual({ items: ["SEM"] });
    // Template matching preset documents carry their templates and layouts too; only presets count.
    expect(summarizePresetFile("preset", JSON.stringify({ presets: [{ name: "Finder" }, {}], templates: [{ name: "t" }] })))
      .toEqual({ items: ["Finder", "Preset 2"] });
  });

  it("names a single-preset file and reports files it cannot read", () => {
    expect(summarizePresetFile("layout", JSON.stringify({ id: "grid", name: " Grid " }))).toEqual({ items: ["Grid"] });
    expect(summarizePresetFile("layout", "{ not json")).toEqual({ items: [], error: "Not a valid JSON file." });
    expect(summarizePresetFile("layout", "3")).toEqual({ items: [], error: "Not a preset file." });
    expect(summarizePresetFile("layout", "{}")).toEqual({ items: [], error: "No preset found in this file." });
  });

  it("lists a class file's classes", () => {
    expect(summarizePresetFile("class-info", "0: Background\n1: Metal\n")).toEqual({ items: ["0: Background", "1: Metal"] });
  });
});
