/**
 * Agent tools for Refine, Reclass, Review and folder-wide label changes (stage 3 of docs/AGENT_MCP_PLAN_KO.md,
 * section 4.3). They call the pane's own actions (RefineAgentApi) and the file system's folder operations; a
 * folder-wide change runs only after the person allows it in a native dialog (`confirm`).
 */
import type { AppState } from "../app/state.js";
import type { ClassRemapRule } from "../domain/class-remap.js";
import { AgentToolError, listPage, optionalArg, type AgentTool, type AgentToolContext } from "../features/agent/agent-api.js";
import { evenSample } from "../domain/refine/folder-summary.js";
import { checkClassId } from "./agent-tools-edit.js";
import { removeOutOfBoundsYoloRows } from "../domain/yolo/yolo.js";
import type { LabelFilePlan, RuntimeFileSystem } from "./file-system-adapter.js";
import type { RefineAgentApi, RefineRunOutcome, RefineScope } from "./refine-controller.js";

export interface AgentRefineToolDeps {
  state: AppState;
  fileSystem: RuntimeFileSystem;
  documentRef: Document;
  refine(): RefineAgentApi | null;
  /** The person's answer in a native dialog. */
  confirm(message: string): Promise<boolean>;
  afterEdit(): void;
}

const LISTED_IMAGES = 200;
/** Changed boxes listed per run_refine / run_reclass / review_queue result unless `limit` says otherwise. */
const LISTED_BOXES = 100;

/**
 * Keeps a run's box list to one page: Refine lists flagged boxes first (the ones to look at), Reclass adds counts
 * per class change. The counts always cover every box.
 */
export function pagedOutcome(outcome: RefineRunOutcome, args: Record<string, unknown>): RefineRunOutcome {
  const key = Array.isArray(outcome.changes) ? "changes" : Array.isArray(outcome.changed) ? "changed" : null;
  if (!key) return outcome;
  let rows = outcome[key] as Array<Record<string, unknown>>;
  const extra: Record<string, unknown> = {};
  if (key === "changes") rows = [...rows.filter((row) => row.flagged), ...rows.filter((row) => !row.flagged)];
  else {
    const byChange: Record<string, number> = {};
    for (const row of rows) byChange[`${row.from}->${row.to}`] = (byChange[`${row.from}->${row.to}`] ?? 0) + 1;
    extra.changesByClass = byChange;
  }
  const page = listPage(rows, args, LISTED_BOXES);
  return { ...outcome, ...extra, [key]: page.items, listed: { total: page.total, offset: page.offset, truncated: page.truncated } };
}

/** Most boxes one refine_profile call explains (each side's profile is a few hundred bytes). */
const PROFILE_LIMIT = 50;
/** Folder dry runs (clean_out_of_bounds) kept for applying by resultId. */
const FOLDER_DRY_RUNS_KEPT = 5;
let outsideDryRunCount = 0;

type PixelRect = { x0: number; y0: number; x1: number; y1: number };
/** The last run_refine dry runs (per image): where each moved box would go, for capture_view's comparison sheet. */
const refineDryRuns = new Map<string, { image: string; order: string[]; after: Map<string, PixelRect> }>();
const REFINE_DRY_RUNS_KEPT = 5;
let refineDryRunCount = 0;

function rememberRefineDryRun(image: string, outcome: RefineRunOutcome): string | null {
  if (!Array.isArray(outcome.changes)) return null;
  const rows = outcome.changes as Array<{ annotationId?: string; after?: PixelRect; flagged?: boolean }>;
  const moved = [...rows.filter((row) => row.flagged), ...rows.filter((row) => !row.flagged)].filter((row) => row.annotationId && row.after);
  const resultId = `refine-preview-${++refineDryRunCount}`;
  refineDryRuns.set(resultId, { image, order: moved.map((row) => row.annotationId!), after: new Map(moved.map((row) => [row.annotationId!, row.after!])) });
  if (refineDryRuns.size > REFINE_DRY_RUNS_KEPT) refineDryRuns.delete(refineDryRuns.keys().next().value!);
  return resultId;
}

/** A remembered run_refine dry run of `image`: its moved boxes (flagged first) and their refined boxes. */
export function refineDryRun(resultId: string, image: string): { order: string[]; after: ReadonlyMap<string, PixelRect> } {
  const run = refineDryRuns.get(resultId);
  if (!run) throw new AgentToolError("not_found", `No run_refine dry run ${resultId} (the last ${REFINE_DRY_RUNS_KEPT} are kept).`);
  if (run.image !== image) throw new AgentToolError("invalid_args", `Refine dry run ${resultId} was for ${run.image}; run it again on this image.`);
  return run;
}

/** `preset` argument: omitted/null = the pane's choice, "" = class settings / Lab rule, else a preset name. */
function presetArg(args: Record<string, unknown>): string | null | undefined {
  const preset = optionalArg(args, "preset", "string");
  return preset === undefined ? undefined : preset === "" ? null : preset;
}

function modeArg(args: Record<string, unknown>): "edge" | "reclass" | undefined {
  const mode = optionalArg(args, "mode", "string");
  if (mode !== undefined && mode !== "edge" && mode !== "reclass") throw new AgentToolError("invalid_args", "mode must be edge or reclass");
  return mode;
}

export function scopeArg(args: Record<string, unknown>): RefineScope {
  if (Array.isArray(args.annotationIds)) return { annotationIds: args.annotationIds.map(String) };
  if (args.classId !== undefined && args.classId !== null) return { classId: checkClassId(args.classId, "scope") };
  const scope = optionalArg(args, "scope", "string") ?? "all";
  if (scope !== "all" && scope !== "selected") throw new AgentToolError("invalid_args", "Give annotationIds, classId, or scope \"all\" / \"selected\".");
  return scope;
}

/** An outcome the pane reported as not done becomes the matching agent error. */
function settled(outcome: RefineRunOutcome): RefineRunOutcome {
  if (outcome.ok) return outcome;
  throw new AgentToolError(outcome.code ?? "failed", outcome.message);
}

/** A preset name or box id the pane does not know is not_found. */
async function presetErrors<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Error && /^No (edge|reclass) preset named|^No box with annotationId/.test(error.message)) throw new AgentToolError("not_found", error.message);
    throw error;
  }
}

export function createAgentRefineTools(deps: AgentRefineToolDeps): Record<string, AgentTool> {
  const { state } = deps;
  const refine = (): RefineAgentApi => {
    if (state.session.workflow !== "detection") throw new AgentToolError("failed", "The app is in Segmentation; switch it to Detection for Refine.");
    const api = deps.refine();
    if (!api) throw new AgentToolError("failed", "Refine is not available in this window.");
    return api;
  };
  const requireImage = (): void => {
    if (!state.session.currentImageFile) throw new AgentToolError("no_image", "No image is shown. Use go_to_image first.");
  };
  const requireFolder = (): void => {
    if (!state.session.imageFiles.length) throw new AgentToolError("no_folder", "No folder is open. Use open_folder first.");
  };
  /** The person's Stop button on the running operation, pressed when the agent cancels. */
  const stopOnCancel = ({ signal }: AgentToolContext): void => {
    signal.addEventListener("abort", () => (deps.documentRef.getElementById("cancelActiveOperationBtn") as HTMLButtonElement | null)?.click(), { once: true });
  };
  const edited = (outcome: RefineRunOutcome): RefineRunOutcome => {
    deps.afterEdit();
    return outcome;
  };

  /** Which images a folder dry run covers: `images` by name, or an even `sample`; every image when neither is given. */
  const imagesArg = (args: Record<string, unknown>): number[] | undefined => {
    const files = state.session.imageFiles;
    if (Array.isArray(args.images)) {
      const names = args.images.map(String);
      const missing = names.filter((name) => !files.some((file) => file.name === name));
      if (missing.length) throw new AgentToolError("not_found", `No image named ${missing.slice(0, 5).join(", ")} in the open folder.`);
      return names.map((name) => files.findIndex((file) => file.name === name));
    }
    const sample = optionalArg(args, "sample", "number");
    if (sample === undefined) return undefined;
    if (!Number.isInteger(sample) || sample < 1) throw new AgentToolError("invalid_args", "sample must be a whole number of images, 1 or more.");
    return evenSample(files.length, sample);
  };
  const folderRun = (mode: "edge" | "reclass"): AgentTool => ({
    changesApp: true,
    async run(args, context) {
      requireFolder();
      const api = refine();
      stopOnCancel(context);
      const resultId = optionalArg(args, "resultId", "string");
      if (resultId !== undefined) {
        if (!resultId.startsWith(`${mode}-`)) throw new AgentToolError("invalid_args", `resultId ${resultId} is not a ${mode === "edge" ? "refine" : "reclass"}_folder dry run.`);
        return edited(settled(await api.applyFolderPlan(resultId, { confirm: deps.confirm })));
      }
      const dryRun = optionalArg(args, "dryRun", "boolean") ?? true;
      const only = imagesArg(args);
      if (!dryRun && only) throw new AgentToolError("invalid_args", "images and sample are for dry runs; apply one with its resultId.");
      const outliers = Math.min(100, Math.max(0, Math.floor(optionalArg(args, "outliers", "number") ?? 20)));
      const outcome = settled(await presetErrors(() => api.runFolder(mode, { preset: presetArg(args), confirm: deps.confirm, dryRun, only, outliers })));
      return dryRun ? outcome : edited(outcome);
    }
  });

  /**
   * The Clean outside boxes button over the folder (or some images) as a dry run first: the same row filter
   * (removeOutOfBoundsYoloRows), the same backup name, written only as previewed and after the person allows it.
   */
  const outsidePlans = new Map<string, { plan: LabelFilePlan; removed: number }>();
  const cleanOutOfBounds: AgentTool = {
    changesApp: true,
    async run(args, context) {
      requireFolder();
      if (state.session.workflow !== "detection" || !state.session.labelFolderHandle) throw new AgentToolError("failed", "Clean outside boxes needs the Detection workflow and a label folder.");
      stopOnCancel(context);
      const write = async (entry: { plan: LabelFilePlan; removed: number }, resultId: string | null) => {
        const files = entry.plan.edits.length;
        if (!files) return { applied: false, removed: 0, files: 0, message: "No boxes cross the image edges; nothing to write." };
        const folderName = entry.plan.folder.name;
        if (!(await deps.confirm(`Remove ${entry.removed} boxes that cross image edges from ${files} label files in "${folderName}", exactly as the dry run showed?\n\nCurrent edits will be saved first. Original label files will be backed up before removal.`))) {
          throw new AgentToolError("declined", "The person declined the cleanup.");
        }
        const backupPath = await deps.fileSystem.commitLabelFilePlan(entry.plan, context.signal);
        if (!backupPath) throw new AgentToolError("cancelled", "Stopped. No files changed.");
        if (resultId) outsidePlans.delete(resultId);
        deps.afterEdit();
        return { applied: true, removed: entry.removed, files, backupPath };
      };
      const resultId = optionalArg(args, "resultId", "string");
      if (resultId !== undefined) {
        const entry = outsidePlans.get(resultId);
        if (!entry) throw new AgentToolError("not_found", `No clean_out_of_bounds dry run ${resultId} (the last ${FOLDER_DRY_RUNS_KEPT} are kept). Run the dry run again.`);
        return write(entry, resultId);
      }
      const dryRun = optionalArg(args, "dryRun", "boolean") ?? true;
      const only = imagesArg(args);
      if (!dryRun && only) throw new AgentToolError("invalid_args", "images and sample are for dry runs; apply one with its resultId.");
      const perImage: Array<{ image: string; removed: number }> = [];
      const outcome = await deps.fileSystem.rewriteDetectionLabels({
        title: "Checking boxes that cross image edges",
        backupPrefix: "outside-boxes",
        prepare: async () => null,
        transform: async (file, yolo) => {
          const result = removeOutOfBoundsYoloRows(yolo);
          if (!result.removedCount) return null;
          perImage.push({ image: file.name, removed: result.removedCount });
          return result.text;
        },
        only,
        dryRun: true
      });
      if (!outcome?.plan) throw new AgentToolError("cancelled", "Stopped. No files changed.");
      const entry = { plan: outcome.plan, removed: perImage.reduce((sum, image) => sum + image.removed, 0) };
      if (!dryRun) return write(entry, null);
      const id = `outside-${++outsideDryRunCount}`;
      outsidePlans.set(id, entry);
      if (outsidePlans.size > FOLDER_DRY_RUNS_KEPT) outsidePlans.delete(outsidePlans.keys().next().value!);
      perImage.sort((a, b) => b.removed - a.removed);
      const page = listPage(perImage, args, LISTED_IMAGES);
      return {
        dryRun: true, resultId: id, imagesChecked: outcome.total, imagesChanged: perImage.length, boxesRemoved: entry.removed,
        images: page.items, truncated: page.truncated, skipped: outcome.failures.map((failure) => ({ image: failure.fileName, reason: failure.reason }))
      };
    }
  };

  return {
    refine_profile: {
      changesApp: false,
      async run(args) {
        requireImage();
        if (!Array.isArray(args.annotationIds) || !args.annotationIds.length) throw new AgentToolError("invalid_args", "annotationIds: 1 to 50 boxes to explain.");
        if (args.annotationIds.length > PROFILE_LIMIT) throw new AgentToolError("invalid_args", `At most ${PROFILE_LIMIT} boxes per call.`);
        return presetErrors(() => refine().profile(args.annotationIds as string[]));
      }
    },
    clean_out_of_bounds: cleanOutOfBounds,
    get_refine_settings: {
      changesApp: false,
      run: () => refine().settingsSummary()
    },
    run_refine: {
      changesApp: true,
      async run(args) {
        requireImage();
        const api = refine();
        const keep = optionalArg(args, "keepHandEdited", "boolean");
        const dryRun = optionalArg(args, "dryRun", "boolean") ?? false;
        const outcome = settled(await presetErrors(() => api.refine(scopeArg(args), { preset: presetArg(args), keepHandEdited: keep, dryRun })));
        if (!dryRun) return pagedOutcome(edited(outcome), args);
        // Before/after of the moved boxes on one sheet: capture_view with this id.
        const resultId = rememberRefineDryRun(state.session.currentImageFile?.name ?? "", outcome);
        return { ...pagedOutcome(outcome, args), ...(resultId ? { resultId } : {}) };
      }
    },
    run_reclass: {
      changesApp: true,
      async run(args) {
        requireImage();
        const api = refine();
        const keep = optionalArg(args, "keepHandEdited", "boolean");
        const dryRun = optionalArg(args, "dryRun", "boolean") ?? false;
        const outcome = settled(await presetErrors(() => api.reclass(scopeArg(args), { preset: presetArg(args), keepHandEdited: keep, dryRun })));
        return pagedOutcome(dryRun ? outcome : edited(outcome), args);
      }
    },
    review_queue: {
      changesApp: false,
      async run(args) {
        requireImage();
        const queue = refine().reviewQueue(modeArg(args));
        const page = listPage(queue.boxes, args, LISTED_BOXES);
        return { mode: queue.mode, total: page.total, offset: page.offset, truncated: page.truncated, boxes: page.items };
      }
    },
    approve: {
      changesApp: true,
      async run(args) {
        requireImage();
        const all = optionalArg(args, "all", "boolean") ?? false;
        if (!all && !Array.isArray(args.annotationIds)) throw new AgentToolError("invalid_args", "Give annotationIds or all: true.");
        return refine().approve(all ? "all" : (args.annotationIds as unknown[]).map(String), modeArg(args));
      }
    },
    review_folder: {
      changesApp: true,
      async run() {
        requireFolder();
        await deps.fileSystem.refreshReviewFindings({ all: true });
        const findings = [...state.session.reviewFindings].filter(([, finding]) => finding.issues.length > 0);
        const issuesByType: Record<string, number> = {};
        for (const [, finding] of findings) for (const issue of finding.issues) issuesByType[issue.type] = (issuesByType[issue.type] ?? 0) + 1;
        return {
          imagesChecked: state.session.imageFiles.length,
          imagesWithIssues: findings.length,
          issuesByType,
          images: findings.slice(0, LISTED_IMAGES).map(([name, finding]) => ({
            name,
            issues: finding.issues.map((issue) => ({ type: issue.type, severity: issue.severity, message: issue.message, boxIndexes: issue.rectIndexes }))
          })),
          truncated: findings.length > LISTED_IMAGES
        };
      }
    },
    set_review_status: {
      changesApp: true,
      async run(args) {
        requireFolder();
        const status = optionalArg(args, "status", "string");
        if (status !== "reviewed" && status !== "needs-review") throw new AgentToolError("invalid_args", "status must be reviewed or needs-review");
        const names = Array.isArray(args.images) ? args.images.map(String) : [state.session.currentImageFile?.name].filter((name): name is string => !!name);
        if (!names.length) throw new AgentToolError("no_image", "No image is shown; give images.");
        const missing = names.filter((name) => !state.session.imageFiles.some((file) => file.name === name));
        if (missing.length) throw new AgentToolError("not_found", `No image named ${missing.slice(0, 5).join(", ")} in the open folder.`);
        // Recorded as the agent's verdict, never as the person's: Studio has the person check a sample of these.
        const note = optionalArg(args, "note", "string");
        await deps.fileSystem.setAgentReviews(names.map((image) => ({ image, passed: status === "reviewed", ...(note ? { note } : {}) })), status);
        const images = state.session.reviewState.images;
        return { status, images: names, reviewedInFolder: state.session.imageFiles.filter((file) => images[file.name]?.status === "reviewed").length, imageCount: state.session.imageFiles.length };
      }
    },
    refine_folder: folderRun("edge"),
    reclass_folder: folderRun("reclass"),
    remap_classes: {
      changesApp: true,
      async run(args, context) {
        requireFolder();
        const folder = state.session.labelFolderHandle;
        if (!folder) throw new AgentToolError("no_folder", "The open folder has no label folder.");
        const rule = remapRule(args);
        const dryRun = optionalArg(args, "dryRun", "boolean") ?? true;
        const plan = await deps.fileSystem.previewClassRemap(folder as unknown as FileSystemDirectoryHandle, rule, context.signal);
        if (!plan || context.signal.aborted) throw new AgentToolError("cancelled", "Cancelled.");
        const summary = { changedBoxes: plan.changedCount, changes: plan.changes, imagesChanged: plan.edits.length, imagesChecked: plan.fileNames.length, skipped: plan.skipped };
        if (dryRun || !plan.changedCount) return { ...summary, applied: false };
        const allowed = await deps.confirm(`Change ${plan.changedCount.toLocaleString()} box class IDs in ${plan.edits.length} images of "${plan.folder.name}"?\n\nOriginal TXT files will be backed up. Current edits will be saved.`);
        if (!allowed) throw new AgentToolError("declined", "The person declined the class remap.");
        const backup = await deps.fileSystem.applyClassRemap(plan, context.signal);
        if (!backup) throw new AgentToolError("cancelled", "Stopped; no files changed.");
        deps.afterEdit();
        return { ...summary, applied: true, backupFolder: `${plan.folder.name}/${backup}`, saves: deps.fileSystem.detectionBatchSaves(plan.folder, plan.edits) };
      }
    }
  };
}

export function remapRule(args: Record<string, unknown>): ClassRemapRule {
  const offset = optionalArg(args, "offset", "number");
  if (Array.isArray(args.mapping)) {
    if (offset !== undefined) throw new AgentToolError("invalid_args", "Give mapping or offset, not both.");
    const mapping = args.mapping.map((row, index) => {
      const entry = (row ?? {}) as Record<string, unknown>;
      return { from: checkClassId(entry.from, `mapping[${index}].from`), to: checkClassId(entry.to, `mapping[${index}].to`) };
    });
    if (!mapping.length) throw new AgentToolError("invalid_args", "mapping needs at least one row.");
    if (new Set(mapping.map((row) => row.from)).size !== mapping.length) throw new AgentToolError("invalid_args", "A class appears twice in mapping.from.");
    return { mode: "mapping", mapping };
  }
  if (offset === undefined || !Number.isSafeInteger(offset)) throw new AgentToolError("invalid_args", "Give mapping [{from, to}] or a whole-number offset.");
  return { mode: "offset", offset };
}
