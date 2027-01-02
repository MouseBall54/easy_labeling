import { describe, expect, it } from "vitest";
import { createAgentAutoTools, similarSettings, type AgentAutoToolDeps } from "../../../src/bootstrap/agent-tools-auto.js";
import type { AutomationAgentApi } from "../../../src/bootstrap/automation-controller.js";
import type { InferenceAgentApi } from "../../../src/bootstrap/inference-controller.js";
import { AgentToolError } from "../../../src/features/agent/agent-api.js";

const context = { signal: new AbortController().signal, progress: () => undefined };
const codeOf = (work: Promise<unknown>) => work.then(() => "ok", (error: unknown) => (error instanceof AgentToolError ? error.code : String(error)));

/** A box as the canvas holds it (only what getRectBounds and the tools read). */
const rect = (id: string, classId: string, left: number, top: number, width: number, height: number) => ({
  type: "rect", annotationId: id, labelClass: classId, setCoords: () => undefined, getBoundingRect: () => ({ left, top, width, height })
});

function tools(options: { automation?: Partial<AutomationAgentApi>; inference?: Partial<InferenceAgentApi>; allow?: boolean; edits?: string[]; boxes?: unknown[]; findRest?: AgentAutoToolDeps["findRest"] }) {
  const state = { session: { workflow: "detection", imageFolderHandle: {}, currentImage: { width: 200, height: 100 }, currentImageFile: { name: "a.png" }, imageFiles: [{ name: "a.png" }, { name: "b.png" }] } };
  const canvasController = { raw: { getObjects: () => options.boxes ?? [rect("t", "2", 10, 20, 30, 40)], applyDetectionBoxes: (boxes: Array<{ x: number }>) => options.edits?.push(`boxes ${boxes.map((box) => box.x)}`) } };
  return createAgentAutoTools({
    state: state as never,
    canvasController: canvasController as never,
    automation: () => options.automation as AutomationAgentApi,
    inference: () => options.inference as InferenceAgentApi,
    file: () => ({ getFile: async () => new File([], "m.onnx") }),
    findRest: options.findRest,
    confirm: async () => options.allow ?? true,
    afterEdit: () => options.edits?.push("edit")
  });
}

describe("agent automation and inference tools", () => {
  it("previews by default, applies on request, and maps panel errors", async () => {
    const calls: unknown[] = [];
    const edits: string[] = [];
    const set = tools({
      edits,
      automation: {
        runPreset: async (name, options) => {
          calls.push([name, options.apply]);
          if (name === "missing") throw new Error("No automation preset named \"missing\".");
          return { preset: name, applied: options.apply };
        }
      }
    });
    await set.run_template_matching.run({ preset: "grid" }, context);
    await set.run_template_matching.run({ preset: "grid", apply: true }, context);
    expect(calls).toEqual([["grid", false], ["grid", true]]);
    expect(edits).toEqual(["edit"]);
    expect(await codeOf(set.run_template_matching.run({ preset: "missing" }, context))).toBe("not_found");
    expect(await codeOf(set.run_template_matching.run({}, context))).toBe("invalid_args");
  });

  it("asks the person before inference on every image and checks thresholds", async () => {
    const runs: unknown[] = [];
    const inference: Partial<InferenceAgentApi> = {
      status: () => ({ model: "m.onnx", ready: true, busy: false, backend: "wasm", settings: { confidence: 0.25, iou: 0.45, maxDetections: 300, outputFormat: "auto", inputSize: 640 } }),
      run: async (options) => { runs.push(options); return { imageCount: options.allImages ? 2 : 1, detectionCount: 3, folderName: "inference-m", saves: [], skipped: [] }; }
    };
    expect(await codeOf(tools({ inference, allow: false }).run_inference.run({ allImages: true }, context))).toBe("declined");
    expect(runs).toEqual([]);
    expect(await tools({ inference }).run_inference.run({ allImages: true, confidence: 0.5 }, context)).toMatchObject({ imageCount: 2 });
    expect(await codeOf(tools({ inference }).run_inference.run({ confidence: 2 }, context))).toBe("invalid_args");
    const noModel = { ...inference, status: () => ({ ...inference.status!(), model: null }) };
    expect(await codeOf(tools({ inference: noModel }).run_inference.run({}, context))).toBe("failed");
    expect(await codeOf(tools({ inference: { loadModel: async () => { throw new Error("The Inference panel is busy."); } } }).load_model.run({ entry: { path: "C:/m.onnx", name: "m.onnx", directory: false } }, context))).toBe("busy");
  });

  it("finds similar objects from a box or a region, and pages the candidates", async () => {
    const searches: unknown[] = [];
    const candidates = Array.from({ length: 120 }, (_, index) => ({ score: 0.9, x0: index, y0: 0, x1: index + 30, y1: 40 }));
    const set = tools({ automation: { findSimilar: async (search) => { searches.push(search); return { applied: false, candidates, overlappingExisting: 1, hitLimit: true }; } } });
    const result = await set.find_similar.run({ annotationId: "t" }, context) as { found: number; candidates: unknown[]; truncated: boolean; hitLimit: boolean };
    expect(searches[0]).toEqual({ roi: { x: 10, y: 20, width: 30, height: 40 }, classId: "2", minimumScore: 0.8, maximumDetections: 2000, skipOverlapping: true, apply: false });
    expect([result.found, result.candidates.length, result.truncated, result.hitLimit]).toEqual([120, 100, true, true]);
    await set.find_similar.run({ region: { x0: 0, y0: 0, x1: 20, y1: 20 }, classId: 5, minScore: 0.6 }, context);
    expect(searches[1]).toMatchObject({ roi: { x: 0, y: 0, width: 20, height: 20 }, classId: "5", minimumScore: 0.6 });
    expect(await codeOf(set.find_similar.run({ region: { x0: 0, y0: 0, x1: 20, y1: 20 } }, context))).toBe("invalid_args");
    expect(await codeOf(set.find_similar.run({ annotationId: "nope" }, context))).toBe("not_found");
    expect(await codeOf(set.find_similar.run({ region: { x0: 0, y0: 0, x1: 2, y1: 20 }, classId: 1 }, context))).toBe("invalid_args");
    expect(await codeOf(set.find_similar.run({ annotationId: "t", region: { x0: 0, y0: 0, x1: 20, y1: 20 } }, context))).toBe("invalid_args");
  });

  it("labels the rest of the image from the boxes already drawn", async () => {
    const edits: string[] = [];
    const sent: unknown[] = [];
    const box = (classId: string, x0: number, more = {}) => ({ classId, score: 0.9, cut: false, x0, y0: 20, x1: x0 + 30, y1: 60, ...more });
    const image = { width: 200, height: 100, boxes: [box("2", 11), box("2", 60), box("3", 100, { unclear: true })], unboxed: [box("2", 150)], clear: true, absent: [], few: false, leftOut: 0 };
    const set = tools({ edits, findRest: async (input) => { sent.push(input); return { atBorder: "notShown", shapes: [], examples: [image], images: [image] }; } });
    const seen = await set.label_rest.run({ dryRun: true }, context);
    expect(sent).toMatchObject([{ examples: [{ file: { name: "a.png" }, boxes: [{ classId: "2", x0: 10, y0: 20, x1: 40, y1: 60 }] }], images: [{ name: "a.png" }] }]);
    // The box that was drawn is not added again.
    expect(seen).toMatchObject({ applied: false, examples: 1, added: 2, byClass: { 2: 2, 3: 1 }, unclear: [{ x0: 100 }], unboxed: [{ x0: 150 }], next: expect.stringContaining("without dryRun") });
    expect(edits).toEqual([]);
    expect(await set.label_rest.run({}, context)).toMatchObject({ applied: true, added: 2, next: expect.stringContaining("unclear and unboxed first") });
    expect(edits).toEqual(["boxes 60,100", "edit"]);
    expect(await codeOf(tools({ boxes: [] }).label_rest.run({}, context))).toBe("invalid_args");
    expect(await codeOf(tools({ findRest: async () => null }).label_rest.run({}, context))).toBe("failed");
  });

  it("applies a layout at a point or where it was saved, and saves layouts", async () => {
    const calls: unknown[] = [];
    const edits: string[] = [];
    const set = tools({
      edits,
      automation: {
        applyLayout: (name, options) => {
          calls.push([name, options]);
          if (name === "missing") throw new Error('No layout named "missing".');
          return { layout: name, anchor: options.anchor ?? { x: 1, y: 2 }, annotationIds: ["n1"], discardedOutOfBounds: 0 };
        },
        saveLayout: async (name, options) => {
          calls.push([name, options]);
          if (name === "dup") throw new Error('A layout named "dup" already exists');
          return { layout: name, boxCount: 1, sourceAnchor: { x: 0, y: 0 }, overwritten: false, fileName: `Agent/${name}.json` };
        }
      }
    });
    await set.apply_layout.run({ layout: "grid" }, context);
    await set.apply_layout.run({ layout: "grid", x: 5, y: 6, replaceExisting: true }, context);
    expect(calls).toEqual([["grid", { anchor: undefined, replaceExisting: false }], ["grid", { anchor: { x: 5, y: 6 }, replaceExisting: true }]]);
    expect(edits).toEqual(["edit", "edit"]);
    expect(await codeOf(set.apply_layout.run({ layout: "grid", x: 5 }, context))).toBe("invalid_args");
    expect(await codeOf(set.apply_layout.run({ layout: "missing" }, context))).toBe("not_found");
    await set.save_layout.run({ name: "row", annotationIds: ["t"] }, context);
    expect(calls.at(-1)).toEqual(["row", { boxes: ["t"], overwrite: false }]);
    expect(await codeOf(set.save_layout.run({ name: "dup", scope: "all" }, context))).toBe("invalid_args");
  });
});

describe("find_similar settings", () => {
  const size = { width: 200, height: 100 };
  it("keeps the defaults when nothing is given and reads each setting", () => {
    expect(similarSettings({}, size)).toEqual({});
    expect(similarSettings({ blur: 0, mode: "fast", nmsIou: 0.5, paddingX: 2, paddingY: null, searchRegion: { x0: 10, y0: 0, x1: 50.4, y1: 40 } }, size))
      .toEqual({ blurKernelSize: 0, mode: "fast", nmsIou: 0.5, paddingX: 2, searchRoi: { x: 10, y: 0, width: 40, height: 40 } });
  });
  it("refuses even blur kernels, unknown modes and regions outside the image", () => {
    for (const args of [{ blur: 4 }, { blur: 101 }, { mode: "quick" }, { nmsIou: 2 }, { paddingX: -1 }, { searchRegion: { x0: 0, y0: 0, x1: 300, y1: 10 } }]) {
      expect(() => similarSettings(args, size)).toThrow(AgentToolError);
    }
  });
});
