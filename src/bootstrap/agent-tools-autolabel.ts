/**
 * auto_label_folder: labels a folder from the boxes a person confirmed (or from the draft labels already there) and
 * splits the images into passed and "the person has to look". Dry run first; the plan is written with a backup after
 * the person allows it, and every image gets the agent's verdict in its review record.
 */
import type { AppState } from "../app/state.js";
import { AgentToolError, listPage, optionalArg, type AgentTool } from "../features/agent/agent-api.js";
import {
  BORDER, borderDistance, borderPractice, createEdgeTally, EDGE_PUSHES, EDGE_TRIALS, edgeRules, findObjects, judgeImage, MATCH_FLOOR, overlap, pickSeeds, pushed, SEED_PADDING, usefulChecks,
  type EdgeRules, type ExampleImage, type LabelBox, type Match
} from "../domain/automation/auto-label.js";
import { evenSample } from "../domain/refine/folder-summary.js";
import { autoLabelNatively, type FoundBox, type FoundFolder, type FoundImage } from "../features/automation/native-auto-label.js";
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

interface Labelled { image: string; boxes: number; weakestEdge: number | null; /** Lowest match score of the native search, which places the edges itself. */ weakestMatch?: number; /** Boxes another class fits nearly as well. */ unclear?: Match[]; /** Objects at the image border, left out as on the examples. */ leftOutAtBorder?: number; /** Places that look like an object but have no box, as their best class. */ unboxed?: Match[]; passed: boolean; reasons: string[] }
interface Run { plan: LabelFilePlan; images: Labelled[] }
/** Handed-over images the answer to a write lists. */
const ASKED_LISTED = 30;

/** The doubtful boxes of an image, as the answer lists them. */
const listed = (boxes: readonly FoundBox[]): Match[] => boxes.map(({ classId, score, x0, y0, x1, y1 }) => ({ classId, score, x0: Math.round(x0), y0: Math.round(y0), x1: Math.round(x1), y1: Math.round(y1) }));

/** What to do with a dry run, in the order it is done: an agent that reads only this does the right thing. */
export function nextAfterDryRun(given: { images: number; ask: number; own: { boxes: number; found: number; edgesWithin2px: number } | null; wholeFolder: boolean }): string {
  const { images, ask, own, wholeFolder } = given;
  if (!images) return "Nothing to label: every image is reviewed by the person or already holds boxes (leftAlone).";
  if (own && own.found < own.boxes * 0.9) return `Do not write this. Only ${own.found} of the person's own ${own.boxes} boxes were found again (onExamples): ask the person for a clearer example image, then run the dry run again.`;
  if (!wholeFolder) return "This was a sample. Run the dry run over the whole folder, then write it with its resultId.";
  const write = `Tell the person ${images - ask} images passed and ${ask} are handed over, then call auto_label_folder with this resultId to write them all (a window asks the person).`;
  return ask > images / 4
    ? `${write} Many are handed over: after writing, ask the person to correct one of them and press Mark reviewed (its boxes are already drawn), then run auto_label_folder again. It learns from both images.`
    : write;
}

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
      asked: run.images.filter((image) => !image.passed).slice(0, ASKED_LISTED).map(({ image, reasons, unclear, unboxed }) => ({ image, reasons, ...(unclear ? { unclear } : {}), ...(unboxed ? { unboxed } : {}) })),
      next: `${passed < run.images.length ? "The images in asked hold their boxes already; only the places in unclear (class not sure) and unboxed (maybe an object) are open. For each image: go_to_image, capture_view with region around those places, fix the class with update_boxes or add the box with add_boxes where you are sure, save, then set_review_status \"reviewed\". Leave an image alone when you cannot tell. Then tell" : "Tell"} the person which images to check: Review filter \"AI agent asks you\" lists the handed-over images and the sample. Do not mark the sample yourself, and do not go through the passed images: they are checked already.` };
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

      const own = { boxes: 0, found: 0, edgesWithin2px: 0 };
      const compare = (boxes: readonly LabelBox[], example: ExampleImage): void => {
        own.boxes += example.boxes.length;
        for (const box of example.boxes) {
          const match = boxes.find((found) => overlap(found, box) >= 0.3);
          if (!match) continue;
          own.found += 1;
          if (Math.max(Math.abs(match.x0 - box.x0), Math.abs(match.y0 - box.y0), Math.abs(match.x1 - box.x1), Math.abs(match.y1 - box.y1)) <= 2) own.edgesWithin2px += 1;
        }
      };
      const images: Labelled[] = [];
      const texts: Array<{ image: string; text: string }> = [];
      const failed: Array<{ image: string; reason: string }> = [];
      const row = (box: LabelBox, size: { width: number; height: number }): string => yoloRow(box.classId, box, size.width, size.height);

      // The desktop app searches in Rust, which also fits the edges. A chosen Refine preset keeps the search below.
      let native: FoundFolder | null = null;
      if (source === "examples" && preset === undefined && names.length && opened.some((example) => example.boxes.length)) {
        const file = (name: string): unknown => state.session.imageFiles.find((item) => item.name === name);
        try {
          native = await autoLabelNatively({ examples: opened.map((example) => ({ file: file(example.image), boxes: example.boxes })), images: names.map(file), signal, onProgress: (done, total) => progress(done, total, names[done] ?? "") });
        } catch (error) { stopped(); throw error; }
      }
      if (native) {
        opened.forEach((example, index) => compare(native!.examples[index]!.boxes, example));
        const judged = (name: string, found: FoundImage): void => {
          const unclear = listed(found.boxes.filter((box) => box.unclear));
          const unboxed = listed(found.unboxed);
          const verdict = judgeImage({ image: found, labelFrom: native!.atBorder === "notShown" ? 1 : 0, boxes: found.boxes, results: found.boxes.map((box) => ({ conf: box.score }) as never), minConfidence,
            classUnclear: unclear.length, unclearShapes: found.clear ? 0 : 1, unboxed: unboxed.length, absent: found.absent, few: found.few, checks });
          images.push({ image: name, boxes: found.boxes.length, weakestEdge: null, ...(found.boxes.length ? { weakestMatch: Math.min(...found.boxes.map((box) => box.score)) } : {}),
            ...(found.leftOut ? { leftOutAtBorder: found.leftOut } : {}), ...(unclear.length ? { unclear } : {}), ...(unboxed.length ? { unboxed } : {}), ...verdict });
          if (found.boxes.length) texts.push({ image: name, text: found.boxes.map((box) => row(box, found)).join("\n") });
        };
        native.images.forEach((found, index) => { if (found) judged(names[index]!, found); });
        names = names.filter((_, index) => !native!.images[index]);
      }

      const searchHere = !native || names.length > 0;
      const templates: Array<{ classId: string; data: ImageData }> = [];
      const learned = source === "examples" ? pickSeeds(opened) : { seeds: [], unused: [] };
      if (source === "examples" && !learned.seeds.length) throw new AgentToolError("failed", "No image with boxes that the person marked reviewed. Ask the person to check the boxes and classes of one or two typical images and press Mark reviewed, then run this again.");
      if (searchHere) for (const seed of learned.seeds) {
        const x = Math.round(seed.x0) - SEED_PADDING;
        const y = Math.round(seed.y0) - SEED_PADDING;
        templates.push({ classId: seed.classId, data: await automation.cutTemplate(opened.find((example) => example.image === seed.image)!.pixels, { x, y, width: Math.round(seed.x1) + SEED_PADDING - x, height: Math.round(seed.y1) + SEED_PADDING - y }) });
      }

      // Which edge search brings a box that is a little off back to where the person drew it.
      let edges: EdgeRules | undefined;
      let edgesNotFound: ReturnType<ReturnType<typeof createEdgeTally>["best"]>["notFound"] = [];
      const chosenPreset = preset === undefined ? undefined : preset === "" ? null : preset;
      if (searchHere && preset === undefined) {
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
        let unboxed: Match[] = [];
        if (source === "examples") {
          const found = await automation.matchImage(image, templates.map((template) => template.data), { minimumScore: MATCH_FLOOR, blurKernelSize: BLUR, signal });
          ({ boxes, classUnclear, unclearShapes, unboxed } = findObjects(found.map((matches, index) => matches.map((match) => ({ classId: templates[index]!.classId, score: match.score,
            x0: match.x + SEED_PADDING, y0: match.y + SEED_PADDING, x1: match.x + match.width - SEED_PADDING, y1: match.y + match.height - SEED_PADDING })))));
        }
        const results = boxes.length ? await refine.refineImage(image, boxes.map(({ classId, x0, y0, x1, y1 }) => ({ classId, x0, y0, x1, y1 })), { preset: chosenPreset, edges }) : [];
        const clip = (value: number, limit: number): number => Math.min(limit, Math.max(0, value));
        return { results, classUnclear, unclearShapes, unboxed, boxes: results.map(({ classId, box }) => ({ classId, x0: clip(box.x0, size.width), y0: clip(box.y0, size.height), x1: clip(box.x1, size.width), y1: clip(box.y1, size.height) })) };
      };

      // The same search on the examples shows whether the person labels objects the border cuts, and how well it works.
      const leftOut: LabelBox[][] = [];
      if (searchHere && source === "examples") for (const example of opened) {
        stopped();
        const result = await label(example.pixels, example, []);
        if (!native) compare(result.boxes, example);
        leftOut.push(result.boxes.filter((box) => borderDistance(box, example) < BORDER && !example.boxes.some((known) => overlap(known, box) >= 0.1)));
      }
      const border = borderPractice(opened.map((example, index) => ({ size: example, labelled: example.boxes, leftOut: leftOut[index] ?? [] })));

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
          // What the border cuts off is left out on purpose where the person does so.
          const unboxed = found.unboxed.filter((place) => borderDistance(place, target) > border.skipWithin).map((place) => ({ ...place, score: Number(place.score.toFixed(2)) }));
          const verdict = judgeImage({ image: target, labelFrom: source === "labels" ? 0 : border.labelFrom, boxes: final, results, minConfidence, classUnclear: found.classUnclear, unclearShapes: found.unclearShapes, unboxed: unboxed.length, checks });
          const leftOutAtBorder = found.boxes.length - final.length;
          images.push({ image: name, boxes: final.length, weakestEdge: results.length ? Number(Math.min(...results.map((result) => result.conf)).toFixed(2)) : null, ...(leftOutAtBorder ? { leftOutAtBorder } : {}), ...(unboxed.length ? { unboxed } : {}), ...verdict });
          // An image where nothing was found keeps its label file: an empty one would say "checked, no objects".
          if (final.length) texts.push({ image: name, text: final.map((box) => row(box, target)).join("\n") });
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
          shapes: native?.shapes ?? learned.seeds.map(({ image, classId, alike, x0, y0, x1, y1 }) => ({ image, classId, examples: alike, width: Math.round(x1 - x0), height: Math.round(y1 - y0) })), shapesNotUsed: learned.unused,
          onExamples: own, objectsAtBorder: native
            ? { practice: native.atBorder, leftOutWithinPx: native.atBorder === "leftOut" ? 1 : 0, handedOverWithinPx: native.atBorder === "notShown" ? 1 : 0 }
            : { leftOutWithinPx: Math.max(0, Math.round(border.skipWithin)), handedOverWithinPx: Math.round(border.labelFrom) }
        } : {}),
        ...(edgesNotFound.length ? { edgesHardToFind: edgesNotFound } : {}),
        leftAlone: { reviewedByPerson: reviewed.length, alreadyLabelled: labelledBefore.length, ...(labelledBefore.length ? { alreadyLabelledImages: labelledBefore.slice(0, 20) } : {}) },
        failed, next: nextAfterDryRun({ images: images.length, ask: images.length - passed, own: source === "examples" ? own : null, wholeFolder: !chosen && sample === undefined }), perImage: page.items, perImageTotal: page.total, truncated: page.truncated
      };
    }
  };
  return { auto_label_folder: autoLabelFolder };
}
