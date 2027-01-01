import { describe, expect, it } from "vitest";
import { createAgentAutoLabelTools } from "../../../src/bootstrap/agent-tools-autolabel.js";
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
