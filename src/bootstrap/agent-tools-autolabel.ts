/**
 * auto_label_folder: labels a folder from the boxes a person confirmed (or from the draft labels already there) and
 * splits the images into passed and "the person has to look". Dry run first; the plan is written with a backup after
 * the person allows it, and every image gets the agent's verdict in its review record.
 */
import type { AppState } from "../app/state.js";
import { AgentToolError, listPage, optionalArg, type AgentTool } from "../features/agent/agent-api.js";
import {
  aboveBackground, BORDER, borderDistance, borderPractice, createEdgeTally, EDGE_PUSHES, EDGE_TRIALS, edgeRules, judgeImage, MATCH_FLOOR, mergeMatches, overlap, pickSeeds, pushed, SEED_PADDING, usefulChecks,
  type EdgeRules, type ExampleImage, type LabelBox, type Match
} from "../domain/automation/auto-label.js";
import { evenSample } from "../domain/refine/folder-summary.js";
import { labelFileBoxes, yoloRow } from "../domain/refine/label-file.js";
import type { AutomationAgentApi } from "./automation-controller.js";
import type { LabelFilePlan, RuntimeFileSystem } from "./file-system-adapter.js";
import type { RefineAgentApi } from "./refine-controller.js";

export interface AgentAutoLabelToolDeps {
  state: AppState;
  fileSystem: Pick<RuntimeFileSystem, "planDetectionLabelWrites" | "commitLabelFilePlan" | "readDetectionLabels" | "decodeImageForAutomation" | "saveLabels" | "setAgentReviews">;
  automation(): AutomationAgentApi | null;
  refine(): RefineAgentApi | null;
  /** The person's answer in a native dialog. */
  confirm(message: string): Promise<boolean>;
  afterEdit(): void;
}

interface Labelled { image: string; boxes: number; weakestEdge: number | null; /** Objects at the image border, left out as on the examples. */ leftOutAtBorder?: number; passed: boolean; reasons: string[] }
interface Run { plan: LabelFilePlan; images: Labelled[] }

const RUNS_KEPT = 5;
const BLUR = 5;
const DEFAULT_CONFIDENCE = 0.3;
let runCount = 0;

export function createAgentAutoLabelTools(deps: AgentAutoLabelToolDeps): Record<string, AgentTool> {
  const { state, fileSystem } = deps;
  const runs = new Map<string, Run>();
  const record = (name: string) => state.session.reviewState.images[name];
  const personReviewed = (name: string): boolean => record(name)?.status === "reviewed" && !record(name)?.agent;
  const named = (value: unknown): string[] | null => {
    if (!Array.isArray(value)) return null;
    const names = [...new Set(value.map(String))];
    const missing = names.filter((name) => !state.session.imageFiles.some((file) => file.name === name));
    if (missing.length) throw new AgentToolError("not_found", `No image named ${missing.slice(0, 5).join(", ")} in the open folder.`);
    return names;
  };
  const open = async (name: string): Promise<{ image: HTMLImageElement; width: number; height: number; boxes: LabelBox[] }> => {
    const image = await fileSystem.decodeImageForAutomation(state.session.imageFiles.find((file) => file.name === name) as never);
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    return { image, width, height, boxes: labelFileBoxes(await fileSystem.readDetectionLabels(name), width, height).boxes };
  };

  const write = async (run: Run, resultId: string | null, signal: AbortSignal) => {
    const passed = run.images.filter((image) => image.passed).length;
    const files = run.plan.edits.length;
    if (!(await deps.confirm(`Write the AI agent's labels to ${files} label files in "${run.plan.folder.name}", exactly as the dry run showed?\n\n${passed} images passed its checks, ${run.images.length - passed} are left for you to look at. Images you marked reviewed are not touched.\nCurrent edits will be saved first. Original label files will be backed up.`))) {
      throw new AgentToolError("declined", "The person declined the auto-labelling.");
    }
    const stillOpen = run.images.filter((image) => !personReviewed(image.image));
    if (stillOpen.length !== run.images.length) throw new AgentToolError("failed", "The person marked some of these images reviewed since the dry run. Run it again.");
    const backupPath = files ? await fileSystem.commitLabelFilePlan(run.plan, signal) : null;
    if (files && !backupPath) throw new AgentToolError("cancelled", "Stopped. No files changed.");
    await fileSystem.setAgentReviews(run.images.map(({ image, passed: ok, reasons }) => ({ image, passed: ok, ...(reasons.length ? { note: reasons.join(", ") } : {}) })));
    if (resultId) runs.delete(resultId);
    deps.afterEdit();
    const sample = run.images.map((image) => image.image).filter((name) => record(name)?.agent === "sample");
    return { applied: true, files, backupPath, passed, ask: run.images.length - passed, sampleForPerson: sample,
      next: "Tell the person which images to check: Review filter \"AI agent asks you\" lists the handed-over images and the sample." };
  };

  const autoLabelFolder: AgentTool = {
    changesApp: true,
    async run(args, { signal, progress }) {
      if (!state.session.imageFiles.length) throw new AgentToolError("no_folder", "No folder is open. Use open_folder first.");
      if (state.session.workflow !== "detection" || !state.session.labelFolderHandle) throw new AgentToolError("failed", "Auto-labelling needs the Detection workflow and a label folder.");
      const resultId = optionalArg(args, "resultId", "string");
      if (resultId !== undefined) {
        const run = runs.get(resultId);
        if (!run) throw new AgentToolError("not_found", `No auto_label_folder dry run ${resultId} (the last ${RUNS_KEPT} are kept). Run the dry run again.`);
        return write(run, resultId, signal);
      }
      const source = optionalArg(args, "source", "string") ?? "examples";
      if (source !== "examples" && source !== "labels") throw new AgentToolError("invalid_args", "source must be examples (the person's reviewed images) or labels (the draft boxes already in each image).");
      const minConfidence = optionalArg(args, "minConfidence", "number") ?? DEFAULT_CONFIDENCE;
      if (!(minConfidence >= DEFAULT_CONFIDENCE && minConfidence <= 1)) throw new AgentToolError("invalid_args", `minConfidence must be ${DEFAULT_CONFIDENCE} to 1 (higher hands over more images).`);
      const dryRun = optionalArg(args, "dryRun", "boolean") ?? true;
      const replaceLabels = optionalArg(args, "replaceLabels", "boolean") ?? false;
      const chosen = named(args.images);
      const sample = optionalArg(args, "sample", "number");
      if (sample !== undefined && (!Number.isInteger(sample) || sample < 1)) throw new AgentToolError("invalid_args", "sample must be a whole number of images, 1 or more.");
      if (!dryRun && (chosen || sample !== undefined)) throw new AgentToolError("invalid_args", "images and sample are for dry runs; apply one with its resultId.");
      const automation = deps.automation();
      const refine = deps.refine();
      if (!automation || !refine) throw new AgentToolError("failed", "Auto-labelling is not available in this window.");
      const preset = optionalArg(args, "preset", "string");
      const stopped = (): void => { if (signal.aborted) throw new AgentToolError("cancelled", "Cancelled. No files changed."); };
      await fileSystem.saveLabels(true);

      // The person's boxes say what to look for and what it is called.
      const examples = named(args.examples) ?? state.session.imageFiles.map((file) => file.name).filter(personReviewed);
      const unconfirmed = source === "examples" ? examples.filter((name) => !personReviewed(name)) : [];
      if (unconfirmed.length) throw new AgentToolError("invalid_args", `The person has not marked ${unconfirmed.slice(0, 5).join(", ")} reviewed. Examples must be images the person confirmed.`);
      const opened: Array<ExampleImage & { pixels: HTMLImageElement }> = [];
      // ponytail: the first 10 examples; more would mostly repeat the same shapes.
      for (const name of examples.slice(0, 10)) { stopped(); const { image: pixels, ...rest } = await open(name); opened.push({ ...rest, pixels, image: name }); }
      const checks = usefulChecks(opened);
      const templates: Array<{ classId: string; data: ImageData }> = [];
      const learned = source === "examples" ? pickSeeds(opened) : { seeds: [], unused: [] };
      if (source === "examples" && !learned.seeds.length) throw new AgentToolError("failed", "No image with boxes that the person marked reviewed. Ask the person to check the boxes and classes of one or two typical images and press Mark reviewed, then run this again.");
      for (const seed of learned.seeds) {
        const x = Math.round(seed.x0) - SEED_PADDING;
        const y = Math.round(seed.y0) - SEED_PADDING;
        templates.push({ classId: seed.classId, data: await automation.cutTemplate(opened.find((example) => example.image === seed.image)!.pixels, { x, y, width: Math.round(seed.x1) + SEED_PADDING - x, height: Math.round(seed.y1) + SEED_PADDING - y }) });
      }

      // Which edge search brings a box that is a little off back to where the person drew it.
      let edges: EdgeRules | undefined;
      let edgesNotFound: ReturnType<ReturnType<typeof createEdgeTally>["best"]>["notFound"] = [];
      const chosenPreset = preset === undefined ? undefined : preset === "" ? null : preset;
      if (preset === undefined) {
        const tally = createEdgeTally();
        const shown: LabelBox[] = [];
        for (const example of opened.slice(0, 3)) {
          const boxes = example.boxes.filter((box) => borderDistance(box, example) >= BORDER).slice(0, 40);
          if (!boxes.length) continue;
          shown.push(...boxes);
          for (const [index, trial] of EDGE_TRIALS.entries()) for (const push of EDGE_PUSHES) {
            stopped();
            tally.add(index, boxes, await refine.refineImage(example.pixels, boxes.map((box) => pushed(box, push)), { edges: edgeRules(trial, boxes) }));
          }
        }
        if (shown.length) ({ rules: edges, notFound: edgesNotFound } = tally.best(shown));
      }

      const label = async (image: HTMLImageElement, size: { width: number; height: number }, drafts: readonly LabelBox[]) => {
        let boxes = drafts;
        let classUnclear = 0;
        let unclearShapes = 0;
        if (source === "examples") {
          const matches: Match[] = [];
          for (const [index, found] of (await automation.matchImage(image, templates.map((template) => template.data), { minimumScore: MATCH_FLOOR, blurKernelSize: BLUR, signal })).entries()) {
            const { classId } = templates[index]!;
            const { kept, clear } = aboveBackground(found.map((match) => ({ classId, score: match.score,
              x0: match.x + SEED_PADDING, y0: match.y + SEED_PADDING, x1: match.x + match.width - SEED_PADDING, y1: match.y + match.height - SEED_PADDING })));
            matches.push(...kept);
            if (!clear) unclearShapes += 1;
          }
          ({ boxes, classUnclear } = mergeMatches(matches));
        }
        const results = boxes.length ? await refine.refineImage(image, boxes.map(({ classId, x0, y0, x1, y1 }) => ({ classId, x0, y0, x1, y1 })), { preset: chosenPreset, edges }) : [];
        const clip = (value: number, limit: number): number => Math.min(limit, Math.max(0, value));
        return { results, classUnclear, unclearShapes, boxes: results.map(({ classId, box }) => ({ classId, x0: clip(box.x0, size.width), y0: clip(box.y0, size.height), x1: clip(box.x1, size.width), y1: clip(box.y1, size.height) })) };
      };

      // The same search on the examples shows whether the person labels objects the border cuts, and how well it works.
      const own = { boxes: 0, found: 0, edgesWithin2px: 0 };
      const leftOut: LabelBox[][] = [];
      if (source === "examples") for (const example of opened) {
        stopped();
        const result = await label(example.pixels, example, []);
        own.boxes += example.boxes.length;
        for (const box of example.boxes) {
          const match = result.boxes.find((found) => overlap(found, box) >= 0.3);
          if (!match) continue;
          own.found += 1;
          if (Math.max(Math.abs(match.x0 - box.x0), Math.abs(match.y0 - box.y0), Math.abs(match.x1 - box.x1), Math.abs(match.y1 - box.y1)) <= 2) own.edgesWithin2px += 1;
        }
        leftOut.push(result.boxes.filter((box) => borderDistance(box, example) < BORDER && !example.boxes.some((known) => overlap(known, box) >= 0.1)));
      }
      const border = borderPractice(opened.map((example, index) => ({ size: example, labelled: example.boxes, leftOut: leftOut[index] ?? [] })));

      let names = chosen ?? state.session.imageFiles.map((file) => file.name);
      const reviewed = names.filter(personReviewed);
      names = names.filter((name) => !personReviewed(name));
      const labelledBefore: string[] = [];
      if (source === "examples" && !replaceLabels) {
        // Boxes nobody vouched for may still be the person's unfinished work.
        for (const name of names) if (!record(name)?.agent && (await fileSystem.readDetectionLabels(name)).trim()) labelledBefore.push(name);
        names = names.filter((name) => !labelledBefore.includes(name));
      }
      if (sample !== undefined) names = evenSample(names.length, sample).map((index) => names[index]!);

      const images: Labelled[] = [];
      const texts: Array<{ image: string; text: string }> = [];
      const failed: Array<{ image: string; reason: string }> = [];
      for (const [done, name] of names.entries()) {
        stopped();
        progress(done, names.length, name);
        try {
          const target = await open(name);
          const found = await label(target.image, target, target.boxes);
          // The person leaves objects this close to the border out, so they are not labelled here either.
          const keep = found.boxes.map((box) => source === "labels" || borderDistance(box, target) > border.skipWithin);
          const final = found.boxes.filter((_, index) => keep[index]);
          const results = found.results.filter((_, index) => keep[index]);
          const verdict = judgeImage({ image: target, labelFrom: source === "labels" ? 0 : border.labelFrom, boxes: final, results, minConfidence, classUnclear: found.classUnclear, unclearShapes: found.unclearShapes, checks });
          const leftOutAtBorder = found.boxes.length - final.length;
          images.push({ image: name, boxes: final.length, weakestEdge: results.length ? Number(Math.min(...results.map((result) => result.conf)).toFixed(2)) : null, ...(leftOutAtBorder ? { leftOutAtBorder } : {}), ...verdict });
          // An image where nothing was found keeps its label file: an empty one would say "checked, no objects".
          if (final.length) texts.push({ image: name, text: final.map((box) => yoloRow(box.classId, box, target.width, target.height)).join("\n") });
        } catch (error) {
          stopped();
          failed.push({ image: name, reason: error instanceof Error ? error.message : String(error) });
        }
      }
      if (!images.length && failed.length) throw new AgentToolError("failed", `No image could be labelled. ${failed[0]!.image}: ${failed[0]!.reason}`);
      const run: Run = { plan: await fileSystem.planDetectionLabelWrites(texts, "auto-label"), images };
      if (!dryRun && images.length) return write(run, null, signal);
      const id = `auto-label-${++runCount}`;
      runs.set(id, run);
      if (runs.size > RUNS_KEPT) runs.delete(runs.keys().next().value!);
      const page = listPage([...images].sort((a, b) => Number(a.passed) - Number(b.passed)), args, 50);
      const passed = images.filter((image) => image.passed).length;
      return {
        dryRun: true, resultId: id, source, minConfidence,
        images: images.length, passed, ask: images.length - passed, boxes: images.reduce((sum, image) => sum + image.boxes, 0), filesToWrite: run.plan.edits.length,
        ...(source === "examples" ? {
          shapes: learned.seeds.map(({ image, classId, alike, x0, y0, x1, y1 }) => ({ image, classId, examples: alike, width: Math.round(x1 - x0), height: Math.round(y1 - y0) })), shapesNotUsed: learned.unused,
          onExamples: own, objectsAtBorder: { leftOutWithinPx: Math.max(0, Math.round(border.skipWithin)), handedOverWithinPx: Math.round(border.labelFrom) }
        } : {}),
        ...(edgesNotFound.length ? { edgesHardToFind: edgesNotFound } : {}),
        leftAlone: { reviewedByPerson: reviewed.length, alreadyLabelled: labelledBefore.length, ...(labelledBefore.length ? { alreadyLabelledImages: labelledBefore.slice(0, 20) } : {}) },
        failed, perImage: page.items, perImageTotal: page.total, truncated: page.truncated
      };
    }
  };
  return { auto_label_folder: autoLabelFolder };
}
