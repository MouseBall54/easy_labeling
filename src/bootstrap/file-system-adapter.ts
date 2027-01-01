import type { FileSystem, FileSystemDeps } from "../app/contracts.js";
import { isOperationCancelledError, throwIfOperationCancelled } from "../app/operation.js";
import type { AppState } from "../app/state.js";
import {
  AnnotationSaveError,
  createImageSessionService,
  type SaveLabelsResult,
  type ImageSessionService,
  type ImageSessionServiceState
} from "../features/images/image-session-service.js";
import {
  classFilePath,
  createNewClassFile,
  listClassFiles,
  locateClassFile,
  readClassNamesFromFileHandle,
  readClassFileRowsForEditor,
  validateAndSaveClassRowsToFileHandle,
  type ReadClassNamesResult
} from "../features/classes/class-file-service.js";
import { normalizeClassName, type ClassFileRow } from "../domain/class-files.js";
import type { DirectoryHandleLike, FileHandle, FileHandleLike } from "../types/files.js";
import type { RuntimeCanvasController } from "./canvas-controller-adapter.js";
import type { RuntimeOperationHandle, RuntimeUiManager } from "./ui-manager-adapter.js";
import { CREATE_NEW_CLASS_FILE_VALUE, createClassFileEditorRow } from "../ui/renderers.js";
import { setClassColorOverrides } from "../features/canvas/colors.js";
import { deriveHiddenLabelClassesForResetScope } from "../ui/filter-state.js";
import { createImageDecoder } from "../features/images/image-decoder.js";
import { detectionsToYolo, type Detection } from "../features/inference/yolo.js";
import { getCurrentDocumentStatus } from "../app/document-status.js";
import { annotationConflicts, annotationOutputPaths, annotationPathKey, assertAnnotationOutputUnshared } from "../domain/annotations/paths.js";
import { annotationOutput, outputPath } from "../features/images/annotation-storage.js";
import { createEmptyImageWorkflowStatus } from "../domain/annotations/contracts.js";
import { isNotFoundError, readFileText, readTextFileByName, writeTextFileByName } from "../platform/file-system-access.js";
import { getSubdirectoryHandle } from "../platform/file-system-access.js";
import { inspectDetectionLabels } from "../features/review/quality.js";
import { createReviewStateDocument, parseReviewStateDocument } from "../features/review/review-state.js";
import { drawSample, labelMark, personRecord } from "../features/review/agent-review.js";
import type { ReviewImageStatus } from "../features/review/types.js";
import type { ReviewFinding, ReviewSettings } from "../features/review/types.js";
import { errorText, getNativeBridge, NativeJobCancelledError } from "../platform/native-bridge.js";
import { createBundledSampleDirectory } from "../features/sample/sample-test-directory.js";
import {
  markDocumentSaveError,
  markDocumentSaved,
  markDocumentSaving,
  markImageDocumentsClean
} from "../app/document-status.js";
import { loadSegmentationToolPresetLibrary } from "../features/segmentation/preset-service.js";
import { AGENT_PRESET_FOLDER, getPresetSaveFolder, openProfilePresetFolder, presetFolderPath } from "../features/presets/profile-presets.js";
import { parseYoloRows, removeOutOfBoundsYoloRows } from "../domain/yolo/yolo.js";
import { remapYoloClassIds, type ClassRemapRule, type ClassRemapSummary } from "../domain/class-remap.js";

export interface LabelFileEdit { name: string; original: string | null; text: string }

const detectionFileName = (image: string): string => annotationOutputPaths("detection", image)[0]!;

function assertLabelEditsUnshared(files: readonly { name: string }[], edits: readonly LabelFileEdit[]): void {
  const conflicts = annotationConflicts(files, "detection");
  for (const edit of edits) assertAnnotationOutputUnshared(edit.name, conflicts.get(annotationPathKey(edit.name)) ?? []);
}

/**
 * Label files written at once in batch edits: on a NAS each file costs round trips, not bandwidth.
 * `window.easyLabelingWriteLanes` overrides it (1 = one at a time) for measurements.
 */
const labelWriteLanes = (windowRef: unknown): number => {
  const override = Number(Reflect.get(windowRef as object, "easyLabelingWriteLanes"));
  return Number.isInteger(override) && override > 0 ? override : 8;
};

/** Error prefix of label_files_commit when it could not put every file back (src-tauri/src/label_commit.rs). */
const LABEL_FILES_NOT_RESTORED = "Label files not restored: ";

/** The operation with "Step n/total · " before every detail it is given (multi-step batch edits). */
export const stepOperation = (operation: RuntimeOperationHandle, n: number, total: number): RuntimeOperationHandle => ({
  get signal() { return operation.signal; },
  update: (update) => operation.update(update.detail === undefined ? update : { ...update, detail: `Step ${n}/${total} · ${update.detail}` }),
  cancel: () => operation.cancel(),
  finish: () => operation.finish()
});

/**
 * Where a folder rewrite spent its time (ms). Reads and prepares run one image ahead, so `prepareMs` (their sum)
 * overlaps `transformMs`; `waitMs` is the part the loop still waited for. `batchImages` were done by the batch in `batchMs`.
 */
export interface LabelRewriteTimings { batchMs: number; batchImages: number; waitMs: number; prepareMs: number; transformMs: number; backupMs: number; writeMs: number; reloadMs: number; totalMs: number }

/**
 * Runs work over items, `limit` at a time. After the first failure no new item starts; the running ones
 * finish (so callers can roll back what they wrote), then that failure is thrown.
 */
export async function forEachLimited<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | null = null;
  const lane = async (): Promise<void> => {
    while (!failure && next < items.length) {
      const item = items[next++]!;
      try { await work(item); }
      catch (error) { failure ??= { error }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failure) throw (failure as { error: unknown }).error;
}

/** A label file a batch rewrote: its text before (null = no file) and after (null = unchanged). */
export interface LabelFileRewrite { original: string | null; text: string | null }
export interface DetectionLabelRewrite {
  total: number;
  changed: number;
  backupPath: string | null;
  failures: { fileName: string; reason: string; paths?: string[]; conflictingImages?: string[]; workflow?: "detection"; success?: false }[];
  timings: LabelRewriteTimings;
  saves?: DetectionBatchSave[];
  /** A dry run's edits (nothing was written); commitLabelFilePlan writes them after checking the files did not change. */
  plan?: LabelFilePlan;
}

/** Label file edits computed without writing, to write later exactly as previewed. */
export interface LabelFilePlan {
  folder: FileSystemDirectoryHandle;
  imageFolder: FileSystemDirectoryHandle | null;
  /** The full image filenames when computed: a changed list means a stale plan. */
  fileNames: string[];
  edits: LabelFileEdit[];
  backupPrefix: string;
}
export interface DetectionBatchSave {
  image: string;
  workflow: "detection";
  paths: string[];
  success: true;
  action: "written" | "written_empty";
  boxCount: number;
}

export interface InferenceSaveResult {
  folderName: string;
  imageCount: number;
  detectionCount: number;
  saves: DetectionBatchSave[];
  skipped: { image: string; workflow: "detection"; success: false; paths: string[]; conflictingImages: string[] }[];
}

export interface ClassRemapPlan extends ClassRemapSummary {
  folder: FileSystemDirectoryHandle;
  imageFolder: FileSystemDirectoryHandle | null;
  imageName: string | undefined;
  documentRevision: number | undefined;
  fileNames: string[];
  originals: { name: string; original: string | null }[];
  skipped: { image: string; workflow: "detection"; success: false; paths: string[]; conflictingImages: string[] }[];
  edits: LabelFileEdit[];
}

class LiveImageSessionState implements ImageSessionServiceState {
  constructor(private readonly appState: AppState) {}

  get imageFolderHandle() {
    return this.appState.session.imageFolderHandle as unknown as DirectoryHandleLike | null;
  }

  set imageFolderHandle(value) {
    this.appState.session.imageFolderHandle = value as unknown as FileSystemDirectoryHandle | null;
  }

  get labelFolderHandle() {
    return this.appState.session.labelFolderHandle as unknown as DirectoryHandleLike | null;
  }

  get segmentationLabelFolderHandle() {
    return this.appState.session.segmentationLabelFolderHandle as unknown as DirectoryHandleLike | null;
  }

  set segmentationLabelFolderHandle(value) {
    this.appState.session.segmentationLabelFolderHandle = value as unknown as FileSystemDirectoryHandle | null;
  }

  set labelFolderHandle(value) {
    this.appState.session.labelFolderHandle = value as unknown as FileSystemDirectoryHandle | null;
  }

  get imageFiles() {
    return this.appState.session.imageFiles as unknown as FileHandleLike[];
  }

  set imageFiles(value) {
    this.appState.session.imageFiles = value as unknown as FileSystemFileHandle[];
  }

  get imageWorkflowStatus() {
    return this.appState.session.imageWorkflowStatus;
  }

  set imageWorkflowStatus(value) {
    this.appState.session.imageWorkflowStatus = value;
  }

  get currentImageFile() {
    return this.appState.session.currentImageFile as unknown as FileHandleLike | null;
  }

  set currentImageFile(value) {
    this.appState.session.currentImageFile = value as unknown as FileSystemFileHandle | null;
  }

  get currentImage() {
    return this.appState.session.currentImage;
  }

  set currentImage(value) {
    this.appState.session.currentImage = value;
  }

  get currentLoadToken() {
    return this.appState.runtime.currentLoadToken;
  }

  set currentLoadToken(value) {
    this.appState.runtime.currentLoadToken = value;
  }

  get isAutoSaveEnabled() {
    return this.appState.view.isAutoSaveEnabled;
  }

  set isAutoSaveEnabled(value) {
    this.appState.view.isAutoSaveEnabled = value;
  }

  get workflow() {
    return this.appState.session.workflow;
  }

  set workflow(value) {
    this.appState.session.workflow = value;
  }

  get segmentationAnnotationType() {
    return this.appState.session.segmentationAnnotationType;
  }

  set segmentationAnnotationType(value) {
    this.appState.session.segmentationAnnotationType = value;
  }

  get segmentationSourceFormat() {
    return this.appState.session.segmentationSourceFormat;
  }

  set segmentationSourceFormat(value) {
    this.appState.session.segmentationSourceFormat = value;
  }

  get segmentationExportFormat() {
    return this.appState.session.segmentationExportFormat;
  }

  set segmentationExportFormat(value) {
    this.appState.session.segmentationExportFormat = value;
  }

  get classFiles() {
    return this.appState.session.classFiles as unknown as FileHandleLike[];
  }

  set classFiles(value) {
    this.appState.session.classFiles = value as unknown as FileSystemFileHandle[];
  }

  get classNames() {
    return this.appState.session.classNames;
  }

  set classNames(value) {
    this.appState.session.classNames = value;
  }

  get saveTimeout() {
    return this.appState.runtime.saveTimeout;
  }

  set saveTimeout(value) {
    this.appState.runtime.saveTimeout = value;
  }
}

export interface RuntimeFileSystem extends FileSystem {
  selectImageFolder(reportProgress?: WorkspaceLoadProgressReporter, selectedFolder?: Promise<FileSystemDirectoryHandle>): Promise<void>;
  refreshDataset(reportProgress?: WorkspaceLoadProgressReporter): Promise<void>;
  loadSampleTestData(reportProgress?: WorkspaceLoadProgressReporter): Promise<void>;
  selectLabelFolder(selectedFolder?: Promise<FileSystemDirectoryHandle>): Promise<void>;
  switchLabelFolder(index: number): Promise<void>;
  runDetectionInference(options: {
    allImages: boolean;
    modelName: string;
    classNames?: ReadonlyMap<string, string>;
    metadata?: Record<string, unknown>;
    infer(image: HTMLImageElement, signal?: AbortSignal): Promise<Detection[]>;
    onProgress?(current: number, total: number, imageName: string): void;
  }): Promise<InferenceSaveResult | null>;
  selectClassInfoFolder(selectedFolder?: Promise<FileSystemDirectoryHandle>): Promise<void>;
  loadDefaultClassInfo(): Promise<void>;
  /** Checks images never checked or changed since their check (every image with `all`); false when stopped. */
  refreshReviewFindings(options?: { all?: boolean }): Promise<boolean>;
  /** The person's Mark reviewed / Mark needs review. */
  setReviewImageStatus(imagePath: string, status: ReviewImageStatus): Promise<void>;
  /**
   * The agent's verdicts on images it labelled, as one batch: passed ones get a random sample for the person to
   * check. `status` is what readers without the agent fields see; folder runs leave it at needs-review.
   */
  setAgentReviews(verdicts: ReadonlyArray<{ image: string; passed: boolean; note?: string }>, status?: ReviewImageStatus): Promise<void>;
  updateReviewSettings(settings: ReviewSettings): Promise<void>;
  saveLabels(isAuto?: boolean): Promise<void>;
  saveLabelsWithResult(): Promise<SaveLabelsResult | undefined>;
  detectionBatchSaves(folder: FileSystemDirectoryHandle, edits: readonly LabelFileEdit[]): DetectionBatchSave[];
  removeOutOfBoundsLabels(folder: FileSystemDirectoryHandle): Promise<void>;
  /**
   * Rewrites every image's Detection label file in the active label folder: current edits are saved first,
   * transform gets each non-empty file (null = unchanged), the originals are backed up and the current image
   * reloads. Stopping writes nothing. Images whose prepare or transform throws are skipped and listed. Null when stopped.
   * `prepare` (an image decode, say) runs one image ahead, so slow reads (a NAS) overlap the previous transform.
   */
  rewriteDetectionLabels<P>(options: {
    title: string;
    backupPrefix: string;
    prepare(file: FileHandleLike): Promise<P>;
    transform(file: FileHandleLike, yolo: string, prepared: P): Promise<string | null>;
    /**
     * Rewrites many files at once before the loop (the desktop app's Rust run): an entry per image, null where
     * that image still needs prepare + transform. Null for all of them; a cancellation rejects.
     */
    batch?(files: readonly FileHandleLike[], labelNames: readonly string[], onProgress: (done: number) => void, signal: AbortSignal | undefined): Promise<ReadonlyArray<LabelFileRewrite | null> | null>;
    /** Only these images (indexes in the image list); every image when omitted. */
    only?: readonly number[];
    /** Compute the edits and return them as `plan` without backing up or writing anything. */
    dryRun?: boolean;
  }): Promise<DetectionLabelRewrite | null>;
  /**
   * Writes a dry run's edits (backup first, as rewriteDetectionLabels does) after saving current edits and checking
   * that the folder, the image list and every edited file are as they were when previewed. Null when stopped.
   */
  commitLabelFilePlan(plan: LabelFilePlan, signal?: AbortSignal): Promise<string | null>;
  /** A plan that writes these Detection label texts (per image), for commitLabelFilePlan; files already equal are left out. */
  planDetectionLabelWrites(texts: ReadonlyArray<{ image: string; text: string }>, backupPrefix: string): Promise<LabelFilePlan>;
  previewClassRemap(folder: FileSystemDirectoryHandle, rule: ClassRemapRule, signal?: AbortSignal): Promise<ClassRemapPlan | null>;
  applyClassRemap(plan: ClassRemapPlan, signal?: AbortSignal): Promise<string | null>;
  navigateImage(direction: number): Promise<void>;
  loadImage(fileHandle: FileHandleLike): Promise<void>;
  decodeImageForAutomation(fileHandle: FileHandleLike): Promise<HTMLImageElement>;
  readDetectionLabels(imageFileName: string): Promise<string>;
  readSegmentationLabels(imageFileName: string, width: number, height: number): Promise<import("../features/segmentation/types.js").SegmentationDocumentSnapshot | null>;
  writeDetectionLabels(imageFileName: string, yoloData: string): Promise<void>;
  loadClassNamesFromFile(fileHandle: FileHandleLike): Promise<void>;
  setClassColor(classId: string, color: string): Promise<void>;
  showClassFileContent(): Promise<void>;
  saveClassFileContent(): Promise<void>;
  addNewClassRow(): void;
  createNewClassFile(): Promise<boolean>;
  /** For agents: a new class file (in the profile Class Info folder, its Agent subfolder), selected. */
  createClassFile(name: string, content: string): Promise<FileHandleLike | null>;
  deleteSelectedClassFile(): Promise<boolean>;
  /**
   * Rereads the class folder's file list (after files moved in the folder manager), keeping the chosen file;
   * `moved` (a file or folder path and where it went) lets the choice follow a moved file.
   */
  /** Rereads the class files; `moves` (files or folders now elsewhere) let the chosen file follow its move. */
  refreshClassFiles(moves?: ReadonlyArray<{ from: string; to: string }>): Promise<void>;
  readonly imageSessionService: ImageSessionService;
}

export type WorkspaceLoadStep = "dataset" | "labels" | "images" | "classes";
export type WorkspaceLoadStepState = "loading" | "ready" | "warning";
export type WorkspaceLoadProgressReporter = (
  step: WorkspaceLoadStep,
  state: WorkspaceLoadStepState,
  detail: string
) => void;

interface FileSystemWindowRuntime {
  showDirectoryPicker?: (options?: DirectoryPickerOptions) => Promise<FileSystemDirectoryHandle>;
  getEasyLabelingSampleDirectory?: (signal?: AbortSignal) => Promise<FileSystemDirectoryHandle>;
  getEasyLabelingProfileDirectory?: (kind: EasyLabelingProfileDirectoryKind) => Promise<FileSystemDirectoryHandle>;
  clearTimeout: typeof window.clearTimeout;
  URL: Pick<typeof URL, "createObjectURL" | "revokeObjectURL">;
  dispatchEvent?: (event: Event) => boolean;
  addEventListener?: Window["addEventListener"];
  removeEventListener?: Window["removeEventListener"];
  confirm?: (message?: string) => boolean;
}

export function createFileSystemAdapter(input: {
  state: AppState;
  windowRef: FileSystemWindowRuntime;
  tiffRef: unknown;
}): RuntimeFileSystem {
  setClassColorOverrides(input.state.session.classColors);
  let connectedDeps: FileSystemDeps | null = null;
  let pendingLoadedYolo: string | null = null;
  let pendingLoadedSegmentationSnapshot: import("../features/segmentation/types.js").SegmentationDocumentSnapshot | null = null;
  let operationChain: Promise<void> = Promise.resolve();
  // Review findings follow label changes image by image: writers queue the images they changed, opening a
  // folder queues every image, and the Review task queues images whose label or image file changed since
  // their last check (file stamps). One run at a time checks only the queued images.
  let reviewGeneration = 0;
  let reviewSource: { reviewFolder: unknown; labelFolder: unknown } | null = null;
  const reviewQueue = new Set<string>();
  const reviewStamps = new Map<string, string>();
  // Findings set outside a run (the open image after a save) win over a run that started before them.
  const reviewUpdatedAt = new Map<string, number>();
  let reviewEpoch = 0;
  let reviewStateChanged = false;
  let reviewRun: Promise<boolean> | null = null;
  let reviewRunShown = false;
  // Label rows per .txt file read by the checks (TS path), so filling the image list's counts reads no file twice.
  const reviewRowCounts = new Map<string, number>();
  // The count after a run; a switch to another source stops it, so old counts never land on the new source.
  let reviewCountAbort: AbortController | null = null;
  // Findings of label sources switched away from (this image folder only): switching back rechecks changed files only.
  const reviewCache = new Map<unknown, { reviewFolder: unknown; settings: string; findings: Map<string, ReviewFinding>; stamps: Map<string, string> }>();
  let reviewCacheImageFolder: unknown = null;

  const captureSessionSnapshot = () => ({
    imageFolderHandle: input.state.session.imageFolderHandle,
    labelFolderHandle: input.state.session.labelFolderHandle,
    labelFolders: [...input.state.session.labelFolders],
    segmentationLabelFolderHandle: input.state.session.segmentationLabelFolderHandle,
    segmentationLabelFolders: [...(input.state.session.segmentationLabelFolders ?? [])],
    segmentationSourceFormat: input.state.session.segmentationSourceFormat,
    classInfoFolderHandle: input.state.session.classInfoFolderHandle,
    imageFiles: [...input.state.session.imageFiles],
    classFiles: [...input.state.session.classFiles],
    selectedClassFile: input.state.session.selectedClassFile,
    imageWorkflowStatus: new Map([...input.state.session.imageWorkflowStatus].map(([name, status]) => [name, {
      detection: { ...status.detection },
      segmentation: { ...status.segmentation }
    }])),
    currentImageFile: input.state.session.currentImageFile,
    currentImage: input.state.session.currentImage,
    classNames: new Map(input.state.session.classNames),
    classColors: new Map(input.state.session.classColors),
    reviewState: structuredClone(input.state.session.reviewState ?? createReviewStateDocument()),
    reviewFindings: new Map(input.state.session.reviewFindings ?? []),
    documentStatusByImage: new Map(input.state.session.documentStatusByImage ?? []),
    segmentationToolPresets: structuredClone(input.state.session.segmentationToolPresets),
    hiddenLabelClasses: new Set(input.state.view.hiddenLabelClasses)
  });

  const restoreSessionSnapshot = (snapshot: ReturnType<typeof captureSessionSnapshot>): void => {
    input.state.runtime.currentLoadToken += 1;
    input.state.session.imageFolderHandle = snapshot.imageFolderHandle;
    input.state.session.labelFolderHandle = snapshot.labelFolderHandle;
    input.state.session.labelFolders = snapshot.labelFolders;
    input.state.session.segmentationLabelFolderHandle = snapshot.segmentationLabelFolderHandle;
    input.state.session.segmentationLabelFolders = snapshot.segmentationLabelFolders;
    input.state.session.segmentationSourceFormat = snapshot.segmentationSourceFormat;
    input.state.session.classInfoFolderHandle = snapshot.classInfoFolderHandle;
    input.state.session.imageFiles = snapshot.imageFiles;
    input.state.session.classFiles = snapshot.classFiles;
    input.state.session.selectedClassFile = snapshot.selectedClassFile;
    input.state.session.imageWorkflowStatus = snapshot.imageWorkflowStatus;
    input.state.session.currentImageFile = snapshot.currentImageFile;
    input.state.session.currentImage = snapshot.currentImage;
    input.state.session.classNames = snapshot.classNames;
    input.state.session.classColors = snapshot.classColors;
    setClassColorOverrides(snapshot.classColors);
    input.state.session.reviewState = snapshot.reviewState;
    input.state.session.reviewFindings = snapshot.reviewFindings;
    input.state.session.documentStatusByImage = snapshot.documentStatusByImage;
    input.state.session.segmentationToolPresets = snapshot.segmentationToolPresets;
    input.state.view.hiddenLabelClasses = snapshot.hiddenLabelClasses;
    pendingLoadedYolo = null;
    pendingLoadedSegmentationSnapshot = null;
    // Restored findings keep no stamps: the next Review rechecks them without reopening reviewed images.
    resetReviewTracking();

    if (connectedDeps) {
      const uiManager = connectedDeps.uiManager as RuntimeUiManager;
      uiManager.updateCurrentImageName();
      (connectedDeps.canvasController as RuntimeCanvasController).refreshClassColors?.();
      uiManager.updateLabelFolderButton(Boolean(input.state.session.labelFolderHandle));
      uiManager.renderClassFileSelect();
      uiManager.renderImageList();
      uiManager.updateLabelList();
    }
  };

  const enqueueOperation = async (operation: () => Promise<void>): Promise<void> => {
    reviewCountAbort?.abort(); // background label reads wait for the operation; the drain counts again afterwards
    operationChain = operationChain.then(operation, operation);
    await operationChain;
  };

  const runTrackedOperation = async (
    options: { title: string; detail: string; stoppedMessage: string; signal?: AbortSignal },
    task: (operation: RuntimeOperationHandle | null) => Promise<void>
  ): Promise<void> => {
    const uiManager = connectedDeps ? (connectedDeps.uiManager as RuntimeUiManager) : null;
    const snapshot = captureSessionSnapshot();
    const operation = uiManager?.beginOperation({
      title: options.title,
      detail: options.detail,
      cancellable: true,
      blockCanvas: true
    }) ?? null;
    const invalidatePendingLoad = (): void => {
      input.state.runtime.currentLoadToken += 1;
    };
    operation?.signal.addEventListener("abort", invalidatePendingLoad, { once: true });
    const stop = () => operation?.cancel();
    options.signal?.addEventListener("abort", stop, { once: true });
    if (options.signal?.aborted) stop();

    try {
      throwIfOperationCancelled(options.signal);
      await task(operation);
      throwIfOperationCancelled(operation?.signal);
    } catch (error: unknown) {
      restoreSessionSnapshot(snapshot);
      if (!operation?.signal.aborted || error instanceof AggregateError) {
        throw error;
      }
      uiManager?.notify(options.stoppedMessage);
    } finally {
      options.signal?.removeEventListener("abort", stop);
      operation?.signal.removeEventListener("abort", invalidatePendingLoad);
      operation?.finish();
    }
  };

  const decodeImage = createImageDecoder({
    tiffRef: input.tiffRef,
    urlRuntime: input.windowRef.URL
  });

  // Desktop app: the image after the one on screen, decoded in the background so "next" finds it ready
  // (native TIFFs also stay resident in Rust next to the current one). Used once, for that same handle.
  let prefetched: { fileHandle: FileHandleLike; image: Promise<HTMLImageElement>; modified: Promise<number | null> } | null = null;
  // The file's modification time (null when unknown), to tell whether a prefetched decode is still current.
  const modifiedAt = (fileHandle: FileHandleLike): Promise<number | null> => {
    const native = getNativeBridge("prefetch");
    const path = native?.pathOf(fileHandle);
    return native && path ? native.invoke<number>("fs_mtime", { path }).catch(() => null) : Promise.resolve(null);
  };
  const decodeForSession = async (fileHandle: FileHandleLike): Promise<HTMLImageElement> => {
    const ahead = prefetched?.fileHandle === fileHandle ? prefetched : null;
    prefetched = null;
    if (!ahead) return decodeImage(fileHandle);
    // A file changed on disk since it was decoded ahead is decoded again.
    const [before, now] = await Promise.all([ahead.modified, modifiedAt(fileHandle)]);
    if (before === null || before !== now) return decodeImage(fileHandle);
    return ahead.image.catch(() => decodeImage(fileHandle));
  };
  const prefetchNextImage = (): void => {
    if (!getNativeBridge("prefetch")) return;
    const { imageFiles, currentImageFile } = input.state.session;
    const index = currentImageFile ? imageFiles.findIndex((file) => file === currentImageFile) : -1;
    const next = index >= 0 ? imageFiles[index + 1] as unknown as FileHandleLike | undefined : undefined;
    if (!next || prefetched?.fileHandle === next) return;
    const modified = modifiedAt(next);
    const image = decodeImage(next);
    // A failed decode is retried when the image is opened.
    image.catch(() => undefined);
    prefetched = { fileHandle: next, image, modified };
  };

  const imageDimensions = new WeakMap<FileHandleLike, { size: number; lastModified: number; width: number; height: number }>();
  const readImageDimensions = async (fileHandle: FileHandleLike): Promise<{ width: number; height: number }> => {
    const file = await fileHandle.getFile();
    const cached = imageDimensions.get(fileHandle);
    if (cached && cached.size === file.size && cached.lastModified === file.lastModified) return cached;
    // TIFFs keep their own handle, so the desktop app can decode them natively from its path.
    const image = await decodeImage(/\.(tif|tiff)$/i.test(fileHandle.name) ? fileHandle : {
      kind: "file",
      name: fileHandle.name,
      getFile: async () => file,
      createWritable: () => fileHandle.createWritable()
    });
    const dimensions = { width: image.naturalWidth || image.width, height: image.naturalHeight || image.height };
    if (typeof file.size === "number" && typeof file.lastModified === "number") {
      imageDimensions.set(fileHandle, { size: file.size, lastModified: file.lastModified, ...dimensions });
    }
    return dimensions;
  };

  const applyCurrentImageToCanvas = (labelsOnly = false): void => {
    if (!connectedDeps) {
      return;
    }

    const canvasController = connectedDeps.canvasController as RuntimeCanvasController;
    const uiManager = connectedDeps.uiManager as RuntimeUiManager;
    const currentImage = input.state.session.currentImage;

    if (!(currentImage instanceof HTMLImageElement)) {
      return;
    }
    // Every path that shows an image (open, next/prev, refresh) comes here: decode the next one once this is on screen.
    setTimeout(prefetchNextImage, 0);

    canvasController.loadImageSession({
      image: currentImage,
      detectionYolo: pendingLoadedYolo ?? "",
      segmentationSnapshot: pendingLoadedSegmentationSnapshot,
      labelsOnly
    });
    pendingLoadedYolo = null;
    pendingLoadedSegmentationSnapshot = null;
    const currentImageName = input.state.session.currentImageFile?.name;
    if (currentImageName) {
      markImageDocumentsClean(input.state, currentImageName);
    }
    uiManager.updateCurrentImageName();
    uiManager.updateZoomDisplay(canvasController.raw.canvas.getZoom());
    if (uiManager.setWorkflow) uiManager.setWorkflow(input.state.session.workflow);
    else { uiManager.renderImageList(); uiManager.updateLabelList(); }
    input.windowRef.dispatchEvent?.(new CustomEvent("easy-labeling:history-reset"));
    input.windowRef.dispatchEvent?.(new CustomEvent("easy-labeling:document-status-change"));
  };

  const syncAfterImageLoad = async (
    fileHandle: FileHandleLike,
    operation: RuntimeOperationHandle | null = null
  ): Promise<void> => {
    if (!connectedDeps) {
      return;
    }

    pendingLoadedYolo = null;
    pendingLoadedSegmentationSnapshot = null;
    operation?.update({ detail: `Decoding ${fileHandle.name} and loading labels` });
    await imageSessionService.loadImageAndLabels(fileHandle);
    await refreshCurrentReviewFinding(pendingLoadedYolo ?? "");
    throwIfOperationCancelled(operation?.signal);
    applyCurrentImageToCanvas();
    input.windowRef.dispatchEvent?.(new Event("easy-labeling:image-change"));
  };

  /** The folder the class file list comes from: the Class Info folder, else the workflow's label folder. */
  const currentClassFolder = (): DirectoryHandleLike | null => {
    const session = input.state.session;
    const annotationFolder = session.workflow === "segmentation" && session.segmentationLabelFolderHandle !== session.imageFolderHandle
      ? session.segmentationLabelFolderHandle ?? session.labelFolderHandle : session.labelFolderHandle;
    return (session.classInfoFolderHandle ?? annotationFolder) as DirectoryHandleLike | null;
  };

  /** Where a new class file goes: the save folder when `folder` is the profile's Class Info folder, else `folder` itself. */
  const classSaveFolder = async (folder: DirectoryHandleLike, folderOverride?: string): Promise<{ folder: DirectoryHandleLike; prefix: string }> => {
    const saveFolder = presetFolderPath(folderOverride ?? getPresetSaveFolder(input.windowRef, "class-info"));
    const profile = saveFolder ? await input.windowRef.getEasyLabelingProfileDirectory?.("class-info") : null;
    const same = (folder as unknown as { isSameEntry?(other: unknown): Promise<boolean> }).isSameEntry;
    const isProfile = Boolean(profile) && ((profile as unknown) === folder || (same ? await same.call(folder, profile) : false));
    if (!isProfile) return { folder, prefix: "" };
    let target = folder;
    for (const part of saveFolder.split("/")) target = await target.getDirectoryHandle(part, { create: true });
    return { folder: target, prefix: `${saveFolder}/` };
  };

  const createAndSelectClassFile = async (
    target: { folder: DirectoryHandleLike; prefix: string }, name: string, content?: string
  ): Promise<FileHandleLike | null> => {
    const { fileHandle } = await createNewClassFile(target.folder, name, target.prefix, content);
    if (!fileHandle) return null;
    input.state.session.classFiles = [...input.state.session.classFiles, fileHandle as FileHandle];
    await loadClassNamesIntoState(fileHandle as FileHandle, input.state);
    if (connectedDeps) {
      const uiManager = connectedDeps.uiManager as RuntimeUiManager;
      (connectedDeps.canvasController as RuntimeCanvasController).refreshClassColors?.();
      uiManager.renderClassFileSelect();
      uiManager.updateLabelList();
    }
    return fileHandle;
  };

  const refreshClassFileStateFromAvailableFolder = async (
    operation: RuntimeOperationHandle | null = null,
    refreshCanvas = true,
    moves: ReadonlyArray<{ from: string; to: string }> = []
  ): Promise<void> => {
    const classFolder = currentClassFolder();
    const previousPath = input.state.session.selectedClassFile ? classFilePath(input.state.session.selectedClassFile) : null;
    const moved = previousPath ? moves.find((move) => previousPath === move.from || previousPath.startsWith(`${move.from}/`)) : undefined;
    const previousSelectionName = previousPath && moved ? moved.to + previousPath.slice(moved.from.length) : previousPath;

    if (!classFolder) {
      input.state.session.classFiles = [];
      input.state.session.selectedClassFile = null;
      input.state.session.classNames = new Map<string, string>();
      input.state.session.classColors = new Map();
      setClassColorOverrides(input.state.session.classColors);
      if (connectedDeps) {
        const uiManager = connectedDeps.uiManager as RuntimeUiManager;
        if (refreshCanvas) (connectedDeps.canvasController as RuntimeCanvasController).refreshClassColors?.();
        uiManager.renderClassFileSelect();
        if (refreshCanvas) uiManager.updateLabelList();
      }
      return;
    }

    operation?.update({ detail: "Reading class information" });
    const files = await listClassFiles(classFolder) as FileHandle[];
    throwIfOperationCancelled(operation?.signal);
    input.state.session.classFiles = files;

    const selectedFile =
      files.find((file) => classFilePath(file) === previousSelectionName) ??
      // The files next to each other in the folder itself come before those in its subfolders.
      [...files].sort((left, right) => classFilePath(left).split("/").length - classFilePath(right).split("/").length)[0] ??
      null;

    if (selectedFile) {
      await loadClassNamesIntoState(selectedFile, input.state);
      throwIfOperationCancelled(operation?.signal);
    } else {
      input.state.session.selectedClassFile = null;
      input.state.session.classNames = new Map<string, string>();
      input.state.session.classColors = new Map();
      setClassColorOverrides(input.state.session.classColors);
    }

    if (connectedDeps) {
      const uiManager = connectedDeps.uiManager as RuntimeUiManager;
      if (refreshCanvas) (connectedDeps.canvasController as RuntimeCanvasController).refreshClassColors?.();
      uiManager.renderClassFileSelect();
      if (refreshCanvas) uiManager.updateLabelList();
    }
  };

  const imageSessionService = createImageSessionService(new LiveImageSessionState(input.state), {
    decodeImage: async ({ fileHandle }) => decodeForSession(fileHandle),
    readCurrentLabelsAsYolo: () => {
      if (!connectedDeps) {
        return "";
      }
      return (connectedDeps.canvasController as RuntimeCanvasController).raw.getLabelsAsYolo();
    },
    readCurrentSegmentationSnapshot: () => {
      if (!connectedDeps) {
        return null;
      }
      return (connectedDeps.canvasController as RuntimeCanvasController).raw.getSegmentationDocumentSnapshot?.() ?? null;
    },
    applyLoadedYolo: async (yoloData) => {
      if (!connectedDeps) {
        return;
      }
      pendingLoadedYolo = yoloData;
    },
    applyLoadedSegmentationSnapshot: async (snapshot) => {
      if (!connectedDeps) {
        return;
      }
      pendingLoadedSegmentationSnapshot = snapshot;
    },
    clearPendingSaveTimeout: (timeout) => {
      if (timeout) {
        input.windowRef.clearTimeout(timeout);
      }
    },
    hasUnsavedChanges: () => {
      const status = getCurrentDocumentStatus(input.state);
      return status !== null && status.revision !== status.savedRevision;
    },
    shouldCreateMissingLabelFolder: async () => {
      if (!connectedDeps) {
        throw new Error("The UI is not ready to confirm label folder creation.");
      }
      return (connectedDeps.uiManager as RuntimeUiManager).confirmMissingLabelFolderCreation();
    }
  });

  const getReviewFolder = (): DirectoryHandleLike | null => {
    // Keep existing review records for the default source; other label sets have their own records.
    const session = input.state.session;
    return (session.labelFolderHandle === session.labelFolders[0]
      ? session.imageFolderHandle : session.labelFolderHandle ?? session.imageFolderHandle) as unknown as DirectoryHandleLike | null;
  };

  /**
   * Desktop app: backs up and writes the edits in one Rust call (crates/el-core/src/label_commit.rs), the files
   * the same as the TS loop below writes them. Null when there is no native side or the call failed with nothing
   * changed (Rust put the files back and removed its backup), so the TS loop runs; a stop rejects, and so does
   * a failure Rust could not undo (its originals stay in the backup folder).
   */
  const commitLabelEditsNatively = async (
    folder: FileSystemDirectoryHandle, backupPath: string, createdFiles: string[], edits: LabelFileEdit[],
    signal: AbortSignal | undefined, onProgress: (done: number) => void
  ): Promise<{ backupMs: number; writeMs: number } | null> => {
    const native = getNativeBridge("label-commit");
    const folderPath = native?.pathOf(folder);
    if (!native || !folderPath || !edits.length) return null;
    try {
      return await native.runJob<{ backupMs: number; writeMs: number }>("label_files_commit", (jobId) => ({
        request: { jobId, folder: folderPath, backupDir: backupPath, createdJson: createdFiles.length ? JSON.stringify(createdFiles) : null, edits }
      }), { signal, onProgress: (done) => onProgress(done), pollMs: 100 });
    } catch (error) {
      if (signal?.aborted || error instanceof NativeJobCancelledError) throw error;
      const message = errorText(error);
      if (message.startsWith(LABEL_FILES_NOT_RESTORED)) throw new Error(`Label update could not restore all files. Originals are in ${folder.name}/${backupPath}. ${message}`);
      console.warn("Native label update failed with nothing changed; writing on the TS path.", error);
      return null;
    }
  };

  /** Phase times of commitLabelFileEdits, filled when the caller passes an object. */
  type CommitTimings = Pick<LabelRewriteTimings, "backupMs" | "writeMs" | "reloadMs">;
  /**
   * Backs up, writes, then reloads: three steps shown as "Step n/total · ..." in the operation detail, the bar
   * showing progress inside the step. `steps.first` is the backup's number when the caller ran steps before.
   */
  const commitLabelFileEdits = async (
    folder: FileSystemDirectoryHandle, edits: LabelFileEdit[], prefix: string, operation: RuntimeOperationHandle | null,
    { timings, steps = { first: 1, total: 3 } }: { timings?: CommitTimings; steps?: { first: number; total: number } } = {}
  ): Promise<string> => {
    assertLabelEditsUnshared(input.state.session.imageFiles, edits);
    const lanes = labelWriteLanes(input.windowRef);
    const step = (offset: number) => operation && stepOperation(operation, steps.first + offset, steps.total);
    const backupStep = step(0);
    const writeStep = step(1);
    const reloadStep = step(2);
    let mark = performance.now();
    const lap = (key: keyof CommitTimings): void => {
      const now = performance.now();
      if (timings) timings[key] = Math.round(now - mark);
      mark = now;
    };
    const directory = folder as unknown as DirectoryHandleLike;
    const backupPath = `.easy-labeling/${prefix}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    const createdFiles = edits.filter((edit) => edit.original === null).map((edit) => edit.name);
    const originals = edits.filter((edit) => edit.original !== null);
    backupStep?.update({ detail: "Backing up originals", current: 0, total: originals.length });
    // Desktop app: one Rust call backs up and writes, and puts the files back itself on a failure or a stop.
    const native = await commitLabelEditsNatively(folder, backupPath, createdFiles, edits, operation?.signal, (done) => {
      if (done <= originals.length) backupStep?.update({ current: done });
      else writeStep?.update({ detail: "Writing label files", current: done - originals.length, total: edits.length });
    });
    if (native) {
      if (timings) Object.assign(timings, native);
      mark = performance.now();
    } else {
      const metadata = await getSubdirectoryHandle(directory, ".easy-labeling", { create: true });
      const backup = await getSubdirectoryHandle(metadata, backupPath.split("/")[1]!, { create: true });
      if (createdFiles.length) await writeTextFileByName(backup, "created-labels.json", JSON.stringify(createdFiles));
      let backedUp = 0;
      await forEachLimited(originals, lanes, async (edit) => {
        throwIfOperationCancelled(operation?.signal);
        await writeTextFileByName(backup, edit.name, edit.original!);
        backupStep?.update({ detail: `Backing up originals · ${edit.name}`, current: ++backedUp, total: originals.length });
      });
      lap("backupMs");
    }
    const written: LabelFileEdit[] = [];
    try {
      if (native) written.push(...edits); // a failed reload below puts them back
      else {
        let updated = 0;
        writeStep?.update({ detail: "Writing label files", current: 0, total: edits.length });
        await forEachLimited(edits, lanes, async (edit) => {
          throwIfOperationCancelled(operation?.signal);
          written.push(edit);
          await writeTextFileByName(directory, edit.name, edit.text);
          writeStep?.update({ detail: `Writing label files · ${edit.name}`, current: ++updated, total: edits.length });
        });
        lap("writeMs");
      }
      throwIfOperationCancelled(operation?.signal);
      // No count here: the bar restarts at 0 so a full bar never sits on the reload.
      reloadStep?.update({ detail: "Reloading labels", current: 0, total: 1 });
      await activateLabelFolder(folder, reloadStep);
      lap("reloadMs");
      throwIfOperationCancelled(operation?.signal);
      const edited = new Set(edits.map((edit) => edit.name));
      queueReview(input.state.session.imageFiles.filter((file) => edited.has(detectionFileName(file.name))).map((file) => file.name), true);
    } catch (error) {
      const failures: unknown[] = [];
      for (const edit of written) {
        try {
          if (edit.original === null) {
            try { await folder.removeEntry(edit.name); }
            catch (restoreError) { if (!isNotFoundError(restoreError)) throw restoreError; }
          }
          else await writeTextFileByName(directory, edit.name, edit.original);
        } catch (restoreError) { failures.push(restoreError); }
      }
      if (failures.length) throw new AggregateError([error, ...failures], `Label update could not restore all files. Originals are in ${folder.name}/${backupPath}.`);
      throw error;
    }
    return backupPath;
  };

  let automationFiles: readonly { name: string }[] | undefined;
  let automationConflicts = new Map<string, string[]>();
  const pathOf = (handle: unknown): string | null => globalThis.window?.easyLabelingNative?.pathOf?.(handle) ?? null;
  const detectionSave = (folder: FileSystemDirectoryHandle, image: string, text: string): DetectionBatchSave => ({
    image, workflow: "detection", paths: [outputPath(folder, detectionFileName(image), pathOf)], success: true,
    action: text.trim() ? "written" : "written_empty", boxCount: parseYoloRows(text, 1, 1).length
  });
  const detectionBatchSaves = (folder: FileSystemDirectoryHandle, edits: readonly LabelFileEdit[]): DetectionBatchSave[] => {
    const images = new Map(input.state.session.imageFiles.map(({ name }) => [detectionFileName(name), name]));
    return edits.map(({ name, text }) => detectionSave(folder, images.get(name)!, text));
  };

  const saveCurrentLabels = async (isAuto: boolean, details: boolean): Promise<SaveLabelsResult | undefined> => {
    let outcome: SaveLabelsResult | undefined;
    await enqueueOperation(async () => {
      const imageName = input.state.session.currentImageFile?.name;
      const workflow = input.state.session.workflow;
      if (!imageName) {
        return;
      }
      const revision = markDocumentSaving(input.state, imageName, workflow, isAuto).revision;
      input.windowRef.dispatchEvent?.(new Event("easy-labeling:document-status-change"));
      try {
        const result = await imageSessionService.saveLabels(isAuto, details);
        if (!result.saved) {
          const message = workflow === "detection"
            ? "Connect a label folder before saving Detection labels."
            : "Load an image before saving a Segmentation mask.";
          if (result.output) throw new AnnotationSaveError(result.output, [], message);
          throw new Error(message);
        }
        outcome = result;
        markDocumentSaved(input.state, imageName, workflow, { wasAutoSaved: isAuto, revision });
        if (workflow === "detection") {
          await refreshCurrentReviewFinding().catch((error: unknown) => console.warn("Review refresh after save failed", error));
        }
        if (connectedDeps) {
          const uiManager = connectedDeps.uiManager as RuntimeUiManager;
          uiManager.renderImageList();
        }
      } catch (error: unknown) {
        markDocumentSaveError(input.state, imageName, workflow, error);
        throw error;
      } finally {
        input.windowRef.dispatchEvent?.(new Event("easy-labeling:document-status-change"));
      }
    });
    return outcome;
  };

  const saveBeforeLabelSwitch = async (): Promise<void> => {
    if (input.state.runtime.saveTimeout) input.windowRef.clearTimeout(input.state.runtime.saveTimeout);
    input.state.runtime.saveTimeout = null;
    const status = getCurrentDocumentStatus(input.state);
    if (!input.state.session.currentImageFile || !status || status.revision === status.savedRevision) return;
    const revision = status.revision;
    const saved = await imageSessionService.saveLabels(false);
    if (!saved.saved || !saved.output) throw new Error("Save the current labels to a label folder before switching sources.");
    const { image, workflow } = saved.output;
    markDocumentSaved(input.state, image, workflow, { wasAutoSaved: false, revision });
    if (status.revision !== revision) throw new Error("The current annotation changed while saving. Retry the folder operation.");
  };

  const activateLabelFolder = async (folder: FileSystemDirectoryHandle, operation: RuntimeOperationHandle | null): Promise<void> => {
    const snapshot = captureSessionSnapshot();
    try {
      const sources = input.state.session.workflow === "segmentation"
        ? (input.state.session.segmentationLabelFolders ??= []) : input.state.session.labelFolders;
      for (const source of sources) {
        if (source === folder || (typeof source.isSameEntry === "function" && await source.isSameEntry(folder))) {
          folder = source;
          break;
        }
      }
      if (!sources.includes(folder)) sources.push(folder);
      if (input.state.session.workflow === "segmentation") {
        input.state.session.segmentationLabelFolderHandle = folder;
        input.state.session.segmentationSourceFormat = "auto";
      } else input.state.session.labelFolderHandle = folder;
      operation?.update({ detail: `Loading ${folder.name}` });
      input.state.session.imageWorkflowStatus = new Map();
      await loadReviewState();
      await refreshClassFileStateFromAvailableFolder(operation, false);
      throwIfOperationCancelled(operation?.signal);
      if (input.state.session.currentImageFile) {
        pendingLoadedYolo = null;
        pendingLoadedSegmentationSnapshot = null;
        // Reload labels without image navigation's autosave, which would write the old canvas into the new source.
        await imageSessionService.loadLabels(input.state.session.currentImageFile.name, input.state.runtime.currentLoadToken);
        await refreshCurrentReviewFinding(pendingLoadedYolo ?? "");
        throwIfOperationCancelled(operation?.signal);
        const canvasController = connectedDeps?.canvasController as RuntimeCanvasController | undefined;
        const viewport = canvasController ? [...canvasController.raw.canvas.viewportTransform] as [number, number, number, number, number, number] : null;
        applyCurrentImageToCanvas(true);
        if (viewport && canvasController) {
          canvasController.raw.canvas.setViewportTransform(viewport);
          canvasController.raw.canvas.requestRenderAll();
          (connectedDeps?.uiManager as RuntimeUiManager).updateZoomDisplay(canvasController.raw.canvas.getZoom());
        }
      }
      (connectedDeps?.uiManager as RuntimeUiManager | undefined)?.updateLabelFolderButton(true);
      input.windowRef.dispatchEvent?.(new Event("easy-labeling:label-source-change"));
    } catch (error) {
      restoreSessionSnapshot(snapshot);
      throw error;
    }
  };

  function resetReviewTracking(): void {
    reviewGeneration += 1;
    reviewQueue.clear();
    reviewStamps.clear();
    reviewUpdatedAt.clear();
    reviewRowCounts.clear();
    reviewCountAbort?.abort();
    reviewSource = { reviewFolder: getReviewFolder(), labelFolder: input.state.session.labelFolderHandle };
  }

  /**
   * Reloads review-state.json. A new review or label folder brings back that source's findings from earlier
   * in this image folder (rechecking changed files), or checks every image in the background.
   */
  const loadReviewState = async (): Promise<void> => {
    const imageFolder = getReviewFolder();
    const sameSource = reviewSource?.reviewFolder === imageFolder && reviewSource.labelFolder === input.state.session.labelFolderHandle;
    if (reviewStateChanged) {
      // Statuses reopened by a batch write still belong to the source being left.
      reviewStateChanged = false;
      await persistReviewState((sameSource ? imageFolder : reviewSource?.reviewFolder) as DirectoryHandleLike | null);
    }
    const { session } = input.state;
    if (!sameSource) {
      if (reviewCacheImageFolder !== session.imageFolderHandle) {
        reviewCache.clear();
        reviewCacheImageFolder = session.imageFolderHandle;
      } else if (reviewSource?.labelFolder) {
        reviewCache.set(reviewSource.labelFolder, { reviewFolder: reviewSource.reviewFolder, settings: JSON.stringify(session.reviewState.settings), findings: session.reviewFindings, stamps: new Map(reviewStamps) });
      }
      session.reviewFindings = new Map();
      resetReviewTracking();
    }
    session.reviewState = createReviewStateDocument();
    if (imageFolder) {
      try {
        const reviewDirectory = await getSubdirectoryHandle(imageFolder, ".easy-labeling");
        input.state.session.reviewState = parseReviewStateDocument(await readTextFileByName(reviewDirectory, "review-state.json"));
      } catch (error: unknown) {
        if (!isNotFoundError(error) && connectedDeps) {
          (connectedDeps.uiManager as RuntimeUiManager).notify("Review state was invalid and has been reset.", 5000);
        }
      }
    }
    if (sameSource) return;
    const cached = reviewCache.get(session.labelFolderHandle);
    if (cached?.reviewFolder === imageFolder && cached.settings === JSON.stringify(session.reviewState.settings)) {
      session.reviewFindings = cached.findings;
      cached.stamps.forEach((stamp, name) => reviewStamps.set(name, stamp));
      // After the switch and once the page is idle, so reading the stamps does not delay the labels on screen.
      // The drain also counts the label rows the image list shows for this source.
      void afterOperationsWhenIdle().then(() => queueOutdatedReviews()).then(() => drainReviewQueue())
        .catch((error: unknown) => console.warn("Background label review failed.", error));
    } else queueReview(session.imageFiles.map((file) => file.name));
  };

  const persistReviewState = async (imageFolder = getReviewFolder()): Promise<void> => {
    if (!imageFolder) {
      return;
    }
    const reviewDirectory = await getSubdirectoryHandle(imageFolder, ".easy-labeling", { create: true });
    await writeTextFileByName(reviewDirectory, "review-state.json", `${JSON.stringify(input.state.session.reviewState, null, 2)}\n`);
  };

  /** The image's label file as saved ("" without one). */
  const readSavedLabel = async (imageName: string): Promise<string> => {
    const folder = input.state.session.labelFolderHandle;
    if (!folder) return "";
    try { return await readTextFileByName(folder as unknown as DirectoryHandleLike, detectionFileName(imageName)); }
    catch (error) { if (isNotFoundError(error)) return ""; throw error; }
  };

  const currentEditedReviewText = (): string | null => {
    const status = getCurrentDocumentStatus(input.state);
    return input.state.session.workflow === "detection" && status && status.revision !== status.savedRevision && connectedDeps
      ? (connectedDeps.canvasController as RuntimeCanvasController).raw.getLabelsAsYolo() : null;
  };

  const refreshCurrentReviewFinding = async (loadedYolo?: string): Promise<void> => {
    const file = input.state.session.currentImageFile;
    if (!file || !input.state.session.currentImage) return;
    const editedText = currentEditedReviewText();
    let yoloText = editedText ?? loadedYolo ?? "";
    if (editedText === null && loadedYolo === undefined && input.state.session.labelFolderHandle) {
      try { yoloText = await readTextFileByName(input.state.session.labelFolderHandle as unknown as DirectoryHandleLike, detectionFileName(file.name)); }
      catch (error) { if (!isNotFoundError(error)) throw error; }
    }
    const { width, height } = yoloText.trim() ? await readImageDimensions(file as unknown as FileHandleLike) : { width: 1, height: 1 };
    input.state.session.reviewFindings.set(file.name, inspectDetectionLabels({ yoloText, imageWidth: width, imageHeight: height, settings: input.state.session.reviewState.settings }));
    reviewEpoch += 1;
    reviewUpdatedAt.set(file.name, reviewEpoch);
    reviewStamps.delete(file.name);
    reviewRowCounts.delete(detectionFileName(file.name));
  };

  /** Label and image file stamps per image (review_stamps in src-tauri/src/review.rs), compared as strings. */
  const readReviewStamps = async (files: readonly FileSystemFileHandle[], labelFolder: DirectoryHandleLike | null): Promise<string[]> => {
    const format = (stamps: ReadonlyArray<readonly [number, number] | null>) => JSON.stringify(stamps.map((stamp) => stamp && [Math.floor(stamp[0]), stamp[1]]));
    const native = getNativeBridge("review");
    if (native && files.length) {
      const labelFolderPath = labelFolder ? native.pathOf(labelFolder) : null;
      const paths = files.map((file) => native.pathOf(file));
      if ((!labelFolder || labelFolderPath) && paths.every((path) => path !== null)) {
        try {
          const stamps = await native.invoke<Array<[[number, number] | null, [number, number] | null]>>("review_stamps", {
            request: { labelFolder: labelFolderPath, images: files.map((file, index) => ({ name: file.name, path: paths[index] })) }
          });
          return stamps.map(format);
        } catch (error) {
          console.warn("Native review stamps failed; reading them in TS.", error);
        }
      }
    }
    const stampOf = async (handle: () => Promise<FileHandleLike>): Promise<[number, number] | null> => {
      try {
        const file = await (await handle()).getFile();
        return [file.lastModified ?? 0, file.size ?? 0];
      } catch (error) {
        if (isNotFoundError(error)) return null;
        throw error;
      }
    };
    return Promise.all(files.map(async (file) => format([
      labelFolder ? await stampOf(() => labelFolder.getFileHandle(detectionFileName(file.name))) : null,
      await stampOf(async () => file as unknown as FileHandleLike)
    ])));
  };

  /** Queues images for the background review; `reopenReviewed` marks reviewed ones as needing review again (batch or outside changes). */
  function queueReview(imageNames: Iterable<string>, reopenReviewed = false): void {
    const { reviewState } = input.state.session;
    for (const name of imageNames) {
      reviewQueue.add(name);
      reviewRowCounts.delete(detectionFileName(name)); // its file changed or is unchecked
      const record = reviewState.images[name];
      if (reopenReviewed && (record?.status === "reviewed" || record?.agent)) {
        reviewState.images[name] = { status: "needs-review", reviewedAt: null };
        reviewStateChanged = true;
      }
    }
    if (reviewQueue.size || reviewStateChanged) drainReviewQueue().catch((error: unknown) => console.warn("Background label review failed.", error));
  }

  /** Queues images never checked and images whose files changed since their check (reopening reviewed ones); returns how many checked images changed. */
  const queueOutdatedReviews = async (): Promise<number> => {
    const { session } = input.state;
    const generation = reviewGeneration;
    const files = [...session.imageFiles];
    const isChecked = (name: string) => reviewStamps.has(name) && session.reviewFindings.has(name);
    const checked = files.filter((file) => isChecked(file.name) && !reviewQueue.has(file.name));
    const stamps = await readReviewStamps(checked, session.labelFolderHandle as unknown as DirectoryHandleLike | null);
    if (generation !== reviewGeneration) return 0;
    const changed = checked.filter((file, index) => reviewStamps.has(file.name) && stamps[index] !== reviewStamps.get(file.name)).map((file) => file.name);
    queueReview(files.filter((file) => !isChecked(file.name)).map((file) => file.name));
    queueReview(changed, true);
    // Their label rows are recounted with the other uncounted ones once the checks are done.
    changed.forEach((name) => session.imageWorkflowStatus.delete(name));
    return changed.length;
  };

  /**
   * Lets folder switches and saves finish first (their results decide what is current), then waits for an idle
   * moment, so the labels they loaded are drawn before background review work reads other files.
   */
  async function afterOperationsWhenIdle(): Promise<void> {
    // An operation started while waiting (a label folder switch, say) is waited for too.
    for (let chain = operationChain; ; chain = operationChain) {
      await chain.catch(() => undefined);
      await new Promise<void>((resolve) => {
        const idle = Reflect.get(globalThis, "requestIdleCallback") as ((callback: () => void, options: { timeout: number }) => number) | undefined;
        if (idle) idle(() => resolve(), { timeout: 500 });
        else resolve();
      });
      if (chain === operationChain) return;
    }
  }

  /** Runs the queued checks until the queue is empty. False when the user stopped it. */
  function drainReviewQueue(show = false): Promise<boolean> {
    reviewRunShown ||= show;
    if (reviewRun) return reviewRun;
    const run = (async () => {
      try {
        // Images queued while the list is counted join this run (a drain call meanwhile returns it), so loop again.
        let counted = true;
        do {
          do {
            await afterOperationsWhenIdle();
            if (!await checkQueuedReviews()) return false;
          } while (reviewQueue.size || reviewStateChanged);
          // The image list shows "…" for images whose labels were never counted: count them once the checks are done
          // (one Rust call on the desktop app), so the list is complete without opening Review.
          await afterOperationsWhenIdle();
          const { imageFiles, imageWorkflowStatus } = input.state.session;
          counted = true;
          if (imageFiles.some((file) => !imageWorkflowStatus.has(file.name))) {
            const controller = new AbortController();
            reviewCountAbort = controller;
            try {
              await imageSessionService.refreshImageWorkflowStatus(controller.signal, reviewRowCounts);
            } catch (error) {
              if (!isOperationCancelledError(error)) throw error;
              counted = false; // an operation or a switch stopped it
            } finally {
              if (reviewCountAbort === controller) reviewCountAbort = null;
            }
          }
        } while (reviewQueue.size || reviewStateChanged || !counted);
        return true;
      } finally {
        reviewRun = null;
        reviewRunShown = false;
        (connectedDeps?.uiManager as RuntimeUiManager | undefined)?.renderImageList();
      }
    })();
    reviewRun = run;
    return run;
  }

  /**
   * Desktop app: reviews the given images in Rust (crates/el-core/src/review_folder.rs), same findings as
   * the loop in checkQueuedReviews. Null entries (sizes that need a full decode) and a null result (no
   * native side, unknown paths, or a native error) are left to that TS loop.
   */
  const reviewFolderNatively = async (
    files: readonly FileSystemFileHandle[],
    labelFolder: DirectoryHandleLike | null,
    settings: ReviewSettings,
    signal: AbortSignal,
    onProgress: (done: number, total: number) => void
  ): Promise<ReadonlyArray<ReviewFinding | null> | null> => {
    const native = getNativeBridge("review");
    if (!native || files.length === 0) return null;
    const labelFolderPath = labelFolder ? native.pathOf(labelFolder) : null;
    const paths = files.map((file) => native.pathOf(file));
    if ((labelFolder && !labelFolderPath) || paths.some((path) => path === null)) return null;
    const currentName = input.state.session.currentImageFile?.name;
    try {
      return await native.runJob<Array<ReviewFinding | null>>("review_folder", (jobId) => ({
        request: {
          jobId,
          labelFolder: labelFolderPath,
          images: files.map((file, index) => ({ name: file.name, path: paths[index], editedText: file.name === currentName ? currentEditedReviewText() : null })),
          settings
        }
      }), { signal, onProgress });
    } catch (error) {
      if (signal.aborted || error instanceof NativeJobCancelledError) throw error;
      console.warn("Native review failed; checking on the TS path.", error);
      return null;
    }
  };

  /** Checks the queued images and merges their findings. False when the user stopped the check. */
  const checkQueuedReviews = async (): Promise<boolean> => {
    const generation = reviewGeneration;
    const startedAt = reviewEpoch;
    const chain = operationChain;
    if (reviewStateChanged) {
      reviewStateChanged = false;
      await persistReviewState();
    }
    const files = input.state.session.imageFiles.filter((file) => reviewQueue.has(file.name));
    reviewQueue.clear();
    if (!files.length || generation !== reviewGeneration) return true;
    const controller = new AbortController();
    const { signal } = controller;
    let operation: RuntimeOperationHandle | undefined;
    // Background checks stay quiet; once a caller waits on them (the Review task), they show progress and can be stopped.
    const progress = (done: number) => {
      const uiManager = connectedDeps?.uiManager as RuntimeUiManager | undefined;
      if (!operation && reviewRunShown && uiManager) {
        operation = uiManager.beginOperation({ title: "Checking labels", detail: "Changed images · Review", cancellable: true, blockCanvas: false });
        operation.signal.addEventListener("abort", () => controller.abort(), { once: true });
      }
      operation?.update({ detail: `Checking labels (${done}/${files.length})`, current: done, total: files.length });
    };
    const commit = (name: string, finding: ReviewFinding, stamp: string | undefined): void => {
      if (generation !== reviewGeneration || (reviewUpdatedAt.get(name) ?? 0) > startedAt) return;
      input.state.session.reviewFindings.set(name, finding);
      if (stamp) reviewStamps.set(name, stamp);
    };
    // A queued operation (a switch, an image change) reads first: the rest waits in the queue for the drain.
    const yieldToOperation = (index: number): boolean => {
      if (generation !== reviewGeneration) return true; // another source: its own run checks it
      if (chain === operationChain) return false;
      files.slice(index).forEach((file) => reviewQueue.add(file.name));
      return true;
    };
    let worker: Worker | null = null;
    let workerError: Error | null = null;
    let pendingReject: ((reason: unknown) => void) | null = null;
    const stopWorker = () => { worker?.terminate(); pendingReject?.(signal.reason); };
    signal.addEventListener("abort", stopWorker, { once: true });
    try {
      progress(0);
      const settings = structuredClone(input.state.session.reviewState.settings);
      const labelFolder = input.state.session.labelFolderHandle as unknown as DirectoryHandleLike | null;
      // Stamps first: a write during the check then shows up as a change.
      const stamps = await readReviewStamps(files, labelFolder);
      const nativeFindings = await reviewFolderNatively(files, labelFolder, settings, signal, progress);
      for (const [index, imageFile] of files.entries()) {
        throwIfOperationCancelled(signal);
        if (generation !== reviewGeneration) return true;
        if (!nativeFindings && yieldToOperation(index)) return true;
        const nativeFinding = nativeFindings?.[index];
        if (nativeFinding) {
          commit(imageFile.name, nativeFinding, stamps[index]);
          continue;
        }
        progress(index);
        const editedText = imageFile.name === input.state.session.currentImageFile?.name ? currentEditedReviewText() : null;
        let yoloText = editedText ?? "";
        if (editedText === null && labelFolder) {
          try {
            const labelFileName = detectionFileName(imageFile.name);
            const labelFile = await labelFolder.getFileHandle(labelFileName);
            if (yieldToOperation(index)) return true; // the lookup is a round trip on the desktop app
            yoloText = await readFileText(labelFile);
            if (generation === reviewGeneration) reviewRowCounts.set(labelFileName, parseYoloRows(yoloText, 1, 1).length);
          } catch (error: unknown) {
            if (!isNotFoundError(error)) throw error;
          }
        }
        const { width, height } = yoloText.trim()
          ? await readImageDimensions(imageFile as unknown as FileHandleLike) : { width: 1, height: 1 };
        throwIfOperationCancelled(signal);
        const inspection = { yoloText, imageWidth: width, imageHeight: height, settings };
        if (typeof Worker === "undefined") commit(imageFile.name, inspectDetectionLabels(inspection), stamps[index]);
        else {
          if (!worker) {
            worker = new Worker(new URL("../../workers/review-worker.js", import.meta.url), { type: "module" });
            worker.onerror = (event) => { workerError = new Error(event.message || "Review worker failed."); pendingReject?.(workerError); };
          }
          if (workerError) throw workerError;
          const result = await new Promise<ReturnType<typeof inspectDetectionLabels>>((resolve, reject) => {
            pendingReject = reject;
            worker!.onmessage = ({ data }) => { if (data.id !== index) return; if (data.error) reject(new Error(data.error)); else resolve(data.result); };
            worker!.postMessage({ id: index, input: inspection });
          });
          pendingReject = null;
          commit(imageFile.name, result, stamps[index]);
        }
      }
      return true;
    } catch (error) {
      if (signal.aborted || isOperationCancelledError(error)) {
        reviewQueue.clear();
        return false;
      }
      throw error;
    } finally {
      worker?.terminate();
      signal.removeEventListener("abort", stopWorker);
      operation?.finish();
    }
  };

  // Desktop app: two windows on one folder (e.g. one agent per window) would overwrite each other's saves.
  const warnIfOpenInAnotherWindow = (folder: DirectoryHandleLike): void => {
    const native = getNativeBridge("folder-lock");
    const path = native?.pathOf(folder);
    if (!native || !path) return;
    void native.invoke<boolean>("claim_folder", { path }).then((alone) => {
      if (!alone) {
        (connectedDeps?.uiManager as RuntimeUiManager | undefined)?.notify(
          `"${folder.name}" is also open in another Easy Labeling window. Saves from both windows overwrite each other's label files; work on it in one window.`,
          10000
        );
      }
    }, () => undefined);
  };

  const activateImageFolder = async (
    imageFolderHandle: DirectoryHandleLike,
    operation: RuntimeOperationHandle | null = null,
    reportProgress?: WorkspaceLoadProgressReporter
  ): Promise<void> => {
    pendingLoadedYolo = null;
    operation?.update({ detail: "Scanning images and annotation files" });
    reportProgress?.("labels", "loading", "Checking the label workspace");
    reportProgress?.("images", "loading", "Scanning images and annotations");
    const labelSelection = await imageSessionService.selectImageFolder(imageFolderHandle);
    warnIfOpenInAnotherWindow(imageFolderHandle);
    input.state.session.labelFolders = input.state.session.labelFolderHandle ? [input.state.session.labelFolderHandle] : [];
    input.state.session.segmentationLabelFolders = [imageFolderHandle as unknown as FileSystemDirectoryHandle];
    const segmentationPresets = await loadSegmentationToolPresetLibrary(await openProfilePresetFolder(input.windowRef, "segmentation"), imageFolderHandle);
    input.state.session.segmentationToolPresets = segmentationPresets.document;
    input.state.session.segmentationToolPresetFolders = segmentationPresets.folders;
    if (segmentationPresets.errors.length) {
      (connectedDeps?.uiManager as RuntimeUiManager | undefined)?.notify(`Some Superpixel preset files were skipped:\n${segmentationPresets.errors.join("\n")}`, 8000);
    }
    throwIfOperationCancelled(operation?.signal);
    await loadReviewState();
    await refreshCurrentReviewFinding(pendingLoadedYolo ?? "");
    reportProgress?.(
      "labels",
      labelSelection.labelFolderStatus === "missing" ? "warning" : "ready",
      labelSelection.labelFolderStatus === "created"
        ? "Created the label folder"
        : labelSelection.labelFolderStatus === "auto"
          ? "Connected the label folder"
          : "No label folder; saving is limited"
    );
    reportProgress?.(
      "images",
      input.state.session.imageFiles.length > 0 ? "ready" : "warning",
      input.state.session.imageFiles.length > 0
        ? `${input.state.session.imageFiles.length} image${input.state.session.imageFiles.length === 1 ? "" : "s"} ready`
        : "No supported images found"
    );
    input.state.view.hiddenLabelClasses = deriveHiddenLabelClassesForResetScope({
      scope: "session-replacement",
      hiddenLabelClasses: input.state.view.hiddenLabelClasses,
      persistFilterStateAcrossImageNavigation: input.state.view.persistFilterStateAcrossImageNavigation,
      resetFilterStateOnSessionReplacement: input.state.view.resetFilterStateOnSessionReplacement
    });
    reportProgress?.("classes", "loading", "Loading class information");
    await refreshClassFileStateFromAvailableFolder(operation);
    throwIfOperationCancelled(operation?.signal);
    reportProgress?.(
      "classes",
      "ready",
      input.state.session.classFiles.length > 0
        ? `${input.state.session.classFiles.length} class file${input.state.session.classFiles.length === 1 ? "" : "s"} ready`
        : "Empty class set ready"
    );
    applyCurrentImageToCanvas();

    if (!connectedDeps) {
      return;
    }
    const uiManager = connectedDeps.uiManager as RuntimeUiManager;
    uiManager.elements.selectLabelFolderBtn.removeAttribute("disabled");
    uiManager.updateLabelFolderButton(Boolean(input.state.session.labelFolderHandle));
    uiManager.renderImageList();
  };

  const fileSystem: RuntimeFileSystem = {
    imageSessionService,

      connect(deps: FileSystemDeps): void {
        connectedDeps = deps;
      },

      async selectImageFolder(reportProgress?: WorkspaceLoadProgressReporter, selectedFolder?: Promise<FileSystemDirectoryHandle>): Promise<void> {
        await enqueueOperation(async () => {
          await runTrackedOperation({
            title: "Opening dataset",
            detail: "Waiting for folder selection",
            stoppedMessage: "Opening dataset stopped."
          }, async (operation) => {
            const picker = input.windowRef.showDirectoryPicker;
            if (typeof picker !== "function") {
              throw new Error("Folder access is unavailable in this browser. Load the bundled sample instead.");
            }

            if (input.state.view.isAutoSaveEnabled && input.state.session.currentImageFile) {
              operation?.update({ detail: "Saving the current labels" });
              await imageSessionService.saveLabels(true);
              throwIfOperationCancelled(operation?.signal);
            }

            reportProgress?.("dataset", "loading", "Waiting for folder selection");
            operation?.update({ detail: "Waiting for folder selection" });
            const imageFolderHandle = await (selectedFolder ?? picker());
            throwIfOperationCancelled(operation?.signal);
            reportProgress?.("dataset", "ready", imageFolderHandle.name || "Dataset connected");
            await activateImageFolder(imageFolderHandle as unknown as DirectoryHandleLike, operation, reportProgress);
          });
        });
      },

      async refreshDataset(reportProgress?: WorkspaceLoadProgressReporter): Promise<void> {
        await enqueueOperation(async () => {
          const folder = input.state.session.imageFolderHandle as unknown as DirectoryHandleLike | null;
          if (!folder) {
            throw new Error("Open a dataset before refreshing it");
          }
          const uiManager = connectedDeps ? (connectedDeps.uiManager as RuntimeUiManager) : null;
          const currentImageName = input.state.session.currentImageFile?.name ?? null;
          await runTrackedOperation({
            title: "Refreshing dataset",
            detail: "Scanning images and annotation files",
            stoppedMessage: "Dataset refresh stopped."
          }, async (operation) => {
            reportProgress?.("dataset", "ready", folder.name || "Dataset connected");
            reportProgress?.("labels", "loading", "Checking the label workspace");
            reportProgress?.("images", "loading", "Scanning images and annotations");
            const refreshLabelFolder = input.state.session.labelFolderHandle;
            const refreshSegmentationFolder = input.state.session.segmentationLabelFolderHandle;
            await saveBeforeLabelSwitch();
            const labelSelection = await imageSessionService.selectImageFolder(folder);
            input.state.session.segmentationLabelFolderHandle = refreshSegmentationFolder;
            // Dataset refresh preserves the selected label source, including inference results.
            if (input.state.session.labelFolders.length && refreshLabelFolder) {
              input.state.session.labelFolderHandle = refreshLabelFolder;
              if (input.state.session.currentImageFile) await imageSessionService.loadLabels(input.state.session.currentImageFile.name, input.state.runtime.currentLoadToken);
            }
            throwIfOperationCancelled(operation?.signal);
            await loadReviewState();
            await queueOutdatedReviews();
            reportProgress?.(
              "labels",
              labelSelection.labelFolderStatus === "missing" ? "warning" : "ready",
              labelSelection.labelFolderStatus === "created"
                ? "Created the label folder"
                : labelSelection.labelFolderStatus === "auto"
                  ? "Connected the label folder"
                  : "No label folder; saving is limited"
            );
            reportProgress?.(
              "images",
              input.state.session.imageFiles.length > 0 ? "ready" : "warning",
              input.state.session.imageFiles.length > 0
                ? `${input.state.session.imageFiles.length} image${input.state.session.imageFiles.length === 1 ? "" : "s"} ready`
                : "No supported images found"
            );
            const target = currentImageName
              ? input.state.session.imageFiles.find((file) => file.name === currentImageName)
              : null;
            if (target && target.name !== input.state.session.currentImageFile?.name) {
              pendingLoadedYolo = null;
              pendingLoadedSegmentationSnapshot = null;
              operation?.update({ detail: `Restoring ${target.name}` });
              await imageSessionService.loadImageAndLabels(target as unknown as FileHandleLike);
              throwIfOperationCancelled(operation?.signal);
            }
            reportProgress?.("classes", "loading", "Loading class information");
            await refreshClassFileStateFromAvailableFolder(operation);
            throwIfOperationCancelled(operation?.signal);
            reportProgress?.(
              "classes",
              "ready",
              input.state.session.classFiles.length > 0
                ? `${input.state.session.classFiles.length} class file${input.state.session.classFiles.length === 1 ? "" : "s"} ready`
                : "Empty class set ready"
            );
            applyCurrentImageToCanvas();
            uiManager?.notify("Dataset refreshed.");
          });
        });
      },

      async loadSampleTestData(reportProgress?: WorkspaceLoadProgressReporter): Promise<void> {
        await enqueueOperation(async () => {
          const uiManager = connectedDeps ? (connectedDeps.uiManager as RuntimeUiManager) : null;
          await runTrackedOperation({
            title: "Loading sample workspace",
            detail: "Preparing bundled sample files",
            stoppedMessage: "Loading sample workspace stopped."
          }, async (operation) => {
            if (input.state.view.isAutoSaveEnabled && input.state.session.currentImageFile) {
              operation?.update({ detail: "Saving the current labels" });
              await imageSessionService.saveLabels(true);
              throwIfOperationCancelled(operation?.signal);
            }
            operation?.update({ detail: "Preparing bundled sample files" });
            const imageFolderHandle = input.windowRef.getEasyLabelingSampleDirectory
              ? await input.windowRef.getEasyLabelingSampleDirectory(operation?.signal)
              : await createBundledSampleDirectory({ signal: operation?.signal });
            throwIfOperationCancelled(operation?.signal);
            reportProgress?.("dataset", "ready", imageFolderHandle.name || "Sample workspace connected");
            await activateImageFolder(imageFolderHandle as unknown as DirectoryHandleLike, operation, reportProgress);
            const demoStartImage = input.state.session.imageFiles.find((file) => file.name === "sample_1.jpg");
            if (demoStartImage && demoStartImage.name !== input.state.session.currentImageFile?.name) {
              await syncAfterImageLoad(demoStartImage as unknown as FileHandleLike, operation);
            }
            uiManager?.notify(`Sample test data loaded: ${input.state.session.imageFiles.length} images, boxes, segmentation masks, layouts, and template presets.`, 5000);
          });
        });
      },

      async selectLabelFolder(selectedFolder?: Promise<FileSystemDirectoryHandle>): Promise<void> {
        await enqueueOperation(async () => {
          await runTrackedOperation({
            title: "Connecting label folder",
            detail: "Waiting for folder selection",
            stoppedMessage: "Connecting label folder stopped."
          }, async (operation) => {
            const picker = input.windowRef.showDirectoryPicker;
            if (typeof picker !== "function") {
              throw new Error("Folder access is unavailable in this browser.");
            }

            const folder = await (selectedFolder ?? picker({ mode: "readwrite" }));
            throwIfOperationCancelled(operation?.signal);
            await saveBeforeLabelSwitch();
            await activateLabelFolder(folder, operation);
          });
        });
      },

      async switchLabelFolder(index): Promise<void> {
        await enqueueOperation(async () => {
          const session = input.state.session;
          const folder = (session.workflow === "segmentation" ? session.segmentationLabelFolders : session.labelFolders)?.[index];
          if (!folder) throw new Error("Label folder is no longer available.");
          if (folder === (session.workflow === "segmentation" ? session.segmentationLabelFolderHandle ?? session.imageFolderHandle : session.labelFolderHandle)) return;
          await runTrackedOperation({ title: "Switching labels", detail: folder.name, stoppedMessage: "Label switch stopped." }, async (operation) => {
            await saveBeforeLabelSwitch();
            throwIfOperationCancelled(operation?.signal);
            await activateLabelFolder(folder, operation);
          });
        });
      },

      async runDetectionInference(options) {
        let result: InferenceSaveResult | null = null;
        await enqueueOperation(async () => {
          const session = input.state.session;
          if (session.workflow !== "detection" || !session.imageFolderHandle || !session.currentImageFile) throw new Error("Open a Detection dataset first.");
          const requested = options.allImages ? [...session.imageFiles] : [session.currentImageFile];
          const conflicts = annotationConflicts(session.imageFiles, "detection");
          const files = requested.filter((file) => !conflicts.has(annotationPathKey(detectionFileName(file.name))));
          const folderName = `inference-${options.modelName.replace(/\.onnx$/i, "")}`;
          const skipped = requested.flatMap(({ name }) => {
            const filename = detectionFileName(name);
            const conflictingImages = conflicts.get(annotationPathKey(filename));
            return conflictingImages ? [{ image: name, workflow: "detection" as const, success: false as const, paths: [outputPath(session.imageFolderHandle!, `${folderName}/${filename}`, pathOf)], conflictingImages }] : [];
          });
          if (!files.length && skipped.length) {
            result = { folderName, imageCount: 0, detectionCount: 0, saves: [], skipped };
            return;
          }
          await runTrackedOperation({ title: "YOLO inference", detail: `Results: ${folderName}`, stoppedMessage: `Inference stopped. Partial results remain in ${folderName}; reload the model to retry.` }, async (operation) => {
            await saveBeforeLabelSwitch();
            throwIfOperationCancelled(operation?.signal);
            const folder = await session.imageFolderHandle!.getDirectoryHandle(folderName, { create: true });
            const classNames = new Map([...session.classNames].map(([id, name]) => [id, normalizeClassName(name)]));
            options.classNames?.forEach((name, id) => classNames.set(id, normalizeClassName(name)));
            let detectionCount = 0;
            const completed: string[] = [];
            const saves: DetectionBatchSave[] = [];
            for (const file of files) {
              throwIfOperationCancelled(operation?.signal);
              operation?.update({ detail: `${file.name} → ${folderName}`, current: completed.length, total: files.length });
              options.onProgress?.(completed.length, files.length, file.name);
              const image = await decodeImage(file);
              throwIfOperationCancelled(operation?.signal);
              const boxes = await options.infer(image, operation?.signal);
              throwIfOperationCancelled(operation?.signal);
              const text = detectionsToYolo(boxes, image.naturalWidth || image.width, image.naturalHeight || image.height);
              await writeTextFileByName(folder as unknown as DirectoryHandleLike, detectionFileName(file.name), text);
              saves.push(detectionSave(folder, file.name, text));
              for (const box of boxes) if (!classNames.has(String(box.classId))) classNames.set(String(box.classId), `class ${box.classId}`);
              detectionCount += boxes.length;
              completed.push(file.name);
              operation?.update({ current: completed.length, total: files.length });
              options.onProgress?.(completed.length, files.length, file.name);
            }
            await writeTextFileByName(folder as unknown as DirectoryHandleLike, "classes.yaml", `names:\n${[...classNames].map(([id, name]) => `  ${id}: ${JSON.stringify(name)}`).join("\n")}\n`);
            await writeTextFileByName(folder as unknown as DirectoryHandleLike, "inference.json", JSON.stringify({ ...options.metadata, model: options.modelName, images: completed, detections: detectionCount, createdAt: new Date().toISOString() }, null, 2));
            throwIfOperationCancelled(operation?.signal);
            await activateLabelFolder(folder, operation);
            result = { folderName, imageCount: completed.length, detectionCount, saves, skipped };
          });
        });
        return result;
      },

      async selectClassInfoFolder(selectedFolder?: Promise<FileSystemDirectoryHandle>): Promise<void> {
        await enqueueOperation(async () => {
          await runTrackedOperation({
            title: "Loading class information",
            detail: "Waiting for folder selection",
            stoppedMessage: "Loading class information stopped."
          }, async (operation) => {
            const picker = input.windowRef.showDirectoryPicker;
            if (typeof picker !== "function") {
              throw new Error("Folder access is unavailable in this browser.");
            }

            const folderHandle = await (selectedFolder ?? picker({ id: "class-info", mode: "readwrite" }));
            throwIfOperationCancelled(operation?.signal);
            input.state.session.classInfoFolderHandle = folderHandle;
            await refreshClassFileStateFromAvailableFolder(operation);
          });
        });
      },

      async loadDefaultClassInfo(): Promise<void> {
        const getProfileDirectory = input.windowRef.getEasyLabelingProfileDirectory;
        if (typeof getProfileDirectory !== "function") {
          return;
        }
        input.state.session.classInfoFolderHandle = await getProfileDirectory("class-info");
        await refreshClassFileStateFromAvailableFolder();
      },

      async refreshReviewFindings(options?: { all?: boolean }): Promise<boolean> {
        await operationChain.catch(() => undefined);
        // Shown from the start: the checks queued below may begin before the drain call.
        reviewRunShown = true;
        if (options?.all) {
          // Recheck all also recounts the image list's label rows, as opening the folder does.
          await imageSessionService.refreshImageWorkflowStatus();
          queueReview(input.state.session.imageFiles.map((file) => file.name));
        } else await queueOutdatedReviews();
        return drainReviewQueue(true);
      },

      async setReviewImageStatus(imagePath: string, status: ReviewImageStatus): Promise<void> {
        // ML Platform Studio trains on the label file of a reviewed image, so the reviewed boxes must be in it.
        const document = getCurrentDocumentStatus(input.state);
        if (status === "reviewed" && imagePath === input.state.session.currentImageFile?.name && document && document.revision !== document.savedRevision) {
          await saveCurrentLabels(false, false);
        }
        const { images } = input.state.session.reviewState;
        images[imagePath] = personRecord(images[imagePath], status, new Date().toISOString(), await readSavedLabel(imagePath));
        await persistReviewState();
        if (connectedDeps) {
          (connectedDeps.uiManager as RuntimeUiManager).renderImageList();
        }
      },

      async setAgentReviews(verdicts, status = "needs-review"): Promise<void> {
        const document = getCurrentDocumentStatus(input.state);
        const current = input.state.session.currentImageFile?.name;
        if (document && document.revision !== document.savedRevision && verdicts.some((verdict) => verdict.passed && verdict.image === current)) {
          await saveCurrentLabels(false, false);
        }
        const now = new Date().toISOString();
        const sample = drawSample(verdicts.filter((verdict) => verdict.passed).map((verdict) => verdict.image));
        const { images } = input.state.session.reviewState;
        for (const { image, passed, note } of verdicts) {
          images[image] = passed
            ? { status, reviewedAt: now, agent: sample.has(image) ? "sample" : "passed", batch: now, boxes: labelMark(await readSavedLabel(image)) }
            : { status: "needs-review", reviewedAt: null, agent: "ask", ...(note ? { note } : {}) };
        }
        await persistReviewState();
        (connectedDeps?.uiManager as RuntimeUiManager | undefined)?.renderImageList();
      },

      async updateReviewSettings(settings: ReviewSettings): Promise<void> {
        await enqueueOperation(async () => {
          input.state.session.reviewState.settings = settings;
          input.state.session.reviewFindings = new Map();
          resetReviewTracking();
          (connectedDeps?.uiManager as RuntimeUiManager | undefined)?.renderImageList();
          await persistReviewState();
          queueReview(input.state.session.imageFiles.map((file) => file.name));
        });
        await drainReviewQueue(true);
      },

      async saveLabels(isAuto = false): Promise<void> {
        await saveCurrentLabels(isAuto, false);
      },

      saveLabelsWithResult: () => saveCurrentLabels(false, true),
      detectionBatchSaves,

      async removeOutOfBoundsLabels(folder: FileSystemDirectoryHandle): Promise<void> {
        await enqueueOperation(async () => {
          const { session } = input.state;
          if (session.workflow !== "detection" || !folder) throw new Error("Connect a Detection label folder before cleaning boxes.");
          if (session.labelFolderHandle !== folder) throw new Error("The active label folder changed. Check the selected folder and retry cleanup.");
          const directory = folder as unknown as DirectoryHandleLike;
          const conflicts = annotationConflicts(session.imageFiles, "detection");
          const names = session.imageFiles.map((file) => detectionFileName(file.name)).filter((name) => !conflicts.has(annotationPathKey(name)));
          if (conflicts.size) (connectedDeps?.uiManager as RuntimeUiManager | undefined)?.notify("Skipped images that share an output file.");
          await runTrackedOperation({ title: "Cleaning outside boxes", detail: `All images · ${folder.name}`, stoppedMessage: "Cleanup stopped; original label files restored." }, async (operation) => {
            await saveBeforeLabelSwitch();
            const edits: { name: string; original: string; text: string }[] = [];
            let removedCount = 0;
            for (const [index, name] of names.entries()) {
              throwIfOperationCancelled(operation?.signal);
              operation?.update({ detail: `Checking ${name}`, current: index, total: names.length });
              let original: string;
              try { original = await readTextFileByName(directory, name); }
              catch (error) { if (isNotFoundError(error)) continue; throw error; }
              const result = removeOutOfBoundsYoloRows(original);
              if (result.removedCount) edits.push({ name, original, text: result.text });
              removedCount += result.removedCount;
            }
            if (!removedCount) {
              (connectedDeps?.uiManager as RuntimeUiManager | undefined)?.notify("No boxes cross the image edges.");
              return;
            }
            const backupPath = await commitLabelFileEdits(folder, edits, "outside-boxes", operation);
            (connectedDeps?.uiManager as RuntimeUiManager | undefined)?.notify(`${removedCount} outside boxes removed from ${edits.length} images. Originals: ${folder.name}/${backupPath}`, 8000);
          });
        });
      },

      async rewriteDetectionLabels(options): Promise<DetectionLabelRewrite | null> {
        let outcome: DetectionLabelRewrite | null = null;
        await enqueueOperation(async () => {
          const { session } = input.state;
          const folder = session.labelFolderHandle;
          if (session.workflow !== "detection" || !folder) throw new Error("Connect a Detection label folder first.");
          const directory = folder as unknown as DirectoryHandleLike;
          const allFiles = [...session.imageFiles] as unknown as FileHandleLike[];
          const conflicts = annotationConflicts(allFiles, "detection");
          const chosen = options.only ? [...new Set(options.only)].filter((index) => index >= 0 && index < allFiles.length).sort((a, b) => a - b) : null;
          const requested = chosen ? chosen.map((index) => allFiles[index]!) : allFiles;
          const failures: DetectionLabelRewrite["failures"] = [];
          const files = requested.filter((file) => {
            const name = detectionFileName(file.name);
            const conflictingImages = conflicts.get(annotationPathKey(name));
            if (!conflictingImages) return true;
            failures.push({ fileName: file.name, workflow: "detection", success: false, reason: `Output collision: ${conflictingImages.join(", ")}`,
              paths: [outputPath(folder, name, pathOf)], conflictingImages });
            return false;
          });
          const names = files.map((file) => detectionFileName(file.name));
          const scope = chosen ? `${requested.length} of ${allFiles.length} images` : "All images";
          await runTrackedOperation({ title: options.title, detail: `${scope} · ${folder.name}`, stoppedMessage: `${options.title} stopped. No files changed.` }, async (operation) => {
            await saveBeforeLabelSwitch();
            const edits: Array<LabelFileEdit | undefined> = [];
            const startedAt = performance.now();
            const timings: LabelRewriteTimings = { batchMs: 0, batchImages: 0, waitMs: 0, prepareMs: 0, transformMs: 0, backupMs: 0, writeMs: 0, reloadMs: 0, totalMs: 0 };
            const step = operation && stepOperation(operation, 1, 4);
            // The batch (the desktop app's Rust run) takes what it can; the loop below does the rest.
            let batched: ReadonlyArray<LabelFileRewrite | null> | null = null;
            if (options.batch && files.length) {
              step?.update({ detail: "Processing images", current: 0, total: files.length });
              const batchStart = performance.now();
              batched = await options.batch(files, names, (done) => step?.update({ current: done }), operation?.signal);
              throwIfOperationCancelled(operation?.signal);
              timings.batchMs = Math.round(performance.now() - batchStart);
            }
            batched?.forEach((entry, index) => {
              if (!entry) return;
              timings.batchImages += 1;
              if (entry.original !== null && entry.text !== null && entry.text !== entry.original) edits[index] = { name: names[index], original: entry.original, text: entry.text };
            });
            const pending = files.map((_, index) => index).filter((index) => !batched?.[index]);
            // The label file, then (when it has rows) prepare. Started one image ahead; rejections are read when awaited.
            const readAhead = (index: number) => {
              const entry = (async () => {
                const readStart = performance.now();
                let original: string;
                try { original = await readTextFileByName(directory, names[index]); }
                catch (error) { if (isNotFoundError(error)) return null; throw error; }
                finally { timings.prepareMs += performance.now() - readStart; }
                if (!original.trim()) return null;
                const prepareStart = performance.now();
                const prepared = options.prepare(files[index]);
                prepared.then(() => { timings.prepareMs += performance.now() - prepareStart; }, () => undefined);
                return { original, prepared };
              })();
              entry.catch(() => undefined);
              return entry;
            };
            // ponytail: one image ahead; more would keep more decoded images in memory for little gain.
            let ahead = pending.length ? readAhead(pending[0]!) : null;
            for (const [position, index] of pending.entries()) {
              const file = files[index]!;
              throwIfOperationCancelled(operation?.signal);
              step?.update({ detail: `Processing images · ${file.name}`, current: files.length - pending.length + position, total: files.length });
              let mark = performance.now();
              const entry = await ahead!;
              ahead = position + 1 < pending.length ? readAhead(pending[position + 1]!) : null;
              if (!entry) { timings.waitMs += performance.now() - mark; continue; }
              const { original } = entry;
              let text: string | null;
              try {
                const prepared = await entry.prepared;
                const now = performance.now();
                timings.waitMs += now - mark;
                mark = now;
                text = await options.transform(file, original, prepared);
                timings.transformMs += performance.now() - mark;
              }
              catch (error) {
                throwIfOperationCancelled(operation?.signal);
                failures.push({ fileName: file.name, reason: error instanceof Error ? error.message : String(error) });
                continue;
              }
              if (text !== null && text !== original) edits[index] = { name: names[index], original, text };
            }
            throwIfOperationCancelled(operation?.signal);
            const changed = edits.filter((edit): edit is LabelFileEdit => edit !== undefined);
            const backupPath = changed.length && !options.dryRun ? await commitLabelFileEdits(folder, changed, options.backupPrefix, operation, { timings, steps: { first: 2, total: 4 } }) : null;
            for (const key of ["waitMs", "prepareMs", "transformMs"] as const) timings[key] = Math.round(timings[key]);
            timings.totalMs = Math.round(performance.now() - startedAt);
            outcome = { total: requested.length, changed: changed.length, backupPath: backupPath && `${folder.name}/${backupPath}`, failures, timings, ...(backupPath ? { saves: detectionBatchSaves(folder, changed) } : {}) };
            if (options.dryRun) {
              outcome.plan = { folder, imageFolder: session.imageFolderHandle as FileSystemDirectoryHandle | null, fileNames: allFiles.map((file) => file.name), edits: changed, backupPrefix: options.backupPrefix };
            }
          });
        });
        return outcome;
      },

      async planDetectionLabelWrites(texts, backupPrefix): Promise<LabelFilePlan> {
        const { session } = input.state;
        const folder = session.labelFolderHandle;
        if (session.workflow !== "detection" || !folder) throw new Error("Connect a Detection label folder first.");
        const edits: LabelFileEdit[] = [];
        for (const { image, text } of texts) {
          const name = detectionFileName(image);
          let original: string | null = null;
          try { original = await readTextFileByName(folder as unknown as DirectoryHandleLike, name); }
          catch (error) { if (!isNotFoundError(error)) throw error; }
          if (original !== text) edits.push({ name, original, text });
        }
        assertLabelEditsUnshared(session.imageFiles, edits);
        return { folder, imageFolder: session.imageFolderHandle as FileSystemDirectoryHandle | null, fileNames: session.imageFiles.map((file) => file.name), edits, backupPrefix };
      },

      async commitLabelFilePlan(plan, signal): Promise<string | null> {
        let backupPath: string | null = null;
        await enqueueOperation(async () => {
          const { session } = input.state;
          if (session.workflow !== "detection" || session.labelFolderHandle !== plan.folder || session.imageFolderHandle !== plan.imageFolder
            || session.imageFiles.map((file) => file.name).join("\n") !== plan.fileNames.join("\n")) {
            throw new Error("The folder or its images changed since the dry run. Run it again.");
          }
          if (!plan.edits.length) return;
          await runTrackedOperation({ title: "Writing previewed label changes", detail: `${plan.edits.length} files · ${plan.folder.name}`, stoppedMessage: "Stopped; original label files restored.", signal }, async (operation) => {
            await saveBeforeLabelSwitch();
            for (const edit of plan.edits) {
              throwIfOperationCancelled(operation?.signal);
              let current: string | null = null;
              try { current = await readTextFileByName(plan.folder as unknown as DirectoryHandleLike, edit.name); }
              catch (error) { if (!isNotFoundError(error)) throw error; }
              if (current !== edit.original) throw new Error(`${edit.name} changed since the dry run. Run it again.`);
            }
            const written = await commitLabelFileEdits(plan.folder, plan.edits, plan.backupPrefix, operation);
            backupPath = `${plan.folder.name}/${written}`;
          });
        });
        return backupPath;
      },

      async previewClassRemap(folder, rule, signal): Promise<ClassRemapPlan | null> {
        let plan: ClassRemapPlan | null = null;
        await enqueueOperation(async () => {
          const { session } = input.state;
          if (session.workflow !== "detection" || session.labelFolderHandle !== folder) throw new Error("The active Detection label folder changed. Preview again.");
          const fileNames = session.imageFiles.map((file) => file.name);
          const conflicts = annotationConflicts(session.imageFiles, "detection");
          const skipped: ClassRemapPlan["skipped"] = [];
          const imageName = session.currentImageFile?.name;
          const documentStatus = getCurrentDocumentStatus(input.state);
          const pendingName = imageName && ["dirty", "error"].includes(documentStatus?.phase ?? "") ? detectionFileName(imageName) : null;
          const pendingText = pendingName ? (connectedDeps?.canvasController as RuntimeCanvasController).raw.getLabelsAsYolo() : null;
          await runTrackedOperation({ title: "Previewing class changes", detail: `All images · ${folder.name}`, stoppedMessage: "Class preview stopped. No files changed.", signal }, async (operation) => {
            const edits: LabelFileEdit[] = [];
            const originals: ClassRemapPlan["originals"] = [];
            const changes = new Map<string, { from: string; to: string; count: number }>();
            let changedCount = 0;
            for (const [index, image] of fileNames.entries()) {
              throwIfOperationCancelled(operation?.signal);
              const name = detectionFileName(image);
              const conflictingImages = conflicts.get(annotationPathKey(name));
              if (conflictingImages) {
                if (image === imageName && pendingName) assertAnnotationOutputUnshared(name, conflictingImages);
                skipped.push({ image, workflow: "detection", success: false, paths: [outputPath(folder, name, pathOf)], conflictingImages });
                continue;
              }
              operation?.update({ detail: `Checking ${name}`, current: index, total: fileNames.length });
              let original: string | null = null;
              try { original = await readTextFileByName(folder as unknown as DirectoryHandleLike, name); }
              catch (error) { if (!isNotFoundError(error)) throw error; }
              originals.push({ name, original });
              const source = name === pendingName ? pendingText! : original ?? "";
              let result;
              try { result = remapYoloClassIds(source, rule); }
              catch (error) { throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`); }
              if (result.changedCount || name === pendingName && source !== original) edits.push({ name, original, text: result.text });
              changedCount += result.changedCount;
              for (const change of result.changes) {
                const existing = changes.get(change.from);
                changes.set(change.from, { ...change, count: change.count + (existing?.count ?? 0) });
              }
            }
            plan = { folder, imageFolder: session.imageFolderHandle, imageName, documentRevision: documentStatus?.revision, fileNames, originals, edits, skipped, changedCount,
              changes: [...changes.values()].sort((a, b) => Number(a.from) - Number(b.from)) };
          });
        });
        return plan;
      },

      async applyClassRemap(plan, signal): Promise<string | null> {
        let backupPath: string | null = null;
        await enqueueOperation(async () => {
          const { session } = input.state;
          if (session.workflow !== "detection" || session.labelFolderHandle !== plan.folder || session.currentImageFile?.name !== plan.imageName
            || session.imageFolderHandle !== plan.imageFolder
            || getCurrentDocumentStatus(input.state)?.revision !== plan.documentRevision
            || session.imageFiles.map((file) => file.name).join("\n") !== plan.fileNames.join("\n")) {
            throw new Error("Labels or the active folder changed since preview. Preview again.");
          }
          if (!plan.changedCount) return;
          await runTrackedOperation({ title: "Changing label class IDs", detail: `All images · ${plan.folder.name}`, stoppedMessage: "Class change stopped; original label files restored.", signal }, async (operation) => {
            for (const edit of plan.originals) {
              throwIfOperationCancelled(operation?.signal);
              let current: string | null = null;
              try { current = await readTextFileByName(plan.folder as unknown as DirectoryHandleLike, edit.name); }
              catch (error) { if (!isNotFoundError(error)) throw error; }
              if (current !== edit.original) throw new Error(`${edit.name} changed on disk since preview. Preview again.`);
            }
            backupPath = await commitLabelFileEdits(plan.folder, plan.edits, "class-remap", operation);
          });
        });
        return backupPath;
      },

      async navigateImage(direction: number): Promise<void> {
        await enqueueOperation(async () => {
          const imageFiles = input.state.session.imageFiles;
          if (imageFiles.length === 0) {
            return;
          }

          const currentImageName = input.state.session.currentImageFile?.name ?? "";
          const currentIndex = imageFiles.findIndex((fileHandle) => fileHandle.name === currentImageName);
          const startIndex = currentIndex === -1 ? 0 : currentIndex;

          let nextIndex = startIndex + direction;
          if (nextIndex >= imageFiles.length) {
            nextIndex = 0;
          }
          if (nextIndex < 0) {
            nextIndex = imageFiles.length - 1;
          }

          const nextFile = imageFiles[nextIndex];
          await runTrackedOperation({
            title: "Loading image",
            detail: `Preparing ${nextFile.name}`,
            stoppedMessage: "Loading image stopped."
          }, async (operation) => {
            await syncAfterImageLoad(nextFile, operation);
          });
        });
      },

      async loadImage(fileHandle: FileHandleLike): Promise<void> {
        await enqueueOperation(async () => {
          await runTrackedOperation({
            title: "Loading image",
            detail: `Preparing ${fileHandle.name}`,
            stoppedMessage: "Loading image stopped."
          }, async (operation) => {
            await syncAfterImageLoad(fileHandle, operation);
          });
        });
      },

      async decodeImageForAutomation(fileHandle: FileHandleLike): Promise<HTMLImageElement> {
        return decodeImage(fileHandle);
      },

      async readDetectionLabels(imageFileName: string): Promise<string> {
        const folder = input.state.session.labelFolderHandle as unknown as DirectoryHandleLike | null;
        if (!folder) {
          return "";
        }
        const fileName = detectionFileName(imageFileName);
        try {
          return await readTextFileByName(folder, fileName);
        } catch (error: unknown) {
          if (isNotFoundError(error)) {
            return "";
          }
          throw error;
        }
      },

      async readSegmentationLabels(imageFileName, width, height) {
        const session = input.state.session;
        let snapshot: import("../features/segmentation/types.js").SegmentationDocumentSnapshot | null = null;
        // Reuse the PNG/YOLO/COCO/LabelMe loader with isolated state; never navigate or overwrite current edits.
        const reader = createImageSessionService({
          imageFolderHandle: session.imageFolderHandle as unknown as DirectoryHandleLike | null,
          labelFolderHandle: null,
          segmentationLabelFolderHandle: session.segmentationLabelFolderHandle as unknown as DirectoryHandleLike | null,
          imageFiles: [], imageWorkflowStatus: new Map(), currentImageFile: null,
          currentImage: { width, height }, currentLoadToken: 0, isAutoSaveEnabled: false,
          workflow: "segmentation", segmentationAnnotationType: session.segmentationAnnotationType,
          segmentationSourceFormat: session.segmentationSourceFormat, segmentationExportFormat: session.segmentationExportFormat,
          classFiles: [], classNames: session.classNames, saveTimeout: null
        }, {
          decodeImage: async () => null, readCurrentLabelsAsYolo: () => "", readCurrentSegmentationSnapshot: () => null,
          applyLoadedYolo: () => {}, applyLoadedSegmentationSnapshot: (loaded) => { snapshot = loaded; }, clearPendingSaveTimeout: () => {}
        });
        await reader.loadLabels(imageFileName, 0);
        return snapshot;
      },

      async writeDetectionLabels(imageFileName: string, yoloData: string): Promise<void> {
        const folder = input.state.session.labelFolderHandle as unknown as DirectoryHandleLike | null;
        if (!folder) {
          throw new Error("Load a Detection label folder before running automation");
        }
        const { session } = input.state;
        if (automationFiles !== session.imageFiles) {
          automationFiles = session.imageFiles;
          automationConflicts = annotationConflicts(automationFiles, "detection");
        }
        const output = annotationOutput(session, imageFileName, "detection", automationConflicts);
        assertAnnotationOutputUnshared(output.paths[0]!, output.conflictingImages);
        const trimmed = yoloData.trim();
        await writeTextFileByName(folder, output.paths[0]!, trimmed);
        queueReview([imageFileName], true);
        const status = input.state.session.imageWorkflowStatus.get(imageFileName) ?? createEmptyImageWorkflowStatus();
        status.detection.hasAnnotation = trimmed.length > 0;
        input.state.session.imageWorkflowStatus.set(imageFileName, status);
      },

      async loadClassNamesFromFile(fileHandle: FileHandleLike): Promise<void> {
        await loadClassNamesIntoState(fileHandle as FileHandle, input.state);
        if (connectedDeps) {
          const uiManager = connectedDeps.uiManager as RuntimeUiManager;
          (connectedDeps.canvasController as RuntimeCanvasController).refreshClassColors?.();
          uiManager.renderClassFileSelect();
          uiManager.updateLabelList();
        }
      },

      async setClassColor(classId: string, color: string): Promise<void> {
        const file = input.state.session.selectedClassFile;
        if (!file || !connectedDeps) return;
        const uiManager = connectedDeps.uiManager as RuntimeUiManager;
        try {
          await enqueueOperation(async () => {
            const rows = await readClassFileRowsForEditor(file);
            const row = rows.find((item) => item.id === classId);
            if (row) row.color = color;
            else rows.push({ id: classId, name: input.state.session.classNames.get(classId) ?? `class ${classId}`, color });
            const result = await validateAndSaveClassRowsToFileHandle(file, rows);
            if (!result.saved) throw new Error("Unable to save class color. Check the class ID and color.");
            if (input.state.session.selectedClassFile === file) await this.loadClassNamesFromFile(file);
            uiManager.notify("Class color saved.");
          });
        } finally {
          uiManager.updateLabelList();
        }
      },

      async showClassFileContent(): Promise<void> {
        if (!connectedDeps) {
          return;
        }

        if ((connectedDeps.uiManager as RuntimeUiManager).elements.classFileSelect.value === CREATE_NEW_CLASS_FILE_VALUE) {
          const created = await this.createNewClassFile();
          if (!created) return;
        }

        if (!input.state.session.selectedClassFile) {
          const firstClassFile = input.state.session.classFiles[0] ?? null;
          if (!firstClassFile) {
            (connectedDeps.uiManager as RuntimeUiManager).notify("Please select a class file first.");
            return;
          }
          await this.loadClassNamesFromFile(firstClassFile);
        }

        if (!input.state.session.selectedClassFile) {
          return;
        }

        const rows = await readClassFileRowsForEditor(input.state.session.selectedClassFile as FileHandleLike);
        const uiManager = connectedDeps.uiManager as RuntimeUiManager;
        uiManager.elements.classFileEditorBody.innerHTML = "";
        rows.forEach((row) => {
          uiManager.elements.classFileEditorBody.appendChild(createClassFileEditorRow(document, row));
        });
        uiManager.showClassFileContentModal();
      },

      async saveClassFileContent(): Promise<void> {
        if (!input.state.session.selectedClassFile || !connectedDeps) {
          return;
        }

        const uiManager = connectedDeps.uiManager as RuntimeUiManager;
        const rows: ClassFileRow[] = Array.from(uiManager.elements.classFileEditorBody.querySelectorAll("tr")).map((row) => {
          const idInput = row.querySelector<HTMLInputElement>(".class-id-input");
          const nameInput = row.querySelector<HTMLInputElement>(".class-name-input");
          const colorInput = row.querySelector<HTMLInputElement>(".class-color-input");
          return {
            id: idInput?.value ?? "",
            name: nameInput?.value ?? "",
            color: colorInput?.value
          };
        });

        const result = await validateAndSaveClassRowsToFileHandle(input.state.session.selectedClassFile as FileHandleLike, rows);
        if (!result.saved) {
          uiManager.notify("Unable to save class file. Please fix highlighted rows.");
          return;
        }

        await this.loadClassNamesFromFile(input.state.session.selectedClassFile);
        uiManager.notify("Class file saved.");
      },

      addNewClassRow(): void {
        if (!connectedDeps) {
          return;
        }
        const tbody = (connectedDeps.uiManager as RuntimeUiManager).elements.classFileEditorBody;
        tbody.appendChild(createClassFileEditorRow(document, { id: "", name: "" }));
      },

      async createNewClassFile(): Promise<boolean> {
        if (!input.state.session.classInfoFolderHandle) {
          await this.loadDefaultClassInfo();
        }
        const folderHandle = (input.state.session.classInfoFolderHandle ?? input.state.session.labelFolderHandle) as DirectoryHandleLike | null;
        if (!folderHandle || !connectedDeps) {
          (connectedDeps?.uiManager as RuntimeUiManager | undefined)?.notify("Open a dataset or connect a Class Info folder first.");
          return false;
        }

        const uiManager = connectedDeps.uiManager as RuntimeUiManager;
        // In the profile's Class Info folder, new files go to the folder chosen in the folder manager.
        const target = await classSaveFolder(folderHandle);
        const inTarget = input.state.session.classFiles.map(classFilePath)
          .filter((path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "") === target.prefix)
          .map((path) => path.slice(target.prefix.length));
        const fileName = await uiManager.promptForClassFileName("classes", inTarget);
        if (!fileName) {
          uiManager.renderClassFileSelect();
          return false;
        }
        let created: FileHandleLike | null = null;
        await enqueueOperation(async () => { created = await createAndSelectClassFile(target, fileName); });
        if (created) return true;
        uiManager.notify("A class file with this name already exists.");
        uiManager.renderClassFileSelect();
        return false;
      },

      async createClassFile(name, content) {
        let created: FileHandleLike | null = null;
        await enqueueOperation(async () => {
          if (!input.state.session.classInfoFolderHandle) await this.loadDefaultClassInfo();
          const folder = (input.state.session.classInfoFolderHandle ?? input.state.session.labelFolderHandle) as DirectoryHandleLike | null;
          if (!folder) throw new Error("Open a dataset or connect a Class Info folder first.");
          // Only agents call this: in the profile's Class Info folder their files go to its Agent subfolder.
          created = await createAndSelectClassFile(await classSaveFolder(folder, AGENT_PRESET_FOLDER), name, content);
        });
        return created;
      },

      /** Deletes the chosen class file from its folder after a confirm; label files are not touched. */
      async deleteSelectedClassFile(): Promise<boolean> {
        const uiManager = connectedDeps?.uiManager as RuntimeUiManager | undefined;
        const file = input.state.session.selectedClassFile;
        const folder = currentClassFolder() as (DirectoryHandleLike & { removeEntry?(name: string): Promise<void> }) | null;
        if (!file || !folder) { uiManager?.notify("Choose a class file to delete."); return false; }
        if (!folder.removeEntry) { uiManager?.notify("This folder does not allow deleting files."); return false; }
        if (!input.windowRef.confirm?.(`Delete class file "${classFilePath(file)}"?\n\nLabel files are not changed.`)) return false;
        const { parent, name } = await locateClassFile(folder, classFilePath(file));
        await (parent as DirectoryHandleLike & { removeEntry(name: string): Promise<void> }).removeEntry(name);
        input.state.session.selectedClassFile = null;
        await refreshClassFileStateFromAvailableFolder();
        uiManager?.notify(`Deleted class file "${file.name}".`);
        return true;
      },

      async refreshClassFiles(moves?: ReadonlyArray<{ from: string; to: string }>): Promise<void> {
        await refreshClassFileStateFromAvailableFolder(null, true, moves);
      }
    };

  return fileSystem;
}

export async function loadClassNamesIntoState(fileHandle: FileHandle, state: AppState): Promise<ReadClassNamesResult> {
  const result = await readClassNamesFromFileHandle(fileHandle);
  state.session.classNames = result.classNames;
  state.session.classColors = result.classColors;
  setClassColorOverrides(result.classColors);
  state.session.selectedClassFile = fileHandle;
  return result;
}

export async function createClassFileInFolder(
  folderHandle: DirectoryHandleLike,
  inputName: string
): Promise<void> {
  await createNewClassFile(folderHandle, inputName);
}
