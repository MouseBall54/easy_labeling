import type { AppState } from "../app/state.js";
import { isOperationCancelledError, throwIfOperationCancelled } from "../app/operation.js";
import { parseNonNegativeClassId } from "../domain/class-id.js";
import {
  automationLibraryChanges,
  createEmptyAutomationLibrary,
  createDatasetAutomationLibrary,
  createPresetFileDocument,
  deleteLayoutFromLibrary,
  loadAutomationProfileFiles,
  loadAutomationLibrary,
  mergeNewestAutomationLibraries,
  mergePresetFileDocument,
  resolveAutomationSelectionId,
  saveAutomationLibrary,
  upsertById
} from "../features/automation/automation-library-service.js";
import { cropImageElementToPngDataUrl, imageElementToImageData, pngDataUrlToImageData } from "../features/automation/image-data.js";
import { canPreprocessNatively, nativeAutomationPixels, type NativeAutomationPixels } from "../features/automation/native-automation-pixels.js";
import { grayImageElement, isOpaque } from "../features/images/gray-image.js";
import { grayBytesToRgba } from "../features/segmentation/native-preprocessing.js";
import { normalizeSegmentationPreprocessingConfig, preprocessSegmentationImage, type SegmentationPreprocessingConfig } from "../features/segmentation/preprocessing.js";
import { calculateLayoutAnchor, validateBoxLayout } from "../features/automation/layout.js";
import { DEFAULT_MULTIPLE_DETECTION_SETTINGS, parseAutomationLibrary, serializeAutomationLibrary, validatePreprocessingSettings } from "../features/automation/preset-codec.js";
import { intersectionOverUnion } from "../features/automation/matching-candidates.js";
import { getRectBounds } from "../features/canvas/arrange.js";
import { ensureAnnotationId, isRectObject } from "../features/canvas/fabric-types.js";
import {
  createTemplateMatchingService,
  requireAcceptedMatch,
  type TemplateMatchInput,
  type TemplateMatchingService
} from "../features/automation/template-matching-service.js";
import {
  createTemplateWorkspace,
  type TemplateMatchContextRequest,
  type TemplateWorkspaceInteractionMode
} from "../features/automation/template-workspace.js";
import {
  AUTOMATION_SCHEMA_VERSION,
  TEMPLATE_SCHEMA_VERSION,
  type AutomationLibraryDocument,
  type AutomationPreset,
  type BoxLayout,
  type ExistingLabelsPolicy,
  type PixelPoint,
  type PixelRect,
  type TemplateAsset,
  type TemplatePreprocessingSettings,
  type TemplateMatchCandidate,
  type TemplateMatchResult,
  type TemplateMatchingMode,
  type TemplateMatchingSettings,
  type MultipleDetectionSettings,
  type AutomationOutputMode,
} from "../features/automation/types.js";
import type { FileHandleLike } from "../types/files.js";
import type { DirectoryHandleLike } from "../types/files.js";
import { AGENT_PRESET_FOLDER, isAgentPresetFile, openProfilePresetFolder, presetFolderOf } from "../features/presets/profile-presets.js";
import { createAutomationBatchController } from "./automation-batch-controller.js";
import type { BatchSummary } from "../features/automation/batch.js";
import { createAutomationLayoutPreview } from "./automation-layout-preview.js";
import { createAutomationPresetForm } from "./automation-preset-form.js";
import type { RuntimeCanvasController } from "./canvas-controller-adapter.js";
import type { RuntimeFileSystem } from "./file-system-adapter.js";
import type { RuntimeOperationHandle, RuntimeUiManager } from "./ui-manager-adapter.js";

/** What a preset run on the current image did (read by src/bootstrap/agent-tools-auto.ts). */
export interface AutomationRunOutcome {
  preset: string;
  applied: boolean;
  /** The preset keeps existing labels and the image has some. */
  skipped?: string;
  annotationIds?: string[];
  discardedOutOfBounds?: number;
  /** Not applied (a preview): the best match of a layout preset, or every candidate of a multiple-boxes preset. */
  match?: {
    score: number; x: number; y: number; width: number; height: number; layout: string | null;
    /** Best score of a place not overlapping the match (accurate mode), for how distinctive the template is. */
    secondScore?: number | null;
    layoutAnchor?: PixelPoint | null;
    layoutBoxes?: number;
    /** Layout boxes that would fall past the image edges (dropped when applied). */
    layoutBoxesOutside?: number;
  };
  candidates?: Array<{ score: number; x: number; y: number; width: number; height: number; classId: string }>;
}

/** Saved automation presets, run on the current image as the Run on current image button does. */
export interface AutomationAgentApi {
  library(): {
    presets: Array<{ name: string; outputMode: string; layout: string | null; classId: string | null; minimumScore: number; existingLabels: string } & PresetOwnership>;
    layouts: Array<{ name: string; boxCount: number } & PresetOwnership>;
  };
  runPreset(name: string, options: { apply: boolean }): Promise<AutomationRunOutcome>;
  /** An ad hoc template from a region of the current image (Template Matching Setup's engine, default settings). */
  findSimilar(options: SimilarSearch): Promise<SimilarOutcome>;
  /** A template cut from a decoded image, for matchImage. */
  cutTemplate(image: HTMLImageElement, roi: PixelRect): Promise<ImageData>;
  /** Every match of each template on any decoded image, over `minimumScore` (find_similar's engine; nothing is drawn). */
  matchImage(image: HTMLImageElement, templates: readonly ImageData[], options: { minimumScore: number; blurKernelSize: number; signal: AbortSignal }): Promise<TemplateMatchCandidate[][]>;
  /** Places a saved layout with its first box's top-left at `anchor` (default: where it was saved), as Apply layout does. */
  applyLayout(name: string, options: { anchor?: PixelPoint; replaceExisting: boolean }): { layout: string; anchor: PixelPoint; annotationIds: string[]; discardedOutOfBounds: number };
  /** Saves boxes of the current image as a layout, as Save layout does (`overwrite` replaces one with that name). */
  saveLayout(name: string, options: { boxes: "selected" | "all" | readonly string[]; overwrite: boolean }): Promise<{ layout: string; boxCount: number; sourceAnchor: PixelPoint; overwritten: boolean; fileName: string | null }>;
  /** Saves a template matching preset as Template Matching Setup's Save does, into the profile's Agent folder. */
  savePreset(spec: AgentPresetSpec): Promise<AutomationPresetSummary & { overwritten: boolean; previous: AutomationPresetSummary | null }>;
  presetDetails(name: string): AutomationPresetSummary;
  /** The Run on all images batch as a dry run on these images: its summary and the label text each matched image would get. */
  presetFolderDryRun(name: string, files: readonly FileHandleLike[]): Promise<{ summary: BatchSummary; texts: Array<{ image: string; text: string }> }>;
  layoutDetails(name: string): { name: string; sourceImage: string; sourceImageSize: { width: number; height: number }; sourceAnchor: PixelPoint; boxes: Array<{ classId: string; relativeX: number; relativeY: number; width: number; height: number }> } & PresetOwnership;
}

export interface SimilarSearch {
  roi: PixelRect;
  classId: string;
  minimumScore: number;
  maximumDetections: number;
  /** Drop matches that overlap an existing box (IoU >= 0.3), such as the template box itself. */
  skipOverlapping: boolean;
  apply: boolean;
  /** Cut the template from this image of the folder instead of the current one (roi in its pixels). */
  templateImage?: string;
  /** Gaussian blur kernel (odd, 1..99) before matching; 0 turns blur off. Default: Template Matching Setup's 13. */
  blurKernelSize?: number;
  mode?: TemplateMatchingMode;
  /** Search only this part of the current image. */
  searchRoi?: PixelRect | null;
  /** Matches overlapping a better one at this IoU or more are dropped (default 0.3). */
  nmsIou?: number;
  /** Pixels added on each side of every match box. */
  paddingX?: number;
  paddingY?: number;
}

export interface SimilarOutcome {
  applied: boolean;
  /** Matches over the minimum score, best first, minus the overlapping ones when skipOverlapping. */
  candidates: Array<{ score: number; x0: number; y0: number; x1: number; y1: number }>;
  overlappingExisting: number;
  /** True when more matches passed than maximumDetections allowed: raise it to see them. */
  hitLimit: boolean;
  annotationIds?: string[];
  discardedOutOfBounds?: number;
}

/** Template Matching Setup's defaults (automation-preset-form.ts reset()). */
const SIMILAR_PREPROCESSING: TemplatePreprocessingSettings = {
  grayscale: true, gaussianBlurEnabled: true, blurKernelSize: 13, blurSigma: 0, gaussianNoiseEnabled: false, gaussianNoiseSigma: 0, gaussianNoiseSeed: 1
};
/** Overlap with an existing box at which find_similar treats a match as already labelled. */
const SIMILAR_OVERLAP_IOU = 0.3;
// Same upper bound as the panel's Maximum detections.
const MAX_SIMILAR_MATCHES = 10000;

export interface AutomationController {
  readonly agent: AutomationAgentApi;
  bind(): void;
  refreshLibrary(options?: { selectFirst?: boolean }): Promise<void>;
  prepareMatchingEngine(): Promise<void>;
  showSelectedLayoutPreview(): void;
  hideSelectedLayoutPreview(): void;
  dispose(): void;
}

/** What save_template_preset gives: Template Matching Setup's fields; absent ones take the Setup's defaults. */
export interface AgentPresetSpec {
  name: string;
  /** Template region, in the pixels of the current image or of `templateImage`. */
  roi: PixelRect;
  templateImage?: string;
  outputMode: AutomationOutputMode;
  /** Layout name or id (layout presets). */
  layout?: string | null;
  /** The layout anchor relative to the template's top-left; default as the Setup computes it when both come from one image. */
  anchorOffset?: PixelPoint | null;
  finalAdjustment?: PixelPoint;
  matching?: Partial<TemplateMatchingSettings>;
  boxes?: Partial<MultipleDetectionSettings>;
  preprocessing?: Partial<TemplatePreprocessingSettings>;
  existingLabels?: ExistingLabelsPolicy;
  /** Replace a preset of the same name in the Agent folder. */
  overwrite: boolean;
}

export interface AutomationPresetSummary extends PresetOwnership {
  name: string;
  outputMode: AutomationOutputMode;
  layout: string | null;
  anchorOffset: PixelPoint;
  finalAdjustment: PixelPoint;
  matching: TemplateMatchingSettings;
  boxes: MultipleDetectionSettings;
  existingLabels: ExistingLabelsPolicy;
  template: { sourceImage: string; sourceImageSize: { width: number; height: number }; roi: PixelRect; preprocessing: TemplatePreprocessingSettings } | null;
  fileName: string | null;
}

/** A profile preset file's subfolder (null when it is not a profile file) and whether agents may change it. */
export interface PresetOwnership {
  folder: string | null;
  agentOwned: boolean;
}

export interface AutomationWindow {
  confirm(message?: string): boolean;
  prompt(message?: string, defaultValue?: string): string | null;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  dispatchEvent(event: Event): boolean;
  URL: Pick<typeof URL, "createObjectURL" | "revokeObjectURL">;
  openEasyLabelingLibraryFile?: (kind: EasyLabelingLibraryFileKind, startIn?: FileSystemDirectoryHandle | null) => Promise<EasyLabelingLibraryFile | null>;
  listEasyLabelingLibraryFiles?: (kind: EasyLabelingLibraryFileKind) => Promise<EasyLabelingLibraryFile[]>;
  saveEasyLabelingLibraryFile?: (options: EasyLabelingLibraryFileSaveOptions) => Promise<{ filePath: string } | null>;
  getEasyLabelingProfileDirectory?: (kind: EasyLabelingProfileDirectoryKind) => Promise<FileSystemDirectoryHandle>;
}

function createId(prefix: string): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function readFinite(input: HTMLInputElement, field: string): number {
  const value = Number(input.value);
  if (!Number.isFinite(value)) {
    throw new Error(`${field} must be a finite number`);
  }
  return value;
}

function portableJsonFileName(name: string, fallback: string, kind: "layout" | "preset"): string {
  const stem = name.replace(/[^a-z0-9_-]+/gi, "-").replace(/^-+|-+$/g, "") || fallback;
  return `${stem}.${kind}.json`;
}

function setSelectOptions(
  documentRef: Document,
  select: HTMLSelectElement,
  items: readonly { id: string; name: string }[],
  placeholder: string,
  selectedId = "",
  fileNames?: ReadonlyMap<string, string>
): void {
  select.replaceChildren();
  const placeholderOption = documentRef.createElement("option");
  placeholderOption.value = "";
  placeholderOption.textContent = placeholder;
  select.appendChild(placeholderOption);
  items.forEach((item) => {
    const option = documentRef.createElement("option");
    option.value = item.id;
    option.textContent = item.name;
    option.selected = item.id === selectedId;
    const folder = presetFolderOf(fileNames?.get(item.id) ?? "");
    if (folder) option.dataset.folder = folder;
    select.appendChild(option);
  });
}

async function decodeDataUrlImage(dataUrl: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = dataUrl;
  await image.decode();
  return image;
}

export function createNativeImageData(data: Uint8ClampedArray, width: number, height: number): ImageData {
  const normalizedData = new Uint8ClampedArray(width * height * 4);
  normalizedData.set(data);
  return new ImageData(normalizedData, width, height);
}

export function createAutomationController(input: {
  state: AppState;
  canvasController: RuntimeCanvasController;
  fileSystem: RuntimeFileSystem;
  uiManager: RuntimeUiManager;
  documentRef: Document;
  windowRef: AutomationWindow;
  createMatchingService?: () => TemplateMatchingService;
}): AutomationController {
  const elements = input.uiManager.elements;
  let library = createEmptyAutomationLibrary();
  let profileLibrary = createEmptyAutomationLibrary();
  // Desktop app: presets and layouts are files in the profile folder (Template Presets, Layouts). Saving writes
  // what changed since the library was read; items an older version kept in the dataset file stay there until
  // edited (then they move to the profile folder) or deleted.
  let datasetLibrary = createEmptyAutomationLibrary();
  let savedLibrary = createEmptyAutomationLibrary();
  let profileFileNames = { presets: new Map<string, string>(), layouts: new Map<string, string>() };
  /** Ids of presets and layouts an agent saved since the last persist: new ones go to the profile's Agent folder. */
  const agentSaveIds = new Set<string>();
  let matchingService: TemplateMatchingService | null = null;
  let matchingWarmUpPromise: Promise<void> | null = null;
  let disposed = false;
  let activePresetId: string | null = null;
  let activeTemplateDataUrl: string | null = null;
  let templateRoiDirty = false;
  let layoutGhostVisible = false;
  let layoutSelectionArmed = false;
  let layoutOperationRunning = false;
  let lastTemplateMatchResult: TemplateMatchResult | null = null;
  let contextTemplateMatchIndex: number | null = null;
  const selectedTemplateMatchIndices = new Set<number>();
  const assignedTemplateMatchClasses = new Map<number, string>();
  const layoutOperationControls: Array<HTMLInputElement | HTMLSelectElement | HTMLButtonElement> = [
    elements.layoutSetupSelect,
    elements.layoutNameInput,
    elements.layoutCaptureScopeSelect,
    elements.newBoxLayoutBtn,
    elements.saveBoxLayoutBtn,
    elements.updateBoxLayoutBtn,
    elements.previewBoxLayoutBtn,
    elements.duplicateBoxLayoutBtn,
    elements.renameBoxLayoutBtn,
    elements.deleteBoxLayoutBtn,
    elements.applyBoxLayoutBtn,
    elements.applyBoxLayoutFromSetupBtn,
    elements.exportAutomationLibraryBtn,
    elements.importAutomationLibraryBtn
  ];

  const setTemplateMatchContextError = (error: unknown | null): void => {
    elements.templateMatchContextClassInput.classList.toggle("is-invalid", error !== null);
    elements.templateMatchContextClassError.hidden = error === null;
    elements.templateMatchContextClassError.textContent = error instanceof Error ? error.message : "";
  };

  const hideTemplateMatchContextMenu = (returnFocus = false): void => {
    contextTemplateMatchIndex = null;
    setTemplateMatchContextError(null);
    elements.templateMatchContextMenu.hidden = true;
    elements.templateMatchContextMenu.classList.remove("show");
    if (returnFocus) {
      elements.templateMatchingCanvas.focus();
    }
  };

  const setMatchingEngineStatus = (state: "loading" | "ready" | "error", text: string): void => {
    elements.matchingEngineStatus.dataset.state = state;
    const labels = elements.matchingEngineStatus.querySelectorAll<HTMLElement>("span");
    const label = labels[labels.length - 1];
    if (label) {
      label.textContent = text;
    } else {
      elements.matchingEngineStatus.textContent = text;
    }
  };

  const getMatchingService = (): TemplateMatchingService => {
    if (disposed) {
      throw new Error("Automation controller disposed");
    }
    matchingService ??= input.createMatchingService?.() ?? createTemplateMatchingService();
    return matchingService;
  };

  const getAutomationInputSource = (): "original" | "processed" => {
    const source = input.documentRef.getElementById("detectionAutomationInputSelect");
    return source instanceof HTMLSelectElement && source.value === "processed" ? "processed" : "original";
  };

  const prepareAutomationImageData = (imageData: ImageData): ImageData => {
    if (getAutomationInputSource() !== "processed") return imageData;
    const data = preprocessSegmentationImage({
      width: imageData.width,
      height: imageData.height,
      rgba: imageData.data
    }, input.canvasController.raw.getSegmentationPreprocessingConfig?.());
    return createNativeImageData(data, imageData.width, imageData.height);
  };

  /** The Preprocess panel's config when automation reads the Processed input, else null. */
  const automationProcessing = (): SegmentationPreprocessingConfig | null => getAutomationInputSource() === "processed"
    ? normalizeSegmentationPreprocessingConfig(input.canvasController.raw.getSegmentationPreprocessingConfig?.())
    : null;

  const nativePixelsImageData = (pixels: NativeAutomationPixels): ImageData =>
    new ImageData(grayBytesToRgba(pixels.gray, pixels.sourceRgba) as Uint8ClampedArray<ArrayBuffer>, pixels.width, pixels.height);

  /** The image automation matches against: natively when the desktop app can (see native-automation-pixels.ts). */
  const prepareAutomationTarget = async (image: HTMLImageElement): Promise<ImageData> => {
    const pixels = await nativeAutomationPixels(image, automationProcessing(), input.documentRef);
    return pixels ? nativePixelsImageData(pixels) : prepareAutomationImageData(imageElementToImageData(image, input.documentRef));
  };

  const imageDataCanvas = (imageData: ImageData): HTMLCanvasElement => {
    const canvas = input.documentRef.createElement("canvas");
    canvas.width = imageData.width;
    canvas.height = imageData.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas 2D context is unavailable");
    context.putImageData(imageData, 0, 0);
    return canvas;
  };

  const createAutomationWorkspaceImage = (image: HTMLImageElement): CanvasImageSource => {
    if (getAutomationInputSource() === "original") return image;
    return imageDataCanvas(prepareAutomationImageData(imageElementToImageData(image, input.documentRef)));
  };

  /** The Processed workspace image from native pixels: an opaque one as a decoded <img>, else a canvas. */
  const nativeWorkspaceImage = (pixels: NativeAutomationPixels): Promise<CanvasImageSource> =>
    !pixels.sourceRgba || isOpaque(pixels.sourceRgba)
      ? grayImageElement(pixels.gray, pixels.width, pixels.height)
      : Promise.resolve(imageDataCanvas(nativePixelsImageData(pixels)));

  let workspaceImageToken = 0;
  const setTemplateWorkspaceImage = (image: HTMLImageElement, roi: PixelRect | null = null): void => {
    const token = ++workspaceImageToken;
    const processing = automationProcessing();
    const setLabel = (text: string): void => { elements.templateMatchingInputSource.textContent = `Base input: ${text}`; };
    if (!processing || !canPreprocessNatively(processing)) {
      workspace.setImage(createAutomationWorkspaceImage(image), roi);
      setLabel(processing ? "Processed" : "Original");
      return;
    }
    // Desktop app: show the original at once and swap in the Processed image when Rust has computed it.
    workspace.setImage(image, roi);
    setLabel("Processed (preparing...)");
    void nativeAutomationPixels(image, processing, input.documentRef)
      .then((pixels) => pixels ? nativeWorkspaceImage(pixels) : createAutomationWorkspaceImage(image))
      .catch((error: unknown) => {
        console.warn("Native Processed workspace image failed; using the TS path.", error);
        return createAutomationWorkspaceImage(image);
      })
      .then((processed) => {
        if (token !== workspaceImageToken) return;
        workspace.replaceImage(processed);
        setLabel("Processed");
      });
  };

  const prepareMatchingEngine = (): Promise<void> => {
    if (matchingWarmUpPromise) {
      return matchingWarmUpPromise;
    }
    let service: TemplateMatchingService | null = null;
    setMatchingEngineStatus("loading", "Matching engine: Loading");
    matchingWarmUpPromise = Promise.resolve()
      .then(() => {
        service = getMatchingService();
        return service.warmUp();
      })
      .then(() => {
        setMatchingEngineStatus("ready", "Matching engine: Ready");
      })
      .catch((error: unknown) => {
        service?.terminate();
        if (matchingService === service) {
          matchingService = null;
        }
        matchingWarmUpPromise = null;
        const message = error instanceof Error ? error.message : "Engine initialization failed";
        elements.matchingEngineStatus.title = message;
        setMatchingEngineStatus("error", "Matching engine: Retry on use");
        throw error;
      });
    return matchingWarmUpPromise;
  };

  const matchWithRecovery = async (matchInput: TemplateMatchInput): Promise<TemplateMatchResult> => {
    try {
      return await getMatchingService().match(matchInput);
    } catch (error: unknown) {
      if (isOperationCancelledError(error)) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (!/worker|opencv|initializ|terminated/i.test(message)) {
        throw error;
      }
      matchingService?.terminate();
      matchingService = null;
      setMatchingEngineStatus("loading", "Matching engine: Recovering");
      const replacement = getMatchingService();
      await replacement.warmUp();
      setMatchingEngineStatus("ready", "Matching engine: Ready");
      return await replacement.match(matchInput);
    }
  };

  const runCancellableMatchingOperation = async (
    options: { title: string; detail: string; stoppedMessage: string },
    task: (operation: RuntimeOperationHandle) => Promise<void>
  ): Promise<void> => {
    const operation = input.uiManager.beginOperation({
      title: options.title,
      detail: options.detail,
      cancellable: true
    });
    const cancelMatching = (): void => matchingService?.cancelPending();
    operation.signal.addEventListener("abort", cancelMatching, { once: true });
    try {
      await task(operation);
      throwIfOperationCancelled(operation.signal);
    } catch (error: unknown) {
      if (!operation.signal.aborted && !isOperationCancelledError(error)) {
        throw error;
      }
      setMatchingEngineStatus("ready", "Matching engine: Ready");
      input.uiManager.notify(options.stoppedMessage);
    } finally {
      operation.signal.removeEventListener("abort", cancelMatching);
      operation.finish();
    }
  };

  const selectedLayout = (): BoxLayout | null => {
    return library.layouts.find((layout) => layout.id === elements.boxLayoutSelect.value) ?? null;
  };

  const selectedSetupLayout = (): BoxLayout | null => {
    return library.layouts.find((layout) => layout.id === elements.layoutSetupSelect.value) ?? null;
  };

  const selectedPreset = (): AutomationPreset | null => {
    return library.presets.find((preset) => preset.id === elements.automationPresetSelect.value) ?? null;
  };

  const layoutCaptureScope = (): "selected" | "all" => {
    return elements.layoutCaptureScopeSelect.value === "all" ? "all" : "selected";
  };

  const getLayoutCaptureCounts = (): { selected: number; all: number } => ({
    selected: input.canvasController.raw.getSelectedBoxCount(),
    all: input.canvasController.raw.getObjects("rect").length
  });

  const getLayoutCaptureCount = (): number => {
    const counts = getLayoutCaptureCounts();
    return layoutCaptureScope() === "all" ? counts.all : counts.selected;
  };

  const requireUniqueLayoutName = (name: string, exceptLayoutId?: string): string => {
    const normalizedName = name.trim();
    if (!normalizedName) {
      throw new Error("Layout name is required");
    }
    const duplicate = library.layouts.find((layout) => (
      layout.id !== exceptLayoutId && layout.name.trim().toLocaleLowerCase() === normalizedName.toLocaleLowerCase()
    ));
    if (duplicate) {
      throw new Error(`A layout named "${normalizedName}" already exists`);
    }
    return normalizedName;
  };

  const captureCurrentLayout = (name: string): BoxLayout => {
    return input.canvasController.raw.captureBoxLayout(
      name,
      input.state.session.currentImageFile?.name ?? "",
      layoutCaptureScope()
    );
  };

  const setupLayoutPreview = (): BoxLayout | null => {
    const savedLayout = selectedSetupLayout();
    if (savedLayout) {
      return savedLayout;
    }
    if (getLayoutCaptureCount() === 0) {
      return null;
    }
    return captureCurrentLayout(elements.layoutNameInput.value.trim() || "New layout preview");
  };

  const syncLayoutEditorState = (): void => {
    const layout = selectedSetupLayout();
    const counts = getLayoutCaptureCounts();
    const selectedOption = elements.layoutCaptureScopeSelect.querySelector<HTMLOptionElement>('option[value="selected"]');
    const allOption = elements.layoutCaptureScopeSelect.querySelector<HTMLOptionElement>('option[value="all"]');
    if (selectedOption) {
      selectedOption.textContent = `Selected Boxes (${counts.selected})`;
    }
    if (allOption) {
      allOption.textContent = `All Boxes (${counts.all})`;
    }

    const captureCount = getLayoutCaptureCount();
    const hasName = elements.layoutNameInput.value.trim().length > 0;
    elements.layoutEditorTitle.textContent = layout ? "Edit layout" : "New layout";
    elements.layoutEditorModeBadge.textContent = layout ? "Editing" : "New";
    elements.layoutEditorModeBadge.dataset.state = layout ? "editing" : "new";
    elements.layoutCaptureSummary.textContent = `Selected: ${counts.selected} / Total: ${counts.all} · Capturing: ${captureCount}`;
    elements.updateBoxLayoutBtn.textContent = layout ? `Recapture ${layout.boxes.length} → ${captureCount} boxes` : "Recapture boxes";
    elements.updateBoxLayoutBtn.title = "Replace this layout's saved boxes with labels from the capture scope. Use Rename to change only its name.";
    elements.saveBoxLayoutBtn.disabled = layout !== null || !hasName || captureCount === 0;
    elements.updateBoxLayoutBtn.disabled = layout === null || !hasName || captureCount === 0;
    elements.duplicateBoxLayoutBtn.disabled = layout === null;
    elements.renameBoxLayoutBtn.disabled = layout === null;
    elements.deleteBoxLayoutBtn.disabled = layout === null;
    elements.applyBoxLayoutFromSetupBtn.disabled = layout === null;
    if (layoutOperationRunning) {
      layoutOperationControls.forEach((control) => {
        control.disabled = true;
      });
    }
  };

  const enterNewLayoutMode = (): void => {
    const counts = getLayoutCaptureCounts();
    elements.layoutSetupSelect.value = "";
    elements.layoutNameInput.value = "";
    elements.layoutCaptureScopeSelect.value = counts.selected > 0 ? "selected" : "all";
    setLayoutSetupError(null);
    setLayoutOperationStatus("idle", "Ready to save a new layout");
    syncLayoutEditorState();
    renderLayoutPreview();
    elements.layoutNameInput.focus();
  };

  const layoutPreview = createAutomationLayoutPreview({
    state: input.state,
    elements,
    canvasController: input.canvasController,
    getSelectedLayout: selectedLayout,
    getSelectedSetupLayout: setupLayoutPreview,
    getGhostVisible: () => layoutGhostVisible
  });
  const renderLayoutGhostPreview = (): void => layoutPreview.renderGhost();
  const clearLayoutGhostPreview = (): void => layoutPreview.clearGhost();
  const renderLayoutPreview = (): void => layoutPreview.renderLibraryPreview();

  const refreshSelects = (selection?: { layoutId?: string; presetId?: string }): void => {
    const layoutId = selection?.layoutId ?? elements.boxLayoutSelect.value;
    const presetId = selection?.presetId ?? elements.automationPresetSelect.value;
    setSelectOptions(input.documentRef, elements.boxLayoutSelect, library.layouts, "Choose layout...", layoutId, profileFileNames.layouts);
    setSelectOptions(input.documentRef, elements.layoutSetupSelect, library.layouts, "Choose layout...", layoutId);
    setSelectOptions(input.documentRef, elements.templateLayoutSelect, library.layouts, "Choose layout...", layoutId, profileFileNames.layouts);
    setSelectOptions(input.documentRef, elements.automationPresetSelect, library.presets, "Choose preset...", presetId, profileFileNames.presets);
    setSelectOptions(input.documentRef, elements.templatePresetSelect, library.presets, "New preset...", presetId, profileFileNames.presets);
    elements.applyBoxLayoutBtn.disabled = !library.layouts.some((layout) => layout.id === layoutId);
    elements.applyBoxLayoutFromSetupBtn.disabled = elements.applyBoxLayoutBtn.disabled;
    elements.exportAutomationPresetBtn.disabled = !library.presets.some((preset) => preset.id === presetId);
    syncLayoutEditorState();
    renderLayoutGhostPreview();
  };

  const refreshSourceImageSelect = (): void => {
    const selectedName = input.state.session.currentImageFile?.name ?? "";
    elements.templateSourceImageSelect.replaceChildren();
    input.state.session.imageFiles.forEach((file) => {
      const option = input.documentRef.createElement("option");
      option.value = file.name;
      option.textContent = file.name;
      option.selected = file.name === selectedName;
      elements.templateSourceImageSelect.appendChild(option);
    });
  };

  const agentSaveOptions = (id: string) => agentSaveIds.has(id) ? { folder: AGENT_PRESET_FOLDER, onExists: "fail" as const } : undefined;
  const hasProfileFolders = () => typeof input.windowRef.getEasyLabelingProfileDirectory === "function";
  /** Refuses an agent change to a preset or layout kept outside the profile's Agent folder (the person's). */
  const requireAgentOwned = (kind: "preset" | "layout", id: string, name: string) => {
    if (!hasProfileFolders()) return;
    const fileName = (kind === "preset" ? profileFileNames.presets : profileFileNames.layouts).get(id);
    if (!isAgentPresetFile(fileName)) {
      throw new Error(`A ${kind} named "${name.trim()}" is kept outside the ${AGENT_PRESET_FOLDER} folder, so agents may not change it; choose another name.`);
    }
  };
  const persistLibrary = async (): Promise<void> => {
    try {
      await persistLibraryChanges();
    } finally {
      agentSaveIds.clear();
    }
  };
  const persistLibraryChanges = async (): Promise<void> => {
    const folder = input.state.session.imageFolderHandle;
    const [presetFolder, layoutFolder] = await Promise.all([
      openProfilePresetFolder(input.windowRef, "preset"),
      openProfilePresetFolder(input.windowRef, "layout")
    ]);
    if (!presetFolder || !layoutFolder) {
      if (!folder) {
        throw new Error("Load an image folder before saving automation settings");
      }
      await saveAutomationLibrary(
        folder as unknown as DirectoryHandleLike,
        createDatasetAutomationLibrary(library, profileLibrary)
      );
      return;
    }
    const changes = automationLibraryChanges(savedLibrary, library);
    for (const layout of changes.layouts) {
      const saved = await layoutFolder.save(layout.name, `${JSON.stringify(layout, null, 2)}\n`, profileFileNames.layouts.get(layout.id), agentSaveOptions(layout.id));
      if (!saved) throw new Error(`Layout "${layout.name}" was not saved.`);
      profileFileNames.layouts.set(layout.id, saved);
    }
    for (const preset of changes.presets) {
      const contents = serializeAutomationLibrary(createPresetFileDocument(library, preset.id));
      const saved = await presetFolder.save(preset.name, contents, profileFileNames.presets.get(preset.id), agentSaveOptions(preset.id));
      if (!saved) throw new Error(`Preset "${preset.name}" was not saved.`);
      profileFileNames.presets.set(preset.id, saved);
    }
    for (const [ids, files, target] of [
      [changes.deletedPresetIds, profileFileNames.presets, presetFolder],
      [changes.deletedLayoutIds, profileFileNames.layouts, layoutFolder]
    ] as const) {
      for (const id of ids) {
        const fileName = files.get(id);
        if (fileName) await target.remove(fileName);
        files.delete(id);
      }
    }
    // Deleting an item kept in the dataset file deletes it there, so it does not come back.
    const keptInDataset = (id: string) => !changes.deletedPresetIds.includes(id) && !changes.deletedLayoutIds.includes(id);
    if (folder && [...datasetLibrary.presets, ...datasetLibrary.layouts].some((item) => !keptInDataset(item.id))) {
      const presets = datasetLibrary.presets.filter((preset) => keptInDataset(preset.id) && keptInDataset(preset.layoutId ?? ""));
      datasetLibrary = {
        ...datasetLibrary,
        presets,
        layouts: datasetLibrary.layouts.filter((layout) => keptInDataset(layout.id)),
        templates: datasetLibrary.templates.filter((template) => presets.some((preset) => preset.templateId === template.id))
      };
      await saveAutomationLibrary(folder as unknown as DirectoryHandleLike, datasetLibrary);
    }
    savedLibrary = library;
  };

  const downloadJsonFile = (contents: string, fileName: string): void => {
    const blob = new Blob([contents], { type: "application/json" });
    const url = input.windowRef.URL.createObjectURL(blob);
    const anchor = input.documentRef.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    anchor.click();
    input.windowRef.URL.revokeObjectURL(url);
  };

  const saveJsonFile = async (
    kind: EasyLabelingLibraryFileKind,
    contents: string,
    fileName: string
  ): Promise<void> => {
    if (input.windowRef.saveEasyLabelingLibraryFile) {
      const result = await input.windowRef.saveEasyLabelingLibraryFile({
        kind,
        suggestedName: fileName,
        contents
      });
      if (result) {
        input.uiManager.notify(`Saved to ${result.filePath}`, 5000);
      }
      return;
    }
    downloadJsonFile(contents, fileName);
  };

  const setLayoutSetupError = (error: unknown | null): void => {
    elements.layoutSetupError.hidden = error === null;
    elements.layoutSetupError.textContent = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  };

  const setLayoutOperationStatus = (
    state: "idle" | "busy" | "success" | "error",
    message: string
  ): void => {
    elements.layoutOperationStatus.dataset.state = state;
    const label = elements.layoutOperationStatus.querySelector<HTMLElement>("span:last-child");
    if (label) {
      label.textContent = message;
    } else {
      elements.layoutOperationStatus.textContent = message;
    }
  };

  const yieldToUi = (): Promise<void> => new Promise((resolve) => {
    globalThis.setTimeout(resolve, 0);
  });

  const runLayoutOperation = async (
    sourceButton: HTMLButtonElement,
    pendingMessage: string,
    fallbackErrorMessage: string,
    operation: () => Promise<string> | string
  ): Promise<void> => {
    if (layoutOperationRunning) {
      return;
    }
    layoutOperationRunning = true;
    const disabledStates = layoutOperationControls.map((control) => control.disabled);
    layoutOperationControls.forEach((control) => {
      control.disabled = true;
    });
    sourceButton.setAttribute("aria-busy", "true");
    setLayoutSetupError(null);
    setLayoutOperationStatus("busy", pendingMessage);
    try {
      await yieldToUi();
      const successMessage = await operation();
      setLayoutOperationStatus("success", successMessage);
    } catch (error: unknown) {
      setLayoutSetupError(error);
      setLayoutOperationStatus(
        "error",
        error instanceof Error ? error.message : fallbackErrorMessage
      );
      input.uiManager.notify(error instanceof Error ? error.message : fallbackErrorMessage, 5000);
    } finally {
      layoutOperationRunning = false;
      layoutOperationControls.forEach((control, index) => {
        control.disabled = disabledStates[index] ?? false;
      });
      sourceButton.removeAttribute("aria-busy");
      syncLayoutEditorState();
      elements.applyBoxLayoutBtn.disabled = selectedLayout() === null;
      elements.applyBoxLayoutFromSetupBtn.disabled = selectedSetupLayout() === null;
    }
  };

  const enterCanvasEditMode = (): void => {
    elements.drawModeBtn.checked = false;
    elements.editModeBtn.checked = true;
    input.canvasController.raw.setMode("edit");
  };

  const showAppliedAnnotationsInTransform = (): void => {
    input.uiManager.setActiveTask("annotate");
    input.uiManager.setInspectorTab("transform");
    input.uiManager.updateLabelList();
    input.uiManager.syncWorkspaceState();
  };

  const applyLayout = async (layout: BoxLayout): Promise<string> => {
    enterCanvasEditMode();
    const total = layout.boxes.length;
    const applyInBatches = input.canvasController.raw.applyBoxLayoutInBatches;
    let result;
    if (total >= 250 && applyInBatches) {
      const operation = input.uiManager.beginOperation({
        title: "Applying layout",
        detail: "Preparing layout boxes",
        current: 0,
        total,
        cancellable: true,
        blockCanvas: false
      });
      try {
        await yieldToUi();
        result = await applyInBatches.call(input.canvasController.raw, layout, { ...layout.sourceAnchor }, {
          preserveOutOfBounds: true,
          signal: operation.signal,
          onProgress: (update) => operation.update(update)
        });
        operation.update({ detail: `${total.toLocaleString()} layout boxes applied`, current: total, total });
      } finally {
        operation.finish();
      }
    } else {
      result = input.canvasController.raw.applyBoxLayout(layout, { ...layout.sourceAnchor }, { preserveOutOfBounds: true });
    }
    layoutGhostVisible = false;
    clearLayoutGhostPreview();
    const discarded = result.discardedOutOfBoundsCount > 0
      ? ` ${result.discardedOutOfBoundsCount} outside the image removed.`
      : "";
    const message = `${result.annotationIds.length} boxes applied.${discarded}`;
    elements.layoutPlacementNotice.textContent = `${message} Undo is available.`;
    elements.layoutPlacementNotice.dataset.state = "applied";
    input.windowRef.dispatchEvent(new Event("easy-labeling:history-change"));
    showAppliedAnnotationsInTransform();
    return message;
  };

  const showSettingsError = (error: unknown): void => {
    elements.templateSettingsError.hidden = false;
    elements.templateSettingsError.textContent = error instanceof Error ? error.message : "Unable to update template settings";
  };

  const clearSettingsError = (): void => {
    elements.templateSettingsError.hidden = true;
    elements.templateSettingsError.textContent = "";
  };

  const presetForm = createAutomationPresetForm(elements);
  const readPreprocessing = presetForm.readPreprocessing;
  const readMatching = presetForm.readMatching;
  const readOutputMode = presetForm.readOutputMode;
  const readMultipleDetection = presetForm.readMultipleDetection;
  const syncOutputModeUi = presetForm.syncOutputMode;

  const invalidateTemplateMatch = (): void => {
    hideTemplateMatchContextMenu();
    lastTemplateMatchResult = null;
    selectedTemplateMatchIndices.clear();
    assignedTemplateMatchClasses.clear();
    elements.applyTemplateMatchBtn.disabled = true;
    elements.assignTemplateMatchClassBtn.disabled = true;
    elements.templateMatchSelectionSummary.textContent = "0 selected";
    presetForm.clearResult();
    workspace.setMatchResults([]);
    workspace.setLayoutPreview(null);
  };

  const workspace = createTemplateWorkspace({
    canvas: elements.templateMatchingCanvas,
    scroller: elements.templateWorkspaceScroller,
    stage: elements.templateWorkspaceStage,
    zoomInput: elements.templateWorkspaceZoomInput,
    zoomValue: elements.templateWorkspaceZoomValue,
    originalPreviewCanvas: elements.templateOriginalPreviewCanvas,
    processedPreviewCanvas: elements.templateProcessedPreviewCanvas,
    onMatchClicked: (index) => toggleTemplateMatchSelection(index),
    onMatchContextRequested: (request) => showTemplateMatchContextMenu(request),
    onRoiChanged: (roi) => {
      templateRoiDirty = true;
      activeTemplateDataUrl = null;
      invalidateTemplateMatch();
      setTemplateInteractionMode("edit-roi");
      const layout = library.layouts.find((candidate) => candidate.id === elements.templateLayoutSelect.value);
      if (layout) {
        elements.templateRelationXInput.value = String(Math.round(layout.sourceAnchor.x - roi.x));
        elements.templateRelationYInput.value = String(Math.round(layout.sourceAnchor.y - roi.y));
      }
      try {
        workspace.renderPreviews(readPreprocessing());
        clearSettingsError();
      } catch (error: unknown) {
        showSettingsError(error);
      }
    }
  });

  function setTemplateInteractionMode(mode: TemplateWorkspaceInteractionMode): void {
    const hasRoi = workspace.getRoi() !== null;
    const resolvedMode = mode === "edit-roi" && !hasRoi ? "template-roi" : mode;
    elements.templatePointerEditRoiRadio.disabled = !hasRoi;
    elements.templatePointerRoiRadio.checked = resolvedMode === "template-roi";
    elements.templatePointerEditRoiRadio.checked = resolvedMode === "edit-roi";
    elements.templatePointerSelectRadio.checked = resolvedMode === "select-results";
    workspace.setInteractionMode(resolvedMode);
  }

  const syncTemplateLayoutOpacity = (): void => {
    const percent = Math.max(0, Math.min(60, Number(elements.templateLayoutOpacityInput.value) || 0));
    elements.templateLayoutOpacityInput.value = String(percent);
    elements.templateLayoutOpacityValue.textContent = `${Math.round(percent)}%`;
    workspace.setLayoutPreviewOpacity(percent / 100);
  };

  const formatOffset = (value: number): string => Number.isInteger(value) ? String(value) : value.toFixed(2);

  const renderTemplateLayoutPreview = (): void => {
    const result = lastTemplateMatchResult;
    if (!result || readOutputMode() !== "layout-best-match") {
      workspace.setLayoutPreview(null);
      return;
    }

    const baseCoordinates = `Best ${(result.score * 100).toFixed(2)}% at X ${result.x}, Y ${result.y}`;
    const layout = library.layouts.find((candidate) => candidate.id === elements.templateLayoutSelect.value);
    if (!layout) {
      workspace.setLayoutPreview(null);
      elements.templateMatchCoordinates.textContent = `${baseCoordinates} | Choose a layout to preview`;
      elements.applyTemplateMatchBtn.disabled = true;
      return;
    }

    let relationOffset: { x: number; y: number };
    let manualOffset: { x: number; y: number };
    try {
      relationOffset = {
        x: readFinite(elements.templateRelationXInput, "Anchor Offset X"),
        y: readFinite(elements.templateRelationYInput, "Anchor Offset Y")
      };
      manualOffset = {
        x: readFinite(elements.templateManualXInput, "Final Adjustment X"),
        y: readFinite(elements.templateManualYInput, "Final Adjustment Y")
      };
    } catch {
      workspace.setLayoutPreview(null);
      elements.templateMatchCoordinates.textContent = `${baseCoordinates} | Enter valid layout offsets to preview`;
      elements.applyTemplateMatchBtn.disabled = true;
      return;
    }

    const anchor = calculateLayoutAnchor(result, { relationOffset, manualOffset });
    workspace.setLayoutPreview({
      matchPoint: { x: result.x, y: result.y },
      anchor,
      boxes: layout.boxes.map((box) => ({
        classId: box.classId,
        x: anchor.x + box.relativeX,
        y: anchor.y + box.relativeY,
        width: box.width,
        height: box.height
      }))
    });
    elements.templateMatchCoordinates.textContent = [
      baseCoordinates,
      `Layout ${layout.name}`,
      `Anchor offset (${formatOffset(relationOffset.x)}, ${formatOffset(relationOffset.y)})`,
      `Final (${formatOffset(manualOffset.x)}, ${formatOffset(manualOffset.y)})`,
      `Anchor X ${formatOffset(anchor.x)}, Y ${formatOffset(anchor.y)}`
    ].join(" | ");
    elements.applyTemplateMatchBtn.disabled = result.score < Number(elements.templateMinimumScoreInput.value);
  };

  const selectedMatchScope = (): boolean => elements.templateApplySelectedMatchesRadio.checked;

  const effectiveCandidateClassId = (index: number): string | null => {
    const assignedClassId = assignedTemplateMatchClasses.get(index);
    if (assignedClassId) {
      return assignedClassId;
    }
    if (!selectedMatchScope()) {
      return elements.templateMultipleClassIdInput.value.trim() || null;
    }
    return assignedTemplateMatchClasses.get(index)
      ?? (selectedTemplateMatchIndices.has(index) ? elements.templateMultipleClassIdInput.value.trim() || null : null);
  };

  const renderMultipleMatchSelection = (): void => {
    const candidates = lastTemplateMatchResult?.matches ?? [];
    const selectedScope = selectedMatchScope();
    elements.templateMatchSelectionControls.hidden = !selectedScope;
    elements.templateMatchSelectionSummary.textContent = `${selectedTemplateMatchIndices.size} selected · ${assignedTemplateMatchClasses.size} assigned`;
    elements.selectAllTemplateMatchesBtn.disabled = candidates.length === 0 || selectedTemplateMatchIndices.size === candidates.length;
    elements.clearTemplateMatchSelectionBtn.disabled = selectedTemplateMatchIndices.size === 0;
    elements.assignTemplateMatchClassBtn.disabled = !selectedScope || selectedTemplateMatchIndices.size === 0;
    elements.applyTemplateMatchBtn.disabled = candidates.length === 0
      || (selectedScope && selectedTemplateMatchIndices.size === 0);

    elements.templateMatchCandidates.replaceChildren();
    candidates.forEach((candidate, index) => {
      const row = input.documentRef.createElement("label");
      row.className = "template-match-candidate-row";
      row.classList.toggle("selected", selectedScope && selectedTemplateMatchIndices.has(index));
      row.dataset.matchIndex = String(index);
      row.dataset.testid = `template-match-candidate-${index}`;
      row.dataset.matchX = String(candidate.x);
      row.dataset.matchY = String(candidate.y);
      row.dataset.matchWidth = String(candidate.width);
      row.dataset.matchHeight = String(candidate.height);

      const checkbox = input.documentRef.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "form-check-input";
      checkbox.checked = selectedScope && selectedTemplateMatchIndices.has(index);
      checkbox.dataset.testid = `template-match-select-${index}`;
      checkbox.setAttribute("aria-label", `Select match ${index + 1}`);
      checkbox.addEventListener("change", () => {
        if (!selectedMatchScope()) {
          elements.templateApplySelectedMatchesRadio.checked = true;
          elements.templateApplyAllMatchesRadio.checked = false;
          selectedTemplateMatchIndices.clear();
        }
        if (checkbox.checked) {
          selectedTemplateMatchIndices.add(index);
        } else {
          selectedTemplateMatchIndices.delete(index);
        }
        renderMultipleMatchSelection();
      });

      const details = input.documentRef.createElement("span");
      details.className = "template-match-candidate-details";
      details.textContent = `${index + 1}. ${(candidate.score * 100).toFixed(2)}% · X ${candidate.x}, Y ${candidate.y} · ${candidate.width} x ${candidate.height}`;
      row.append(checkbox, details);

      const classId = effectiveCandidateClassId(index);
      if (classId) {
        const badge = input.documentRef.createElement("span");
        badge.className = "template-match-class-badge";
        badge.dataset.assigned = String(assignedTemplateMatchClasses.has(index));
        badge.textContent = `Class ${classId}`;
        row.appendChild(badge);
      }
      row.addEventListener("click", () => workspace.focusMatch(index));
      row.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        showTemplateMatchContextMenu({
          matchIndex: index,
          clientX: event.clientX,
          clientY: event.clientY
        });
      });
      elements.templateMatchCandidates.appendChild(row);
    });

    workspace.setMatchResults(candidates.map((candidate, index) => ({
      candidate,
      selected: selectedScope && selectedTemplateMatchIndices.has(index),
      classId: effectiveCandidateClassId(index)
    })));
  };

  function toggleTemplateMatchSelection(index: number): void {
    const candidates = lastTemplateMatchResult?.matches ?? [];
    if (readOutputMode() !== "multiple-detection-boxes" || !candidates[index]) {
      return;
    }
    if (!selectedMatchScope()) {
      elements.templateApplySelectedMatchesRadio.checked = true;
      elements.templateApplyAllMatchesRadio.checked = false;
      selectedTemplateMatchIndices.clear();
      selectedTemplateMatchIndices.add(index);
    } else if (selectedTemplateMatchIndices.has(index)) {
      selectedTemplateMatchIndices.delete(index);
    } else {
      selectedTemplateMatchIndices.add(index);
    }
    renderMultipleMatchSelection();
  }

  function showTemplateMatchContextMenu(request: TemplateMatchContextRequest): void {
    hideTemplateMatchContextMenu();
    const candidate = request.matchIndex === null ? null : lastTemplateMatchResult?.matches[request.matchIndex];
    if (!candidate || request.matchIndex === null || workspace.getInteractionMode() !== "select-results") {
      return;
    }

    contextTemplateMatchIndex = request.matchIndex;
    elements.templateMatchContextSummary.textContent = `#${request.matchIndex + 1} · X ${candidate.x}, Y ${candidate.y}`;
    elements.templateMatchContextClassInput.value = assignedTemplateMatchClasses.get(request.matchIndex)
      ?? elements.templateMultipleClassIdInput.value.trim();
    setTemplateMatchContextError(null);
    elements.templateMatchContextMenu.hidden = false;
    elements.templateMatchContextMenu.classList.add("show");

    const menuBounds = elements.templateMatchContextMenu.getBoundingClientRect();
    const viewportWidth = input.documentRef.documentElement.clientWidth;
    const viewportHeight = input.documentRef.documentElement.clientHeight;
    const left = Math.max(8, Math.min(request.clientX, viewportWidth - menuBounds.width - 8));
    const top = Math.max(8, Math.min(request.clientY, viewportHeight - menuBounds.height - 8));
    elements.templateMatchContextMenu.style.left = `${left}px`;
    elements.templateMatchContextMenu.style.top = `${top}px`;
    elements.templateMatchContextClassInput.focus();
    elements.templateMatchContextClassInput.select();
  }

  const assignContextTemplateMatchClass = (): void => {
    const index = contextTemplateMatchIndex;
    if (index === null || !lastTemplateMatchResult?.matches[index]) {
      hideTemplateMatchContextMenu();
      return;
    }
    let classId: string;
    try {
      classId = parseNonNegativeClassId(elements.templateMatchContextClassInput.value);
    } catch (error: unknown) {
      setTemplateMatchContextError(error);
      elements.templateMatchContextClassInput.focus();
      return;
    }
    elements.templateMatchContextClassInput.value = classId;
    assignedTemplateMatchClasses.set(index, classId);
    setTemplateMatchContextError(null);
    clearSettingsError();
    renderMultipleMatchSelection();
    hideTemplateMatchContextMenu(true);
  };

  const deleteContextTemplateMatch = (): void => {
    const index = contextTemplateMatchIndex;
    const result = lastTemplateMatchResult;
    if (index === null || !result?.matches[index]) {
      hideTemplateMatchContextMenu();
      return;
    }

    const matches = result.matches.filter((_, candidateIndex) => candidateIndex !== index);
    const remappedSelected = [...selectedTemplateMatchIndices]
      .filter((candidateIndex) => candidateIndex !== index)
      .map((candidateIndex) => candidateIndex > index ? candidateIndex - 1 : candidateIndex);
    const remappedClasses = [...assignedTemplateMatchClasses.entries()]
      .filter(([candidateIndex]) => candidateIndex !== index)
      .map(([candidateIndex, classId]) => [candidateIndex > index ? candidateIndex - 1 : candidateIndex, classId] as const);
    selectedTemplateMatchIndices.clear();
    remappedSelected.forEach((candidateIndex) => selectedTemplateMatchIndices.add(candidateIndex));
    assignedTemplateMatchClasses.clear();
    remappedClasses.forEach(([candidateIndex, classId]) => assignedTemplateMatchClasses.set(candidateIndex, classId));

    const best = matches.reduce<TemplateMatchCandidate | null>((current, candidate) => (
      !current || candidate.score > current.score ? candidate : current
    ), null);
    lastTemplateMatchResult = best
      ? { ...result, score: best.score, x: best.x, y: best.y, width: best.width, height: best.height, matches }
      : { ...result, matches };
    elements.templateMatchScore.textContent = `${matches.length} match${matches.length === 1 ? "" : "es"}`;
    elements.templateMatchCoordinates.textContent = best
      ? `Best ${(best.score * 100).toFixed(2)}% at X ${best.x}, Y ${best.y}`
      : "No matches remain";
    elements.templateMatchScore.classList.toggle("text-danger", matches.length === 0);
    elements.templateMatchScore.classList.toggle("text-success", matches.length > 0);
    hideTemplateMatchContextMenu();
    renderMultipleMatchSelection();
    elements.templateMatchingCanvas.focus();
  };

  const toggleTemplateInteractionMode = (): void => {
    hideTemplateMatchContextMenu();
    if (workspace.getInteractionMode() === "select-results") {
      return;
    }
    if (workspace.getInteractionMode() === "edit-roi") {
      setTemplateInteractionMode("template-roi");
      return;
    }
    setTemplateInteractionMode("edit-roi");
  };

  const renderSingleMatchResult = (candidate: TemplateMatchCandidate): void => {
    elements.templateMatchSelectionControls.hidden = true;
    elements.templateMatchCandidates.replaceChildren();
    workspace.setMatchResults([{ candidate, selected: true, classId: null }]);
  };

  const resetPresetForm = (): void => {
    activePresetId = null;
    activeTemplateDataUrl = null;
    templateRoiDirty = false;
    elements.exportAutomationPresetBtn.disabled = true;
    elements.templatePresetSelect.value = "";
    presetForm.reset(elements.boxLayoutSelect.value);
    invalidateTemplateMatch();
    clearSettingsError();
    if (input.state.session.currentImage) {
      setTemplateWorkspaceImage(input.state.session.currentImage);
      setTemplateInteractionMode("template-roi");
    }
  };

  const loadPresetForm = async (preset: AutomationPreset): Promise<void> => {
    const template = library.templates.find((candidate) => candidate.id === preset.templateId);
    if (!template) {
      throw new Error("The selected preset references a missing template");
    }
    activePresetId = preset.id;
    elements.exportAutomationPresetBtn.disabled = false;
    elements.automationPresetSelect.value = preset.id;
    elements.templatePresetSelect.value = preset.id;
    activeTemplateDataUrl = template.pngDataUrl;
    templateRoiDirty = false;
    presetForm.load(preset, template);
    if (preset.layoutId && library.layouts.some((layout) => layout.id === preset.layoutId)) {
      elements.boxLayoutSelect.value = preset.layoutId;
      elements.layoutSetupSelect.value = preset.layoutId;
      elements.applyBoxLayoutBtn.disabled = false;
    }
    if (input.state.session.currentImage) {
      setTemplateWorkspaceImage(input.state.session.currentImage, template.roi);
      setTemplateInteractionMode("edit-roi");
    }
    const storedImage = await decodeDataUrlImage(template.pngDataUrl);
    workspace.setStoredTemplateImage(storedImage);
    workspace.renderPreviews(template.preprocessing);
    invalidateTemplateMatch();
    clearSettingsError();
  };

  const testMatch = async (operation: RuntimeOperationHandle): Promise<void> => {
    const targetImage = input.state.session.currentImage;
    const roi = workspace.getRoi();
    if (!targetImage || !roi) {
      throw new Error("Load an image and draw a template ROI first");
    }
    const preprocessing = readPreprocessing();
    const matching = readMatching();
    const outputMode = readOutputMode();
    const multipleDetection = readMultipleDetection();
    operation.update({ detail: "Preparing template and image pixels" });
    const templateDataUrl = activeTemplateDataUrl ?? cropImageElementToPngDataUrl(targetImage, roi, input.documentRef);
    const templateImageData = prepareAutomationImageData(await pngDataUrlToImageData(templateDataUrl, input.documentRef));
    throwIfOperationCancelled(operation.signal);
    operation.update({ detail: "Running OpenCV template matching" });
    const result = await matchWithRecovery({
      target: await prepareAutomationTarget(targetImage),
      template: templateImageData,
      preprocessing,
      matching,
      outputMode,
      multipleDetection
    });
    throwIfOperationCancelled(operation.signal);
    operation.update({ detail: "Rendering match results" });
    lastTemplateMatchResult = result;
    selectedTemplateMatchIndices.clear();
    assignedTemplateMatchClasses.clear();
    workspace.renderPreviews(preprocessing);
    const accepted = result.score >= matching.minimumScore;
    if (outputMode === "multiple-detection-boxes") {
      renderMultipleMatchSelection();
      if (result.matches.length > 0) {
        setTemplateInteractionMode("select-results");
      }
    } else {
      elements.applyTemplateMatchBtn.disabled = !accepted;
      renderSingleMatchResult(result);
    }
    elements.templateMatchScore.textContent = outputMode === "multiple-detection-boxes"
      ? `${result.matches.length} match${result.matches.length === 1 ? "" : "es"}`
      : `${accepted ? "1 match" : "No target"} · ${(result.score * 100).toFixed(2)}%`;
    elements.templateMatchCoordinates.textContent = `X ${result.x} · Y ${result.y} · ${result.width} × ${result.height}`;
    elements.templateMatchTimings.textContent = `OpenCV init ${result.timings.engineInitializationMs.toFixed(1)} ms | Match ${result.timings.matchingMs.toFixed(1)} ms | Worker ${result.timings.workerTotalMs.toFixed(1)} ms | Round trip ${result.timings.roundTripMs.toFixed(1)} ms${result.templateCacheHit ? " | Template cache hit" : ""}`;
    elements.templateMatchScore.classList.toggle("text-danger", !accepted || (outputMode === "multiple-detection-boxes" && result.matches.length === 0));
    elements.templateMatchScore.classList.toggle("text-success", accepted && (outputMode !== "multiple-detection-boxes" || result.matches.length > 0));
    renderTemplateLayoutPreview();
  };

  const applyTemplateResult = (): void => {
    const result = lastTemplateMatchResult;
    if (!result) {
      throw new Error("Test the template match before applying a result");
    }
    const outputMode = readOutputMode();
    const policy = elements.templateExistingPolicySelect.value as ExistingLabelsPolicy;
    const existingCount = input.canvasController.raw.getObjects("rect").length;
    if (policy === "skip" && existingCount > 0) {
      throw new Error("The current image already has Detection labels");
    }
    if (policy === "replace" && existingCount > 0 && !input.windowRef.confirm("Replace existing Detection labels on the current image?")) {
      return;
    }
    let discardedOutOfBoundsCount = 0;
    if (outputMode === "multiple-detection-boxes") {
      const multiple = readMultipleDetection();
      const matchesToApply = result.matches.flatMap((candidate, index) => {
        if (selectedMatchScope() && !selectedTemplateMatchIndices.has(index)) {
          return [];
        }
        return [{
          classId: assignedTemplateMatchClasses.get(index) ?? multiple.classId,
          x: candidate.x,
          y: candidate.y,
          width: candidate.width,
          height: candidate.height
        }];
      });
      if (matchesToApply.length === 0) {
        throw new Error(selectedMatchScope()
          ? "Select at least one match to apply"
          : "No non-overlapping matches are available to apply");
      }
      enterCanvasEditMode();
      const application = input.canvasController.raw.applyDetectionBoxes(matchesToApply, { replaceExisting: policy === "replace" });
      discardedOutOfBoundsCount = application.discardedOutOfBoundsCount;
    } else {
      requireAcceptedMatch(result, readMatching().minimumScore);
      const layout = library.layouts.find((candidate) => candidate.id === elements.templateLayoutSelect.value);
      if (!layout) {
        throw new Error("Choose a box layout for this result");
      }
      const temporaryPreset: AutomationPreset = {
        schemaVersion: AUTOMATION_SCHEMA_VERSION,
        id: "preview",
        name: "preview",
        templateId: "preview",
        layoutId: layout.id,
        outputMode,
        relationOffset: {
          x: readFinite(elements.templateRelationXInput, "Relation X"),
          y: readFinite(elements.templateRelationYInput, "Relation Y")
        },
        manualOffset: {
          x: readFinite(elements.templateManualXInput, "Manual X"),
          y: readFinite(elements.templateManualYInput, "Manual Y")
        },
        matching: readMatching(),
        multipleDetection: readMultipleDetection(),
        existingLabelsPolicy: policy,
        createdAt: "",
        updatedAt: ""
      };
      enterCanvasEditMode();
      const application = input.canvasController.raw.applyBoxLayout(layout, calculateLayoutAnchor(result, temporaryPreset), {
        replaceExisting: policy === "replace"
      });
      discardedOutOfBoundsCount = application.discardedOutOfBoundsCount;
    }
    layoutGhostVisible = false;
    clearLayoutGhostPreview();
    workspace.setLayoutPreview(null);
    input.windowRef.dispatchEvent(new Event("easy-labeling:history-change"));
    showAppliedAnnotationsInTransform();
    input.uiManager.notify(discardedOutOfBoundsCount > 0
      ? `Template match result applied. ${discardedOutOfBoundsCount} out-of-bounds box${discardedOutOfBoundsCount === 1 ? " was" : "es were"} removed.`
      : "Template match result applied.");
  };

  const savePreset = async (): Promise<void> => {
    const targetImage = input.state.session.currentImage;
    const currentFile = input.state.session.currentImageFile;
    const roi = workspace.getRoi();
    const layout = library.layouts.find((candidate) => candidate.id === elements.templateLayoutSelect.value);
    const outputMode = readOutputMode();
    const name = elements.templateNameInput.value.trim();
    if (!targetImage || !currentFile || !roi) {
      throw new Error("Load a representative image and draw a template ROI");
    }
    if (outputMode === "layout-best-match" && !layout) {
      throw new Error("Choose a box layout for this preset");
    }
    if (!name) {
      throw new Error("Preset name is required");
    }

    const preprocessing = readPreprocessing();
    const matching = readMatching();
    const multipleDetection = readMultipleDetection();
    // The name picks the preset: the chosen preset fills it in, so Save overwrites that one; a new name adds a preset.
    const existingPreset = library.presets.find((preset) => preset.name === name) ?? null;
    const existingTemplate = existingPreset
      ? library.templates.find((template) => template.id === existingPreset.templateId)
      : null;
    const activePreset = activePresetId ? library.presets.find((preset) => preset.id === activePresetId) : null;
    // Where the template pixels came from: the loaded preset's template unless the ROI was redrawn.
    const sourceTemplate = activePreset ? library.templates.find((template) => template.id === activePreset.templateId) ?? null : null;
    const now = new Date().toISOString();
    const templateId = existingTemplate?.id ?? createId("template");
    const template: TemplateAsset = {
      schemaVersion: TEMPLATE_SCHEMA_VERSION,
      id: templateId,
      name,
      sourceImageName: templateRoiDirty || !sourceTemplate ? currentFile.name : sourceTemplate.sourceImageName,
      sourceImageSize: templateRoiDirty || !sourceTemplate
        ? { width: targetImage.naturalWidth || targetImage.width, height: targetImage.naturalHeight || targetImage.height }
        : sourceTemplate.sourceImageSize,
      roi,
      pngDataUrl: activeTemplateDataUrl ?? cropImageElementToPngDataUrl(targetImage, roi, input.documentRef),
      preprocessing,
      createdAt: existingTemplate?.createdAt ?? now,
      updatedAt: now
    };
    const preset: AutomationPreset = {
      schemaVersion: AUTOMATION_SCHEMA_VERSION,
      id: existingPreset?.id ?? createId("preset"),
      name,
      templateId,
      layoutId: outputMode === "layout-best-match" ? layout?.id ?? null : null,
      outputMode,
      relationOffset: {
        x: readFinite(elements.templateRelationXInput, "Relation X"),
        y: readFinite(elements.templateRelationYInput, "Relation Y")
      },
      manualOffset: {
        x: readFinite(elements.templateManualXInput, "Manual X"),
        y: readFinite(elements.templateManualYInput, "Manual Y")
      },
      matching,
      multipleDetection,
      existingLabelsPolicy: elements.templateExistingPolicySelect.value as ExistingLabelsPolicy,
      createdAt: existingPreset?.createdAt ?? now,
      updatedAt: now
    };

    library = {
      ...library,
      templates: upsertById(library.templates, template),
      presets: upsertById(library.presets, preset)
    };
    await persistLibrary();
    activePresetId = preset.id;
    activeTemplateDataUrl = template.pngDataUrl;
    templateRoiDirty = false;
    refreshSelects({ layoutId: layout?.id ?? elements.boxLayoutSelect.value, presetId: preset.id });
    input.uiManager.notify(existingPreset ? `Preset "${name}" overwritten.` : `Preset "${name}" added.`);
  };

  /** Runs a preset's template match on the current image and applies the boxes, unless `apply` is false (the agent's preview). */
  const runPresetOnCurrentImage = async (preset: AutomationPreset | null, operation: RuntimeOperationHandle, apply = true): Promise<AutomationRunOutcome> => {
    const targetImage = input.state.session.currentImage;
    if (!preset) {
      throw new Error("Choose an automation preset first");
    }
    if (!targetImage || !input.state.session.currentImageFile) {
      throw new Error("Load an image before running template automation");
    }
    if (input.state.session.workflow !== "detection") {
      throw new Error("Template automation is only available in Detection mode");
    }
    if (preset.existingLabelsPolicy === "skip" && input.canvasController.raw.getObjects("rect").length > 0) {
      input.uiManager.notify("Current image skipped because this preset keeps existing labels.");
      return { preset: preset.name, applied: false, skipped: "The preset keeps existing labels and this image has some." };
    }

    const template = library.templates.find((candidate) => candidate.id === preset.templateId);
    const layout = preset.layoutId
      ? library.layouts.find((candidate) => candidate.id === preset.layoutId) ?? null
      : null;
    if (!template || (preset.outputMode === "layout-best-match" && !layout)) {
      throw new Error("The preset references a missing template or layout");
    }

    setMatchingEngineStatus("loading", "Matching engine: Running");
    let result: TemplateMatchResult;
    try {
      operation.update({ detail: `Preparing ${input.state.session.currentImageFile.name}` });
      const templateImageData = prepareAutomationImageData(await pngDataUrlToImageData(template.pngDataUrl, input.documentRef));
      throwIfOperationCancelled(operation.signal);
      operation.update({ detail: "Running OpenCV template matching" });
      result = await matchWithRecovery({
        target: await prepareAutomationTarget(targetImage),
        template: templateImageData,
        preprocessing: template.preprocessing,
        matching: preset.matching,
        outputMode: preset.outputMode,
        multipleDetection: preset.multipleDetection
      });
      throwIfOperationCancelled(operation.signal);
    } finally {
      setMatchingEngineStatus("ready", "Matching engine: Ready");
    }

    if (!apply) {
      if (preset.outputMode === "layout-best-match") {
        requireAcceptedMatch(result, preset.matching.minimumScore);
        // Where the layout would land: boxes past the image edges are dropped when it is applied.
        const anchor = layout ? calculateLayoutAnchor(result, preset) : null;
        const image = { width: targetImage.naturalWidth || targetImage.width, height: targetImage.naturalHeight || targetImage.height };
        const boxesOutside = layout && anchor
          ? layout.boxes.filter((box) => anchor.x + box.relativeX < 0 || anchor.y + box.relativeY < 0
            || anchor.x + box.relativeX + box.width > image.width || anchor.y + box.relativeY + box.height > image.height).length
          : 0;
        return {
          preset: preset.name, applied: false,
          match: { score: result.score, x: result.x, y: result.y, width: result.width, height: result.height, layout: layout?.name ?? null,
            secondScore: result.secondScore ?? null, layoutAnchor: anchor, layoutBoxes: layout?.boxes.length ?? 0, layoutBoxesOutside: boxesOutside }
        };
      }
      const classId = preset.multipleDetection.classId;
      return { preset: preset.name, applied: false, candidates: result.matches.map(({ score, x, y, width, height }) => ({ score, x, y, width, height, classId })) };
    }

    operation.update({ detail: "Applying generated boxes" });
    const replaceExisting = preset.existingLabelsPolicy === "replace";
    let appliedCount = 0;
    let discardedOutOfBoundsCount = 0;
    let annotationIds: string[] = [];
    if (preset.outputMode === "layout-best-match") {
      requireAcceptedMatch(result, preset.matching.minimumScore);
      if (!layout) {
        throw new Error("The preset references a missing layout");
      }
      const application = input.canvasController.raw.applyBoxLayout(
        layout,
        calculateLayoutAnchor(result, preset),
        { replaceExisting }
      );
      appliedCount = application.annotationIds.length;
      discardedOutOfBoundsCount = application.discardedOutOfBoundsCount;
      annotationIds = application.annotationIds;
    } else {
      if (result.matches.length === 0) {
        throw new Error(`No matches met the minimum ${(preset.matching.minimumScore * 100).toFixed(1)}% score`);
      }
      const application = input.canvasController.raw.applyDetectionBoxes(result.matches.map((candidate) => ({
        classId: preset.multipleDetection.classId,
        x: candidate.x,
        y: candidate.y,
        width: candidate.width,
        height: candidate.height
      })), { replaceExisting });
      appliedCount = application.annotationIds.length;
      discardedOutOfBoundsCount = application.discardedOutOfBoundsCount;
      annotationIds = application.annotationIds;
    }

    input.windowRef.dispatchEvent(new Event("easy-labeling:history-change"));
    input.uiManager.updateLabelList();
    const discarded = discardedOutOfBoundsCount > 0
      ? ` ${discardedOutOfBoundsCount} outside the image removed.`
      : "";
    input.uiManager.notify(`${preset.name}: ${appliedCount} boxes applied to the current image.${discarded}`);
    return { preset: preset.name, applied: true, annotationIds, discardedOutOfBounds: discardedOutOfBoundsCount };
  };
  const runSelectedPresetOnCurrentImage = async (operation: RuntimeOperationHandle): Promise<void> => {
    await runPresetOnCurrentImage(selectedPreset(), operation);
  };

  /** Where a preset or layout file lives: its profile subfolder and whether agents may change it. */
  const ownership = (fileName: string | undefined) => ({
    folder: fileName === undefined ? null : presetFolderOf(fileName),
    agentOwned: isAgentPresetFile(fileName)
  });
  /** Every setting of a preset, its template's source and region, and where its file lives. */
  const presetSummary = (preset: AutomationPreset): AutomationPresetSummary => {
    const template = library.templates.find((candidate) => candidate.id === preset.templateId) ?? null;
    return {
      name: preset.name,
      outputMode: preset.outputMode,
      layout: preset.layoutId ? library.layouts.find((layout) => layout.id === preset.layoutId)?.name ?? null : null,
      anchorOffset: preset.relationOffset,
      finalAdjustment: preset.manualOffset,
      matching: preset.matching,
      boxes: preset.multipleDetection,
      existingLabels: preset.existingLabelsPolicy,
      template: template ? { sourceImage: template.sourceImageName, sourceImageSize: template.sourceImageSize, roi: template.roi, preprocessing: template.preprocessing } : null,
      fileName: profileFileNames.presets.get(preset.id) ?? null,
      ...ownership(profileFileNames.presets.get(preset.id))
    };
  };
  const agent: AutomationAgentApi = {
    library: () => ({
      presets: library.presets.map((preset) => ({
        name: preset.name,
        outputMode: preset.outputMode,
        layout: preset.layoutId ? library.layouts.find((layout) => layout.id === preset.layoutId)?.name ?? null : null,
        classId: preset.outputMode === "layout-best-match" ? null : preset.multipleDetection.classId,
        minimumScore: preset.matching.minimumScore,
        existingLabels: preset.existingLabelsPolicy,
        ...ownership(profileFileNames.presets.get(preset.id))
      })),
      layouts: library.layouts.map((layout) => ({ name: layout.name, boxCount: layout.boxes.length, ...ownership(profileFileNames.layouts.get(layout.id)) }))
    }),
    async runPreset(name, options) {
      const preset = library.presets.find((candidate) => candidate.name === name || candidate.id === name);
      if (!preset) throw new Error(`No automation preset named "${name}".`);
      let outcome: AutomationRunOutcome | undefined;
      await runCancellableMatchingOperation({
        title: options.apply ? "Running template automation" : "Testing template automation",
        detail: "Preparing current image",
        stoppedMessage: "Current image automation stopped."
      }, async (operation) => { outcome = await runPresetOnCurrentImage(preset, operation, options.apply); });
      if (!outcome) throw new Error("Template automation stopped.");
      return outcome;
    },
    async cutTemplate(image, roi) {
      return prepareAutomationImageData(await pngDataUrlToImageData(cropImageElementToPngDataUrl(image, roi, input.documentRef), input.documentRef));
    },
    async matchImage(image, templates, options) {
      const target = await prepareAutomationTarget(image);
      const copy = (pixels: ImageData): ImageData => new ImageData(new Uint8ClampedArray(pixels.data), pixels.width, pixels.height);
      const stop = (): void => matchingService?.cancelPending();
      options.signal.addEventListener("abort", stop, { once: true });
      try {
        const found: TemplateMatchCandidate[][] = [];
        for (const template of templates) {
          throwIfOperationCancelled(options.signal);
          if (template.width > target.width || template.height > target.height) { found.push([]); continue; }
          // The worker takes the pixel buffers over, so every match gets its own copy.
          const result = await matchWithRecovery({
            target: copy(target), template: copy(template),
            preprocessing: { ...SIMILAR_PREPROCESSING, blurKernelSize: options.blurKernelSize },
            matching: { minimumScore: options.minimumScore, searchRoi: null, mode: "accurate" },
            outputMode: "multiple-detection-boxes",
            multipleDetection: { ...DEFAULT_MULTIPLE_DETECTION_SETTINGS, classId: "0", maximumDetections: MAX_SIMILAR_MATCHES, paddingX: 0, paddingY: 0 }
          });
          found.push([...result.matches]);
        }
        return found;
      } finally {
        options.signal.removeEventListener("abort", stop);
      }
    },
    async findSimilar(search) {
      const targetImage = input.state.session.currentImage;
      if (!targetImage || !input.state.session.currentImageFile) throw new Error("Load an image before running template matching");
      let outcome: SimilarOutcome | undefined;
      await runCancellableMatchingOperation({
        title: search.apply ? "Finding and labelling similar objects" : "Finding similar objects",
        detail: "Preparing template",
        stoppedMessage: "Template matching stopped."
      }, async (operation) => {
        const existing = input.canvasController.raw.getObjects("rect").filter(isRectObject).map((rect) => {
          const bounds = getRectBounds(rect);
          return { score: 1, x: bounds.left, y: bounds.top, width: bounds.right - bounds.left, height: bounds.bottom - bounds.top };
        });
        // Leave room for the matches that land on existing boxes and get dropped below.
        // ponytail: assumes about one NMS-kept match per existing box; raise the headroom if dense overlaps still cut new boxes short.
        const matchLimit = Math.min(MAX_SIMILAR_MATCHES, search.maximumDetections + (search.skipOverlapping ? existing.length : 0));
        // The template may come from another image of the folder (decoded off screen; the view stays).
        let source: HTMLImageElement = targetImage;
        if (search.templateImage !== undefined) {
          const file = input.state.session.imageFiles.find((candidate) => candidate.name === search.templateImage);
          if (!file) throw new Error(`No image named ${search.templateImage} in the open folder.`);
          source = await input.fileSystem.decodeImageForAutomation(file as unknown as FileHandleLike);
        }
        const sourceWidth = source.naturalWidth || source.width;
        const sourceHeight = source.naturalHeight || source.height;
        if (search.roi.x < 0 || search.roi.y < 0 || search.roi.x + search.roi.width > sourceWidth || search.roi.y + search.roi.height > sourceHeight) {
          throw new Error(`The template region lies outside ${search.templateImage ?? "the image"} (${sourceWidth} x ${sourceHeight}).`);
        }
        const blur = search.blurKernelSize ?? SIMILAR_PREPROCESSING.blurKernelSize;
        const preprocessing: TemplatePreprocessingSettings = blur > 0
          ? { ...SIMILAR_PREPROCESSING, gaussianBlurEnabled: true, blurKernelSize: blur }
          : { ...SIMILAR_PREPROCESSING, gaussianBlurEnabled: false };
        validatePreprocessingSettings(preprocessing);
        setMatchingEngineStatus("loading", "Matching engine: Running");
        let result: TemplateMatchResult;
        try {
          const template = prepareAutomationImageData(await pngDataUrlToImageData(cropImageElementToPngDataUrl(source, search.roi, input.documentRef), input.documentRef));
          throwIfOperationCancelled(operation.signal);
          operation.update({ detail: "Running OpenCV template matching" });
          result = await matchWithRecovery({
            target: await prepareAutomationTarget(targetImage),
            template,
            preprocessing,
            matching: { minimumScore: search.minimumScore, searchRoi: search.searchRoi ?? null, mode: search.mode ?? "accurate" },
            outputMode: "multiple-detection-boxes",
            multipleDetection: {
              ...DEFAULT_MULTIPLE_DETECTION_SETTINGS, classId: search.classId, maximumDetections: matchLimit,
              nmsIouThreshold: search.nmsIou ?? DEFAULT_MULTIPLE_DETECTION_SETTINGS.nmsIouThreshold,
              paddingX: search.paddingX ?? 0, paddingY: search.paddingY ?? 0
            }
          });
          throwIfOperationCancelled(operation.signal);
        } finally {
          setMatchingEngineStatus("ready", "Matching engine: Ready");
        }
        const overlapping = (match: TemplateMatchCandidate) => existing.some((box) => intersectionOverUnion(match, box) >= SIMILAR_OVERLAP_IOU);
        const kept = search.skipOverlapping ? result.matches.filter((match) => !overlapping(match)) : result.matches;
        // The limit counts new boxes only, so it applies after matches on existing boxes are dropped.
        const candidates = [...kept].sort((a, b) => b.score - a.score).slice(0, search.maximumDetections);
        outcome = {
          applied: false,
          // The matcher stopping at its own limit may also have left matches out.
          hitLimit: kept.length > search.maximumDetections || result.matches.length >= matchLimit,
          candidates: candidates.map(({ score, x, y, width, height }) => ({ score, x0: x, y0: y, x1: x + width, y1: y + height })),
          overlappingExisting: result.matches.length - kept.length
        };
        if (!search.apply || !candidates.length) return;
        const application = input.canvasController.raw.applyDetectionBoxes(candidates.map((match) => ({
          classId: search.classId, x: match.x, y: match.y, width: match.width, height: match.height
        })), { replaceExisting: false });
        input.windowRef.dispatchEvent(new Event("easy-labeling:history-change"));
        input.uiManager.updateLabelList();
        input.uiManager.notify(`${application.annotationIds.length} similar boxes added to the current image.`);
        outcome = { ...outcome, applied: true, annotationIds: application.annotationIds, discardedOutOfBounds: application.discardedOutOfBoundsCount };
      });
      if (!outcome) throw new Error("Template matching stopped.");
      return outcome;
    },
    applyLayout(name, options) {
      const layout = library.layouts.find((candidate) => candidate.name === name || candidate.id === name);
      if (!layout) throw new Error(`No layout named "${name}".`);
      if (!input.state.session.currentImage || input.state.session.workflow !== "detection") throw new Error("Open an image in the Detection workflow first");
      const anchor = options.anchor ?? { ...layout.sourceAnchor };
      const result = input.canvasController.raw.applyBoxLayout(layout, anchor, { replaceExisting: options.replaceExisting });
      input.windowRef.dispatchEvent(new Event("easy-labeling:history-change"));
      input.uiManager.updateLabelList();
      input.uiManager.notify(`Layout "${layout.name}": ${result.annotationIds.length} boxes applied.`);
      return { layout: layout.name, anchor, annotationIds: result.annotationIds, discardedOutOfBounds: result.discardedOutOfBoundsCount };
    },
    async saveLayout(name, options) {
      const existing = library.layouts.find((layout) => layout.name.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase());
      if (existing && !options.overwrite) throw new Error(`A layout named "${name.trim()}" already exists`);
      if (existing) requireAgentOwned("layout", existing.id, existing.name);
      const normalized = requireUniqueLayoutName(name, existing?.id);
      const raw = input.canvasController.raw;
      if (Array.isArray(options.boxes)) {
        const ids = new Set(options.boxes);
        const chosen = raw.getObjects("rect").filter(isRectObject).filter((rect) => ids.has(ensureAnnotationId(rect)));
        if (chosen.length !== ids.size) throw new Error("No box with one of those annotationIds on the current image.");
        raw.setActiveSelection(chosen, chosen[0] ?? null);
      }
      const captured = raw.captureBoxLayout(normalized, input.state.session.currentImageFile?.name ?? "", options.boxes === "all" ? "all" : "selected");
      const layout: BoxLayout = existing ? { ...captured, id: existing.id, createdAt: existing.createdAt, updatedAt: new Date().toISOString() } : captured;
      library = { ...library, layouts: upsertById(library.layouts, layout) };
      agentSaveIds.add(layout.id);
      await persistLibrary();
      refreshSelects({ layoutId: layout.id });
      input.uiManager.notify(`Layout ${existing ? "updated" : "saved"} with ${layout.boxes.length} boxes.`);
      return {
        layout: layout.name, boxCount: layout.boxes.length, sourceAnchor: layout.sourceAnchor, overwritten: !!existing,
        fileName: profileFileNames.layouts.get(layout.id) ?? null
      };
    },
    async savePreset(spec) {
      const name = spec.name.trim();
      if (!name) throw new Error("Preset name is required");
      const sameName = (other: string) => other.trim().toLocaleLowerCase() === name.toLocaleLowerCase();
      const existing = library.presets.find((preset) => sameName(preset.name)) ?? null;
      if (existing && !spec.overwrite) throw new Error(`A preset named "${name}" already exists`);
      if (existing) requireAgentOwned("preset", existing.id, existing.name);
      const currentFile = input.state.session.currentImageFile;
      if (!input.state.session.currentImage || !currentFile) throw new Error("Load an image before saving a preset");
      let source: HTMLImageElement = input.state.session.currentImage;
      let sourceName = currentFile.name;
      if (spec.templateImage !== undefined) {
        const file = input.state.session.imageFiles.find((candidate) => candidate.name === spec.templateImage);
        if (!file) throw new Error(`No image named ${spec.templateImage} in the open folder.`);
        source = await input.fileSystem.decodeImageForAutomation(file as unknown as FileHandleLike);
        sourceName = file.name;
      }
      const sourceSize = { width: source.naturalWidth || source.width, height: source.naturalHeight || source.height };
      const roi = spec.roi;
      if (roi.x < 0 || roi.y < 0 || roi.width < 1 || roi.height < 1 || roi.x + roi.width > sourceSize.width || roi.y + roi.height > sourceSize.height) {
        throw new Error(`The template region lies outside ${sourceName} (${sourceSize.width} x ${sourceSize.height}).`);
      }
      let layout: BoxLayout | null = null;
      let relationOffset: PixelPoint = { x: 0, y: 0 };
      if (spec.outputMode === "layout-best-match") {
        layout = library.layouts.find((candidate) => candidate.name === spec.layout || candidate.id === spec.layout) ?? null;
        if (!layout) throw new Error(spec.layout ? `No layout named "${spec.layout}".` : "A layout preset needs a layout (see list_templates)");
        if (spec.anchorOffset) relationOffset = spec.anchorOffset;
        // As Template Matching Setup fills Anchor offset: the layout's anchor relative to the template, on the image both come from.
        else if (layout.sourceImageName === sourceName) relationOffset = { x: Math.round(layout.sourceAnchor.x - roi.x), y: Math.round(layout.sourceAnchor.y - roi.y) };
        else throw new Error(`anchorOffset is required: layout "${layout.name}" was saved on ${layout.sourceImageName || "another image"}, the template comes from ${sourceName}.`);
      }
      const preprocessing: TemplatePreprocessingSettings = { ...SIMILAR_PREPROCESSING, ...spec.preprocessing };
      validatePreprocessingSettings(preprocessing);
      const matching: TemplateMatchingSettings = { minimumScore: 0.8, searchRoi: null, mode: "accurate", ...spec.matching };
      if (!(matching.minimumScore >= 0 && matching.minimumScore <= 1)) throw new Error("minScore must be between 0 and 1");
      const multipleDetection: MultipleDetectionSettings = { ...DEFAULT_MULTIPLE_DETECTION_SETTINGS, ...spec.boxes };
      if (spec.outputMode === "multiple-detection-boxes" && spec.boxes?.classId === undefined) throw new Error("A boxes preset needs boxes.classId");
      if (!Number.isInteger(multipleDetection.maximumDetections) || multipleDetection.maximumDetections < 1 || multipleDetection.maximumDetections > 10000) {
        throw new Error("Maximum detections must be an integer between 1 and 10000");
      }
      if (multipleDetection.nmsIouThreshold < 0 || multipleDetection.nmsIouThreshold > 1) throw new Error("NMS IoU threshold must be between 0 and 1");
      if (multipleDetection.paddingX < 0 || multipleDetection.paddingY < 0) throw new Error("Detection padding must be zero or greater");
      const now = new Date().toISOString();
      const existingTemplate = existing ? library.templates.find((template) => template.id === existing.templateId) ?? null : null;
      const template: TemplateAsset = {
        schemaVersion: TEMPLATE_SCHEMA_VERSION,
        id: existingTemplate?.id ?? createId("template"),
        name,
        sourceImageName: sourceName,
        sourceImageSize: sourceSize,
        roi,
        pngDataUrl: cropImageElementToPngDataUrl(source, roi, input.documentRef),
        preprocessing,
        createdAt: existingTemplate?.createdAt ?? now,
        updatedAt: now
      };
      const preset: AutomationPreset = {
        schemaVersion: AUTOMATION_SCHEMA_VERSION,
        id: existing?.id ?? createId("preset"),
        name,
        templateId: template.id,
        layoutId: layout?.id ?? null,
        outputMode: spec.outputMode,
        relationOffset,
        manualOffset: spec.finalAdjustment ?? { x: 0, y: 0 },
        matching,
        multipleDetection,
        existingLabelsPolicy: spec.existingLabels ?? "append",
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      };
      const previous = existing ? presetSummary(existing) : null;
      library = { ...library, templates: upsertById(library.templates, template), presets: upsertById(library.presets, preset) };
      agentSaveIds.add(preset.id);
      await persistLibrary();
      refreshSelects();
      input.uiManager.notify(`Preset "${name}" ${existing ? "updated" : "saved"} by the agent.`);
      return { ...presetSummary(preset), overwritten: Boolean(existing), previous };
    },
    async presetFolderDryRun(name, files) {
      const preset = library.presets.find((candidate) => candidate.name === name || candidate.id === name);
      if (!preset) throw new Error(`No automation preset named "${name}".`);
      const texts: Array<{ image: string; text: string }> = [];
      const summary = await batchController.run({ preset, files: [...files], dryRun: true, collect: (image, text) => texts.push({ image, text }) });
      if (!summary) throw new Error("Template automation stopped, or another batch is running.");
      return { summary, texts };
    },
    presetDetails(name) {
      const preset = library.presets.find((candidate) => candidate.name === name || candidate.id === name);
      if (!preset) throw new Error(`No automation preset named "${name}".`);
      return presetSummary(preset);
    },
    layoutDetails(name) {
      const layout = library.layouts.find((candidate) => candidate.name === name || candidate.id === name);
      if (!layout) throw new Error(`No layout named "${name}".`);
      return {
        name: layout.name, sourceImage: layout.sourceImageName, sourceImageSize: layout.sourceImageSize, sourceAnchor: layout.sourceAnchor,
        boxes: layout.boxes.map(({ classId, relativeX, relativeY, width, height }) => ({ classId, relativeX, relativeY, width, height })),
        ...ownership(profileFileNames.layouts.get(layout.id))
      };
    }
  };

  const batchController = createAutomationBatchController({
    state: input.state,
    elements,
    documentRef: input.documentRef,
    fileSystem: input.fileSystem,
    uiManager: input.uiManager,
    getSelectedPreset: selectedPreset,
    getLibrary: () => library,
    match: matchWithRecovery,
    prepareImageData: prepareAutomationImageData,
    prepareTargetImageData: prepareAutomationTarget,
    cancelActiveMatch: () => matchingService?.cancelPending(),
    setRelatedControlsDisabled: (running) => {
      elements.openTemplateMatchingBtn.disabled = running;
      elements.applyBoxLayoutBtn.disabled = running;
      elements.runAutomationCurrentBtn.disabled = running;
    }
  });

  const importPresetFileContents = async (contents: string): Promise<void> => {
    const presetFile = parseAutomationLibrary(contents);
    const mergedLibrary = mergePresetFileDocument(library, presetFile);
    const preset = presetFile.presets[0];
    if (!preset) {
      throw new Error("A preset file must contain exactly one preset");
    }
    library = mergedLibrary;
    await persistLibrary();
    activePresetId = preset.id;
    refreshSelects({
      layoutId: preset.layoutId ?? elements.boxLayoutSelect.value,
      presetId: preset.id
    });
    await loadPresetForm(preset);
    batchController.hidePreflight();
    input.uiManager.notify("Template preset file loaded.");
  };

  const importLayoutFileContents = async (contents: string): Promise<void> => {
    const parsed: unknown = JSON.parse(contents);
    if (!parsed || typeof parsed !== "object") {
      throw new Error("Layout JSON must be an object");
    }
    const layout = parsed as BoxLayout;
    validateBoxLayout(layout);
    library = { ...library, layouts: upsertById(library.layouts, layout) };
    await persistLibrary();
    refreshSelects({ layoutId: layout.id });
    elements.layoutSetupSelect.value = layout.id;
    elements.layoutNameInput.value = layout.name;
    renderLayoutPreview();
    input.uiManager.notify("Layout file loaded.");
  };

  return {
    agent,
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      batchController.cancel();
      matchingService?.terminate();
      matchingService = null;
      matchingWarmUpPromise = null;
    },

    prepareMatchingEngine,

    bind(): void {
      workspace.bind();
      input.documentRef.getElementById("detectionAutomationInputSelect")?.addEventListener("change", () => {
        invalidateTemplateMatch();
        const image = input.state.session.currentImage;
        if (image && elements.templateMatchingModal._isShown) {
          setTemplateWorkspaceImage(image, workspace.getRoi());
          workspace.renderPreviews(readPreprocessing());
        }
        input.uiManager.notify("Automation input source updated.", 1800);
      });
      elements.templateWorkspaceFitBtn.addEventListener("click", () => workspace.fitToView());
      layoutPreview.bind();
      syncTemplateLayoutOpacity();
      refreshSelects();
      void prepareMatchingEngine().catch(() => {
        // The readiness panel and first use provide a visible retry path.
      });
      batchController.bind();

      elements.saveBoxLayoutBtn.addEventListener("click", () => {
        void runLayoutOperation(
          elements.saveBoxLayoutBtn,
          "Saving layout...",
          "Unable to save box layout",
          async () => {
            if (selectedSetupLayout()) {
              throw new Error("Click New Layout before saving a new layout");
            }
            const name = requireUniqueLayoutName(elements.layoutNameInput.value);
            const layout = captureCurrentLayout(name);
            library = { ...library, layouts: upsertById(library.layouts, layout) };
            await persistLibrary();
            refreshSelects({ layoutId: layout.id });
            elements.layoutSetupSelect.value = layout.id;
            elements.boxLayoutSelect.value = layout.id;
            elements.layoutNameInput.value = layout.name;
            renderLayoutPreview();
            setLayoutSetupError(null);
            syncLayoutEditorState();
            input.uiManager.notify(`Layout saved with ${layout.boxes.length} boxes.`);
            return `Saved ${layout.boxes.length} boxes`;
          }
        );
      });

      elements.updateBoxLayoutBtn.addEventListener("click", () => {
        void runLayoutOperation(
          elements.updateBoxLayoutBtn,
          "Updating layout...",
          "Unable to update box layout",
          async () => {
            const existing = selectedSetupLayout();
            if (!existing) {
              throw new Error("Choose a layout to update");
            }
            const name = requireUniqueLayoutName(elements.layoutNameInput.value, existing.id);
            const captured = captureCurrentLayout(name);
            const updated: BoxLayout = {
              ...captured,
              id: existing.id,
              createdAt: existing.createdAt,
              updatedAt: new Date().toISOString()
            };
            library = { ...library, layouts: upsertById(library.layouts, updated) };
            await persistLibrary();
            refreshSelects({ layoutId: updated.id });
            elements.layoutSetupSelect.value = updated.id;
            elements.boxLayoutSelect.value = updated.id;
            elements.layoutNameInput.value = updated.name;
            renderLayoutPreview();
            setLayoutSetupError(null);
            syncLayoutEditorState();
            input.uiManager.notify(`Layout updated with ${updated.boxes.length} boxes.`);
            return `Updated ${updated.boxes.length} boxes`;
          }
        );
      });

      elements.newBoxLayoutBtn.addEventListener("click", () => {
        enterNewLayoutMode();
      });

      elements.renameBoxLayoutBtn.addEventListener("click", () => {
        const layout = selectedSetupLayout();
        if (!layout) {
          setLayoutSetupError("Choose a layout to rename");
          input.uiManager.notify("Choose a layout to rename.");
          return;
        }
        const name = (elements.layoutNameInput.value.trim() || input.windowRef.prompt("Layout name:", layout.name)?.trim()) ?? "";
        if (!name) {
          return;
        }
        void runLayoutOperation(
          elements.renameBoxLayoutBtn,
          "Renaming layout...",
          "Unable to rename layout",
          async () => {
            requireUniqueLayoutName(name, layout.id);
            library = {
              ...library,
              layouts: upsertById(library.layouts, { ...layout, name, updatedAt: new Date().toISOString() })
            };
            await persistLibrary();
            refreshSelects({ layoutId: layout.id });
            renderLayoutPreview();
            syncLayoutEditorState();
            return `Renamed to ${name}`;
          }
        );
      });

      elements.duplicateBoxLayoutBtn.addEventListener("click", () => {
        void runLayoutOperation(
          elements.duplicateBoxLayoutBtn,
          "Duplicating layout...",
          "Unable to duplicate layout",
          async () => {
            const layout = selectedSetupLayout();
            if (!layout) {
              throw new Error("Choose a layout to duplicate");
            }
            const now = new Date().toISOString();
            const duplicate: BoxLayout = {
              ...layout,
              id: createId("layout"),
              name: `${layout.name} Copy`,
              boxes: layout.boxes.map((box) => ({ ...box, id: createId("layout-box") })),
              createdAt: now,
              updatedAt: now
            };
            library = { ...library, layouts: [...library.layouts, duplicate] };
            await persistLibrary();
            refreshSelects({ layoutId: duplicate.id });
            elements.layoutSetupSelect.value = duplicate.id;
            elements.layoutNameInput.value = duplicate.name;
            renderLayoutPreview();
            syncLayoutEditorState();
            return `Duplicated ${duplicate.boxes.length} boxes`;
          }
        );
      });

      elements.deleteBoxLayoutBtn.addEventListener("click", () => {
        const layout = selectedSetupLayout();
        if (!layout) {
          setLayoutSetupError("Choose a layout to delete");
          input.uiManager.notify("Choose a layout to delete.");
          return;
        }
        if (!input.windowRef.confirm(`Delete layout "${layout.name}" and its presets?`)) {
          return;
        }
        void runLayoutOperation(
          elements.deleteBoxLayoutBtn,
          "Deleting layout...",
          "Unable to delete layout",
          async () => {
            library = deleteLayoutFromLibrary(library, layout.id);
            await persistLibrary();
            refreshSelects();
            elements.layoutNameInput.value = "";
            renderLayoutPreview();
            syncLayoutEditorState();
            return `Deleted ${layout.name}`;
          }
        );
      });

      elements.applyBoxLayoutBtn.addEventListener("click", () => {
        const layout = selectedLayout();
        if (!layout) {
          input.uiManager.notify("Choose a box layout first", 5000);
          return;
        }
        void runLayoutOperation(
          elements.applyBoxLayoutBtn,
          `Applying ${layout.boxes.length} boxes...`,
          "Unable to apply box layout",
          async () => {
            elements.layoutPlacementNotice.textContent = `Applying ${layout.boxes.length} boxes...`;
            elements.layoutPlacementNotice.dataset.state = "busy";
            await yieldToUi();
            const message = await applyLayout(layout);
            input.uiManager.notify(message);
            return message;
          }
        );
      });

      elements.applyBoxLayoutFromSetupBtn.addEventListener("click", () => {
        const layout = selectedSetupLayout();
        if (!layout) {
          setLayoutSetupError("Choose a box layout first");
          input.uiManager.notify("Choose a box layout first", 5000);
          return;
        }
        void runLayoutOperation(
          elements.applyBoxLayoutFromSetupBtn,
          `Applying ${layout.boxes.length} boxes...`,
          "Unable to apply box layout",
          async () => {
            elements.layoutPlacementNotice.textContent = `Applying ${layout.boxes.length} boxes...`;
            elements.layoutPlacementNotice.dataset.state = "busy";
            await yieldToUi();
            const message = await applyLayout(layout);
            input.uiManager.notify(message);
            return message;
          }
        );
      });

      elements.moveSelectedBoxesBtn.addEventListener("click", () => {
        try {
          input.canvasController.raw.translateSelectedBoxes({
            x: readFinite(elements.selectionMoveXInput, "Selection X"),
            y: readFinite(elements.selectionMoveYInput, "Selection Y")
          });
          input.windowRef.dispatchEvent(new Event("easy-labeling:history-change"));
        } catch (error: unknown) {
          input.uiManager.notify(error instanceof Error ? error.message : "Unable to move selection", 5000);
        }
      });

      elements.resizeSelectedBoxesBtn.addEventListener("click", () => {
        try {
          const side = (field: HTMLInputElement, name: string): number | null => (field.value.trim() === "" ? null : readFinite(field, name));
          const width = side(elements.selectionResizeWidthInput, "Width");
          const height = side(elements.selectionResizeHeightInput, "Height");
          if (width === null && height === null) {
            throw new Error("Enter a width or height to resize the selection");
          }
          const mode = elements.selectionResizeModeSelect.value === "to" ? "to" : "by";
          const count = input.canvasController.raw.resizeSelectedBoxes({ mode, width, height });
          input.windowRef.dispatchEvent(new Event("easy-labeling:history-change"));
          input.uiManager.notify(`Resized ${count} box${count === 1 ? "" : "es"}`);
        } catch (error: unknown) {
          input.uiManager.notify(error instanceof Error ? error.message : "Unable to resize selection", 5000);
        }
      });

      elements.openLayoutSetupBtn.addEventListener("click", () => {
        try {
          if (!input.state.session.currentImage) {
            throw new Error("Load an image before opening Layout Setup");
          }
          const layoutId = elements.boxLayoutSelect.value || library.layouts[0]?.id || "";
          refreshSelects({ layoutId });
          elements.layoutSetupSourceName.textContent = input.state.session.currentImageFile?.name ?? "Current image";
          elements.layoutSetupSelect.value = layoutId;
          elements.layoutNameInput.value = selectedSetupLayout()?.name ?? "";
          elements.layoutCaptureScopeSelect.value = input.canvasController.raw.getSelectedBoxCount() > 0 ? "selected" : "all";
          setLayoutSetupError(null);
          setLayoutOperationStatus("idle", "Ready");
          syncLayoutEditorState();
          renderLayoutPreview();
          elements.layoutSetupModal.show();
          if (!selectedSetupLayout()) {
            elements.layoutNameInput.focus();
          }
        } catch (error: unknown) {
          input.uiManager.notify(error instanceof Error ? error.message : "Unable to open layout setup", 5000);
        }
      });

      elements.layoutSetupSelect.addEventListener("change", () => {
        if (elements.layoutSetupSelect.value) {
          elements.boxLayoutSelect.value = elements.layoutSetupSelect.value;
          elements.templateLayoutSelect.value = elements.layoutSetupSelect.value;
        }
        const layout = selectedSetupLayout();
        elements.layoutNameInput.value = layout?.name ?? "";
        if (!layout) {
          elements.layoutCaptureScopeSelect.value = input.canvasController.raw.getSelectedBoxCount() > 0 ? "selected" : "all";
        }
        setLayoutSetupError(null);
        syncLayoutEditorState();
        renderLayoutPreview();
        renderLayoutGhostPreview();
      });
      elements.layoutNameInput.addEventListener("input", () => {
        setLayoutSetupError(null);
        syncLayoutEditorState();
        renderLayoutPreview();
      });
      elements.layoutCaptureScopeSelect.addEventListener("change", () => {
        setLayoutSetupError(null);
        syncLayoutEditorState();
        renderLayoutPreview();
      });
      elements.boxLayoutSelect.addEventListener("pointerdown", () => {
        layoutSelectionArmed = true;
      });
      elements.boxLayoutSelect.addEventListener("keydown", () => {
        layoutSelectionArmed = true;
      });
      elements.boxLayoutSelect.addEventListener("blur", () => {
        layoutSelectionArmed = false;
      });
      elements.boxLayoutSelect.addEventListener("change", () => {
        elements.layoutSetupSelect.value = elements.boxLayoutSelect.value;
        elements.applyBoxLayoutBtn.disabled = !selectedLayout();
        layoutGhostVisible = layoutSelectionArmed && Boolean(selectedLayout());
        layoutSelectionArmed = false;
        renderLayoutGhostPreview();
      });
      elements.previewBoxLayoutBtn.addEventListener("click", () => {
        try {
          renderLayoutPreview();
          setLayoutSetupError(null);
        } catch (error: unknown) {
          setLayoutSetupError(error);
        }
      });

      elements.openTemplateMatchingBtn.addEventListener("click", () => {
        if (elements.openTemplateMatchingBtn.disabled) {
          return;
        }
        const release = (): void => {
          elements.openTemplateMatchingBtn.disabled = false;
          elements.openTemplateMatchingBtn.removeAttribute("aria-busy");
        };
        elements.openTemplateMatchingBtn.disabled = true;
        elements.openTemplateMatchingBtn.setAttribute("aria-busy", "true");
        void runCancellableMatchingOperation({
          title: "Opening template setup",
          detail: "Loading preset and reference image",
          stoppedMessage: "Opening template setup stopped."
        }, async (operation) => {
          if (!input.state.session.currentImage) {
            throw new Error("Load an image before opening Template Matching Setup");
          }
          elements.templateMatchingSourceName.textContent = input.state.session.currentImageFile?.name ?? "Current image";
          refreshSelects();
          refreshSourceImageSelect();
          const preset = selectedPreset();
          if (preset) {
            await loadPresetForm(preset);
          } else {
            resetPresetForm();
          }
          throwIfOperationCancelled(operation.signal);
          elements.templateMatchingModal.show();
          // The engine may still be starting in the background: closing the setup meanwhile must not lock the button.
          release();
          elements.templateMatchTimings.textContent = "Loading OpenCV engine...";
          setMatchingEngineStatus("loading", "Matching engine: Loading");
          operation.update({ detail: "Initializing OpenCV matching engine" });
          const warmup = await getMatchingService().warmUp();
          throwIfOperationCancelled(operation.signal);
          elements.templateMatchTimings.textContent = `OpenCV initialized in ${warmup.engineInitializationMs.toFixed(1)} ms`;
          setMatchingEngineStatus("ready", "Matching engine: Ready");
        }).catch((error: unknown) => {
          input.uiManager.notify(error instanceof Error ? error.message : "Unable to open template setup", 5000);
        }).finally(() => {
          release();
          if (!elements.templateMatchingModal._isShown) {
            elements.openTemplateMatchingBtn.focus();
          }
        });
      });

      elements.newAutomationPresetBtn.addEventListener("click", resetPresetForm);
      elements.templatePresetSelect.addEventListener("change", () => {
        const presetId = elements.templatePresetSelect.value;
        elements.automationPresetSelect.value = presetId;
        activePresetId = presetId || null;
        elements.exportAutomationPresetBtn.disabled = !library.presets.some((preset) => preset.id === presetId);
        batchController.hidePreflight();
        elements.templatePresetSelect.disabled = true;
        void (async () => {
          const preset = library.presets.find((candidate) => candidate.id === presetId);
          if (preset) {
            await loadPresetForm(preset);
          } else {
            resetPresetForm();
          }
        })().catch(showSettingsError).finally(() => {
          elements.templatePresetSelect.disabled = false;
        });
      });
      elements.templateSourceImageSelect.addEventListener("change", () => {
        void (async () => {
          const file = input.state.session.imageFiles.find((candidate) => candidate.name === elements.templateSourceImageSelect.value);
          if (!file) {
            throw new Error("The selected reference image is unavailable");
          }
          await input.fileSystem.loadImage(file);
          const image = input.state.session.currentImage;
          if (!image) {
            throw new Error("Unable to decode the selected reference image");
          }
          activePresetId = null;
          activeTemplateDataUrl = null;
          templateRoiDirty = false;
          elements.exportAutomationPresetBtn.disabled = true;
          elements.templateMatchingSourceName.textContent = file.name;
          elements.templateMatchScore.textContent = "No preview yet";
          elements.templateMatchCoordinates.textContent = "";
          elements.templateMatchTimings.textContent = "";
          elements.templateMatchCandidates.replaceChildren();
          invalidateTemplateMatch();
          setTemplateWorkspaceImage(image);
          setTemplateInteractionMode("template-roi");
          workspace.renderPreviews(readPreprocessing());
          clearSettingsError();
        })().catch(showSettingsError);
      });
      elements.deleteAutomationPresetBtn.addEventListener("click", () => {
        void (async () => {
          const preset = activePresetId ? library.presets.find((candidate) => candidate.id === activePresetId) : null;
          if (!preset || !input.windowRef.confirm(`Delete preset "${preset.name}"?`)) {
            return;
          }
          const templateStillUsed = library.presets.some((candidate) => candidate.id !== preset.id && candidate.templateId === preset.templateId);
          library = {
            ...library,
            presets: library.presets.filter((candidate) => candidate.id !== preset.id),
            templates: templateStillUsed ? library.templates : library.templates.filter((template) => template.id !== preset.templateId)
          };
          await persistLibrary();
          refreshSelects();
          resetPresetForm();
        })().catch(showSettingsError);
      });
      elements.exportAutomationPresetBtn.addEventListener("click", () => {
        void (async () => {
          clearSettingsError();
          const presetFile = createPresetFileDocument(library, activePresetId ?? "");
          const preset = presetFile.presets[0];
          if (!preset) {
            throw new Error("Choose a preset to save");
          }
          await saveJsonFile(
            "preset",
            serializeAutomationLibrary(presetFile),
            portableJsonFileName(preset.name, "template-preset", "preset")
          );
        })().catch(showSettingsError);
      });
      elements.importAutomationPresetBtn.addEventListener("click", () => {
        if (!input.windowRef.openEasyLabelingLibraryFile) {
          elements.importAutomationPresetInput.click();
          return;
        }
        clearSettingsError();
        void (async () => {
          const file = await input.windowRef.openEasyLabelingLibraryFile?.("preset", input.state.session.imageFolderHandle as FileSystemDirectoryHandle | null);
          if (file) {
            await importPresetFileContents(file.contents);
          }
        })().catch((error: unknown) => {
          showSettingsError(error);
          input.uiManager.notify(error instanceof Error ? error.message : "Unable to load template preset file", 6000);
        });
      });
      elements.importAutomationPresetInput.addEventListener("change", () => {
        clearSettingsError();
        void (async () => {
          const file = elements.importAutomationPresetInput.files?.[0];
          if (!file) {
            return;
          }
          await importPresetFileContents(await file.text());
        })().catch((error: unknown) => {
          showSettingsError(error);
          input.uiManager.notify(error instanceof Error ? error.message : "Unable to load template preset file", 6000);
        }).finally(() => {
          elements.importAutomationPresetInput.value = "";
        });
      });

      elements.templateSearchRoiToggle.addEventListener("change", () => {
        elements.templateSearchRoiInputs.hidden = !elements.templateSearchRoiToggle.checked;
      });
      elements.templatePointerRoiRadio.addEventListener("change", () => {
        if (elements.templatePointerRoiRadio.checked) {
          setTemplateInteractionMode("template-roi");
        }
      });
      elements.templatePointerEditRoiRadio.addEventListener("change", () => {
        if (elements.templatePointerEditRoiRadio.checked) {
          setTemplateInteractionMode("edit-roi");
        }
      });
      elements.templatePointerSelectRadio.addEventListener("change", () => {
        if (elements.templatePointerSelectRadio.checked) {
          setTemplateInteractionMode("select-results");
        }
      });
      elements.templateLayoutOpacityInput.addEventListener("input", syncTemplateLayoutOpacity);
      input.windowRef.addEventListener("easy-labeling:toggle-template-pointer-mode", toggleTemplateInteractionMode);
      input.documentRef.addEventListener("pointerdown", (event) => {
        if (!elements.templateMatchContextMenu.hidden
          && event.target instanceof Node
          && !elements.templateMatchContextMenu.contains(event.target)) {
          hideTemplateMatchContextMenu();
        }
      });
      input.documentRef.getElementById("templateMatchingModal")?.addEventListener("hidden.bs.modal", () => {
        hideTemplateMatchContextMenu();
      });
      input.documentRef.getElementById("templateMatchingModal")?.addEventListener("shown.bs.modal", () => {
        workspace.fitToView();
      });
      elements.templateMatchContextAssignBtn.addEventListener("click", assignContextTemplateMatchClass);
      elements.templateMatchContextMenu.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          hideTemplateMatchContextMenu(true);
        }
      });
      elements.templateMatchContextClassInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          assignContextTemplateMatchClass();
        }
      });
      elements.templateMatchContextDeleteBtn.addEventListener("click", deleteContextTemplateMatch);
      elements.templateOutputLayoutRadio.addEventListener("change", () => {
        syncOutputModeUi();
        invalidateTemplateMatch();
      });
      elements.templateOutputMultipleRadio.addEventListener("change", () => {
        syncOutputModeUi();
        invalidateTemplateMatch();
      });
      elements.templateApplyAllMatchesRadio.addEventListener("change", () => {
        if (elements.templateApplyAllMatchesRadio.checked) {
          renderMultipleMatchSelection();
        }
      });
      elements.templateApplySelectedMatchesRadio.addEventListener("change", () => {
        if (elements.templateApplySelectedMatchesRadio.checked) {
          renderMultipleMatchSelection();
        }
      });
      elements.selectAllTemplateMatchesBtn.addEventListener("click", () => {
        const candidates = lastTemplateMatchResult?.matches ?? [];
        elements.templateApplySelectedMatchesRadio.checked = true;
        elements.templateApplyAllMatchesRadio.checked = false;
        selectedTemplateMatchIndices.clear();
        candidates.forEach((_, index) => selectedTemplateMatchIndices.add(index));
        renderMultipleMatchSelection();
      });
      elements.clearTemplateMatchSelectionBtn.addEventListener("click", () => {
        selectedTemplateMatchIndices.clear();
        renderMultipleMatchSelection();
      });
      elements.assignTemplateMatchClassBtn.addEventListener("click", () => {
        let classId: string;
        try {
          classId = parseNonNegativeClassId(elements.templateMultipleClassIdInput.value);
        } catch (error: unknown) {
          elements.templateMultipleClassIdInput.classList.add("is-invalid");
          showSettingsError(error);
          elements.templateMultipleClassIdInput.focus();
          return;
        }
        elements.templateMultipleClassIdInput.value = classId;
        elements.templateMultipleClassIdInput.classList.remove("is-invalid");
        selectedTemplateMatchIndices.forEach((index) => assignedTemplateMatchClasses.set(index, classId));
        clearSettingsError();
        renderMultipleMatchSelection();
      });
      elements.templateMultipleClassIdInput.addEventListener("input", () => {
        elements.templateMultipleClassIdInput.classList.remove("is-invalid");
        if (lastTemplateMatchResult && readOutputMode() === "multiple-detection-boxes") {
          renderMultipleMatchSelection();
        }
      });
      const previewInputs: HTMLElement[] = [
        elements.templateGrayscaleToggle,
        elements.templateBlurToggle,
        elements.templateBlurKernelInput,
        elements.templateBlurSigmaInput,
        elements.templateNoiseToggle,
        elements.templateNoiseSigmaInput,
        elements.templateNoiseSeedInput
      ];
      previewInputs.forEach((element) => element.addEventListener("input", () => {
        try {
          invalidateTemplateMatch();
          workspace.renderPreviews(readPreprocessing());
          clearSettingsError();
        } catch (error: unknown) {
          showSettingsError(error);
        }
      }));

      elements.testTemplateMatchBtn.addEventListener("click", () => {
        clearSettingsError();
        elements.testTemplateMatchBtn.disabled = true;
        void runCancellableMatchingOperation({
          title: "Testing template match",
          detail: "Preparing template and image pixels",
          stoppedMessage: "Template matching stopped."
        }, testMatch).catch(showSettingsError).finally(() => {
          elements.testTemplateMatchBtn.disabled = false;
        });
      });
      const matchingInputs: HTMLElement[] = [
        elements.templateMatchingAccurateRadio,
        elements.templateMatchingFastRadio,
        elements.templateMinimumScoreInput,
        elements.templateSearchRoiToggle,
        elements.templateSearchXInput,
        elements.templateSearchYInput,
        elements.templateSearchWidthInput,
        elements.templateSearchHeightInput,
        elements.templateMaximumDetectionsInput,
        elements.templateStrictNonOverlapToggle,
        elements.templateNmsIouInput,
        elements.templatePaddingXInput,
        elements.templatePaddingYInput
      ];
      matchingInputs.forEach((element) => {
        element.addEventListener("input", invalidateTemplateMatch);
        element.addEventListener("change", invalidateTemplateMatch);
      });
      elements.templateLayoutSelect.addEventListener("change", () => {
        const layoutId = elements.templateLayoutSelect.value;
        elements.boxLayoutSelect.value = layoutId;
        elements.layoutSetupSelect.value = layoutId;
        elements.applyBoxLayoutBtn.disabled = !selectedLayout();
        elements.applyBoxLayoutFromSetupBtn.disabled = !selectedSetupLayout();
        elements.layoutNameInput.value = selectedSetupLayout()?.name ?? "";
        layoutGhostVisible = false;
        clearLayoutGhostPreview();
        syncLayoutEditorState();
        renderTemplateLayoutPreview();
      });
      const layoutPreviewInputs: HTMLElement[] = [
        elements.templateRelationXInput,
        elements.templateRelationYInput,
        elements.templateManualXInput,
        elements.templateManualYInput
      ];
      layoutPreviewInputs.forEach((element) => {
        element.addEventListener("input", renderTemplateLayoutPreview);
        element.addEventListener("change", renderTemplateLayoutPreview);
      });
      elements.applyTemplateMatchBtn.addEventListener("click", () => {
        try {
          applyTemplateResult();
        } catch (error: unknown) {
          showSettingsError(error);
        }
      });
      elements.saveAutomationPresetBtn.addEventListener("click", () => {
        if (elements.saveAutomationPresetBtn.disabled) {
          return;
        }
        clearSettingsError();
        elements.saveAutomationPresetBtn.disabled = true;
        elements.saveAutomationPresetBtn.setAttribute("aria-busy", "true");
        void savePreset().catch(showSettingsError).finally(() => {
          elements.saveAutomationPresetBtn.disabled = false;
          elements.saveAutomationPresetBtn.removeAttribute("aria-busy");
        });
      });

      elements.runAutomationCurrentBtn.addEventListener("click", () => {
        if (elements.runAutomationCurrentBtn.disabled) {
          return;
        }
        elements.runAutomationCurrentBtn.disabled = true;
        elements.runAutomationCurrentBtn.setAttribute("aria-busy", "true");
        elements.runAutomationBatchBtn.disabled = true;
        elements.openTemplateMatchingBtn.disabled = true;
        void runCancellableMatchingOperation({
          title: "Running template automation",
          detail: "Preparing current image",
          stoppedMessage: "Current image automation stopped."
        }, runSelectedPresetOnCurrentImage).catch((error: unknown) => {
          input.uiManager.notify(error instanceof Error ? error.message : "Current image automation failed", 7000);
        }).finally(() => {
          elements.runAutomationCurrentBtn.disabled = false;
          elements.runAutomationCurrentBtn.removeAttribute("aria-busy");
          elements.runAutomationBatchBtn.disabled = false;
          elements.openTemplateMatchingBtn.disabled = false;
        });
      });

      elements.automationPresetSelect.addEventListener("change", () => {
        const presetId = elements.automationPresetSelect.value;
        activePresetId = presetId || null;
        elements.templatePresetSelect.value = presetId;
        elements.exportAutomationPresetBtn.disabled = !library.presets.some((preset) => preset.id === presetId);
        batchController.hidePreflight();
        if (elements.templateMatchingModal._isShown) {
          const preset = selectedPreset();
          void (preset ? loadPresetForm(preset) : Promise.resolve(resetPresetForm())).catch(showSettingsError);
        }
      });

      input.windowRef.addEventListener("easy-labeling:canvas-view-change", () => {
        renderLayoutGhostPreview();
      });
      input.windowRef.addEventListener("easy-labeling:image-change", () => {
        layoutGhostVisible = false;
        clearLayoutGhostPreview();
      });

      elements.exportAutomationLibraryBtn.addEventListener("click", () => {
        void (async () => {
          const layout = selectedSetupLayout();
          if (!layout) {
            throw new Error("Choose a layout to export");
          }
          await saveJsonFile(
            "layout",
            `${JSON.stringify(layout, null, 2)}\n`,
            portableJsonFileName(layout.name, "box-layout", "layout")
          );
        })().catch((error: unknown) => {
          input.uiManager.notify(error instanceof Error ? error.message : "Unable to export box layout");
        });
      });
      elements.importAutomationLibraryBtn.addEventListener("click", () => {
        if (!input.windowRef.openEasyLabelingLibraryFile) {
          elements.importAutomationLibraryInput.click();
          return;
        }
        setLayoutSetupError(null);
        void (async () => {
          const file = await input.windowRef.openEasyLabelingLibraryFile?.("layout", input.state.session.imageFolderHandle as FileSystemDirectoryHandle | null);
          if (file) {
            await importLayoutFileContents(file.contents);
          }
        })().catch((error: unknown) => {
          setLayoutSetupError(error);
          input.uiManager.notify(error instanceof Error ? error.message : "Unable to import box layout", 6000);
        });
      });
      elements.importAutomationLibraryInput.addEventListener("change", () => {
        void (async () => {
          const file = elements.importAutomationLibraryInput.files?.[0];
          if (!file) {
            return;
          }
          await importLayoutFileContents(await file.text());
        })().catch((error: unknown) => {
          setLayoutSetupError(error);
          input.uiManager.notify(error instanceof Error ? error.message : "Unable to import box layout", 6000);
        }).finally(() => {
          elements.importAutomationLibraryInput.value = "";
        });
      });
    },

    async refreshLibrary(options = {}): Promise<void> {
      const folder = input.state.session.imageFolderHandle;
      const selectedLayoutId = elements.boxLayoutSelect.value;
      const selectedPresetId = elements.automationPresetSelect.value;
      datasetLibrary = folder
        ? await loadAutomationLibrary(folder as unknown as DirectoryHandleLike)
        : createEmptyAutomationLibrary();
      profileLibrary = createEmptyAutomationLibrary();
      profileFileNames = { presets: new Map(), layouts: new Map() };
      library = datasetLibrary;
      if (input.windowRef.listEasyLabelingLibraryFiles) {
        try {
          const [layoutFiles, presetFiles] = await Promise.all([
            input.windowRef.listEasyLabelingLibraryFiles("layout"),
            input.windowRef.listEasyLabelingLibraryFiles("preset")
          ]);
          const profile = loadAutomationProfileFiles(layoutFiles, presetFiles);
          profileLibrary = profile.document;
          profileFileNames = profile.fileNames;
          library = mergeNewestAutomationLibraries(profileLibrary, datasetLibrary);
          if (profile.errors.length > 0) {
            input.uiManager.notify(
              `Some saved automation files were skipped:\n${profile.errors.join("\n")}`,
              8000
            );
          }
        } catch (error: unknown) {
          input.uiManager.notify(
            `Unable to scan saved automation files: ${error instanceof Error ? error.message : String(error)}`,
            6000
          );
        }
      }
      savedLibrary = library;
      layoutGhostVisible = false;
      const layoutId = resolveAutomationSelectionId(library.layouts, selectedLayoutId, options.selectFirst ?? false);
      const presetId = resolveAutomationSelectionId(library.presets, selectedPresetId, options.selectFirst ?? false);
      activePresetId = presetId || null;
      refreshSelects({ layoutId, presetId });
      layoutGhostVisible = false;
      renderLayoutGhostPreview();
    },

    showSelectedLayoutPreview(): void {
      layoutGhostVisible = false;
      clearLayoutGhostPreview();
    },

    hideSelectedLayoutPreview(): void {
      layoutGhostVisible = false;
      clearLayoutGhostPreview();
    }
  };
}
