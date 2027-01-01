import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentAutoLabelTools, nextAfterDryRun } from "../../../src/bootstrap/agent-tools-autolabel.js";
import { AgentToolError } from "../../../src/features/agent/agent-api.js";

const context = { signal: new AbortController().signal, progress: () => undefined };
const ROW = "0 0.5 0.5 0.1 0.1";
const codeOf = async (work: Promise<unknown>) => work.then(() => "ok", (error: unknown) => (error instanceof AgentToolError ? error.code : String(error)));

function setup(labels: Record<string, string>, records: Record<string, object>, options: { allow?: boolean; conf?: number; found?: number } = {}) {
  const images: Record<string, object> = { ...records };
  const written: Array<{ image: string; text: string }> = [];
  const verdicts: unknown[] = [];
  const asked: string[] = [];
  const files = ["a.png", "b.png", "c.png"].map((name) => ({ name }));
  const fileSystem = {
    saveLabels: async () => undefined,
    decodeImageForAutomation: async () => ({ naturalWidth: 400, naturalHeight: 400 }),
    readDetectionLabels: async (name: string) => labels[name] ?? "",
    planDetectionLabelWrites: async (texts: typeof written) => ({ edits: texts, folder: { name: "label" } }),
    commitLabelFilePlan: async (plan: { edits: typeof written }) => { written.push(...plan.edits); return "label/backup"; },
    setAgentReviews: async (given: unknown[]) => { verdicts.push(...given); }
  };
  const set = createAgentAutoLabelTools({
    state: { session: { workflow: "detection", labelFolderHandle: {}, imageFiles: files, reviewState: { images } } } as never,
    fileSystem: fileSystem as never,
    automation: () => ({
      cutTemplate: async (_image: unknown, roi: object) => roi,
      matchImage: async (_image: unknown, templates: unknown[]) => templates.map(() => Array.from({ length: options.found ?? 1 }, () => ({ score: 0.95, x: 92, y: 92, width: 56, height: 56 })))
    }) as never,
    refine: () => ({ refineImage: async (_image: unknown, boxes: Array<{ classId: string }>) => boxes.map((box, index) => ({ id: String(index), classId: box.classId, box, conf: options.conf ?? 0.9 })) }) as never,
    confirm: async (message) => { asked.push(message); return options.allow ?? true; },
    afterEdit: () => undefined
  });
  const run = (args: Record<string, unknown> = {}) => set.auto_label_folder!.run(args, context) as Promise<Record<string, never>>;
  return { run, images, written, verdicts, asked };
}
const person = { status: "reviewed", reviewedAt: "t" };

describe("auto_label_folder", () => {
  it("labels from the person's examples, writes only after the dry run is applied, and records the verdicts", async () => {
    const app = setup({ "a.png": ROW }, { "a.png": person });
    const dry = await app.run();
    expect(dry).toMatchObject({ dryRun: true, images: 2, passed: 2, ask: 0, filesToWrite: 2, leftAlone: { reviewedByPerson: 1, alreadyLabelled: 0 }, shapes: [{ image: "a.png", classId: "0", width: 40, height: 40 }] });
    expect([app.written, app.verdicts, app.asked]).toEqual([[], [], []]);
    expect(await app.run({ resultId: dry.resultId })).toMatchObject({ applied: true, passed: 2, backupPath: "label/backup" });
    expect(app.written.map((edit) => edit.image)).toEqual(["b.png", "c.png"]);
    expect(app.written[0]!.text.split(" ").slice(0, 2).map(Number)).toEqual([0, 0.3]);
    expect(app.verdicts).toEqual([{ image: "b.png", passed: true }, { image: "c.png", passed: true }]);
    expect(await codeOf(app.run({ resultId: dry.resultId }))).toBe("not_found");
  });

  it("needs examples the person confirmed, not ones an agent passed", async () => {
    expect(await codeOf(setup({ "a.png": ROW }, {}).run())).toBe("failed");
    expect(await codeOf(setup({ "a.png": ROW }, { "a.png": { ...person, agent: "passed" } }).run())).toBe("failed");
    expect(await codeOf(setup({ "a.png": ROW }, {}).run({ examples: ["a.png"] }))).toBe("invalid_args");
  });

  it("hands over a doubtful image with its boxes, and keeps the labels of one where nothing was found", async () => {
    const weak = setup({ "a.png": ROW }, { "a.png": person }, { conf: 0.1 });
    await weak.run({ dryRun: false });
    expect(weak.written).toHaveLength(2);
    expect(weak.verdicts[0]).toEqual({ image: "b.png", passed: false, note: "1 boxes with a weak edge" });
    const none = setup({ "a.png": ROW }, { "a.png": person }, { found: 0 });
    expect(await none.run({ dryRun: false })).toMatchObject({ files: 0, ask: 2 });
    expect(none.written).toEqual([]);
    expect(none.verdicts[0]).toEqual({ image: "b.png", passed: false, note: "no object found" });
  });

  it("leaves boxes nobody vouched for alone unless told, and fits drafts in labels mode", async () => {
    const labels = { "a.png": ROW, "b.png": ROW };
    expect(await setup(labels, { "a.png": person }).run()).toMatchObject({ images: 1, leftAlone: { alreadyLabelled: 1, alreadyLabelledImages: ["b.png"] } });
    expect(await setup(labels, { "a.png": person }).run({ replaceLabels: true })).toMatchObject({ images: 2 });
    expect(await setup(labels, { "a.png": person, "b.png": { status: "needs-review", agent: "ask" } }).run()).toMatchObject({ images: 2 });
    expect(await setup(labels, {}).run({ source: "labels" })).toMatchObject({ images: 3, passed: 2, ask: 1 });
  });

  it("writes nothing when the person declines or has reviewed an image meanwhile, and never lowers the criterion", async () => {
    const no = setup({ "a.png": ROW }, { "a.png": person }, { allow: false });
    expect(await codeOf(no.run({ dryRun: false }))).toBe("declined");
    expect([no.written, no.verdicts]).toEqual([[], []]);
    const late = setup({ "a.png": ROW }, { "a.png": person });
    const dry = await late.run();
    late.images["b.png"] = person;
    expect(await codeOf(late.run({ resultId: dry.resultId }))).toBe("failed");
    expect(late.written).toEqual([]);
    expect(await codeOf(late.run({ minConfidence: 0.1 }))).toBe("invalid_args");
  });
});

describe("what to do after a dry run", () => {
  const own = { boxes: 50, found: 50, edgesWithin2px: 50 };
  it("says to write, to ask for one more example, or not to write at all", () => {
    expect(nextAfterDryRun({ images: 40, ask: 2, own, wholeFolder: true })).toMatch(/^Tell the person 38 images passed and 2 .*resultId to write them all \(a window asks the person\)\.$/);
    expect(nextAfterDryRun({ images: 40, ask: 20, own, wholeFolder: true })).toMatch(/correct one of them and press Mark reviewed/);
    expect(nextAfterDryRun({ images: 40, ask: 0, own: { ...own, found: 20 }, wholeFolder: true })).toMatch(/^Do not write this\. Only 20 of the person's own 50 boxes/);
    expect(nextAfterDryRun({ images: 20, ask: 0, own, wholeFolder: false })).toMatch(/^This was a sample/);
    expect(nextAfterDryRun({ images: 0, ask: 0, own, wholeFolder: true })).toMatch(/^Nothing to label/);
  });
});

describe("auto_label_folder in the desktop app", () => {
  afterEach(() => vi.unstubAllGlobals());
  const place = (x0: number, given: object = {}) => ({ class: 0, rect: { x0, y0: 100, x1: x0 + 40, y1: 140 }, cut: false, score: 0.9, classMargin: 0.3, ...given });
  const image = (found: object) => ({ width: 400, height: 400, found: { boxes: [place(100)], classUnclear: [false], unboxed: [], clear: true, absent: [], few: false, leftOut: 0, ...found } });
  const native = (images: unknown[], atBorder = "labelled") => {
    const asked: Array<{ command: string; args: { request: { images: string[]; examples: Array<{ path: string; boxes: unknown[] }> } } }> = [];
    vi.stubGlobal("window", { easyLabelingNative: {
      pathOf: (file: { name: string }) => `D:/x/${file.name}`,
      invoke: async (command: string, args: never) => {
        if (command === "job_progress") return null;
        asked.push({ command, args });
        return { shapes: [[0, 40, 40, 1]], atBorder, examples: [image({ boxes: [place(180, { rect: { x0: 180, y0: 180, x1: 220, y1: 220 } })] })], images };
      }
    } });
    return asked;
  };

  it("takes the boxes and doubts from the native search", async () => {
    const asked = native([image({}), image({ boxes: [place(100), place(200)], classUnclear: [false, true], unboxed: [place(300, { score: 0.61 })], absent: [0], few: true })]);
    const app = setup({ "a.png": ROW }, { "a.png": person });
    const dry = await app.run() as unknown as { perImage: Array<Record<string, unknown>> };
    expect(asked[0]).toMatchObject({ command: "auto_label_folder", args: { request: { images: ["D:/x/b.png", "D:/x/c.png"], examples: [{ path: "D:/x/a.png", boxes: [[0, { x0: expect.closeTo(180), x1: expect.closeTo(220) }]] }] } } });
    expect(dry).toMatchObject({ images: 2, passed: 1, ask: 1, onExamples: { boxes: 1, found: 1, edgesWithin2px: 1 }, objectsAtBorder: { practice: "labelled" }, shapes: [{ classId: "0", width: 40, height: 40, examples: 1 }] });
    expect(dry.perImage[0]).toMatchObject({
      image: "c.png", passed: false, unclear: [{ classId: "0", x0: 200, score: 0.9 }], unboxed: [{ x0: 300, score: 0.61 }],
      reasons: ["1 boxes that fit two classes", "1 places that look like an object but have no box", "1 classes of the examples not found: 0", "far fewer objects than on the examples"]
    });
    await app.run({ resultId: (dry as never as { resultId: string }).resultId });
    expect(app.written.map((edit) => edit.text.replace(/(\.\d*?)0+(?=\s|$)/g, "$1"))).toEqual(["0 0.3 0.3 0.1 0.1", "0 0.3 0.3 0.1 0.1\n0 0.55 0.3 0.1 0.1"]);
  });

  it("hands over objects the border cuts when no example shows one, and labels what Rust cannot read itself", async () => {
    native([image({ boxes: [place(-10, { cut: true })] }), null], "notShown");
    const dry = await setup({ "a.png": ROW }, { "a.png": person }).run() as unknown as { perImage: Array<Record<string, unknown>> };
    expect(dry.perImage.map(({ image: name, passed, reasons }) => ({ name, passed, reasons }))).toEqual([
      { name: "b.png", passed: false, reasons: ["1 objects at the image border"] }, { name: "c.png", passed: true, reasons: [] }]);
  });
});
