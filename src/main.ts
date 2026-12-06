import { createApp } from "./app/createApp.js";
import type { AppServiceFactories } from "./app/contracts.js";
import {
  createCanvasControllerAdapter,
  type RuntimeCanvasController
} from "./bootstrap/canvas-controller-adapter.js";
import { createEventManagerAdapter, type RuntimeEventManager } from "./bootstrap/event-manager-adapter.js";
import { createFileSystemAdapter, type RuntimeFileSystem } from "./bootstrap/file-system-adapter.js";
import {
  getBrowserRuntimeSnapshot,
  resolveCdnRuntimeGlobals,
  runLegacyUnsupportedGate,
  type CdnRuntimeGlobals
} from "./bootstrap/runtime.js";
import { createUiManagerAdapter, type RuntimeUiManager } from "./bootstrap/ui-manager-adapter.js";
import { ensureAnnotationId, isActiveSelectionObject, isRectObject } from "./features/canvas/fabric-types.js";
import { normalizeFilterClassKey } from "./ui/filter-state.js";
import { installModalDragging } from "./ui/modal-drag.js";
import { attachPresetPickers } from "./ui/preset-picker.js";

export type { CdnRuntimeGlobals };

interface TestApi {
  getRectCount(): number;
  seedDetectionBoxesForTest(count: number): void;
  getCurrentImageName(): string;
  getVisibleRectCount(): number;
  getVisibleClassKeys(): string[];
  getVisibleLabelRowCount(): number;
  getRectGeometries(): Array<{
    annotationId: string;
    left: number;
    right: number;
    top: number;
    bottom: number;
    width: number;
    height: number;
  }>;
  getSelectedRectIds(): string[];
  /** Class and display opacity of every box (Refine dims unmarked boxes while marks show). */
  getRectStates(): Array<{ annotationId: string; classId: string; opacity: number }>;
  /** Text of each box's shown canvas tag ("" when hidden). */
  getLabelTagTexts(): Array<{ annotationId: string; text: string }>;
  getLabelsAsYolo(): string;
  getReviewSummary(): { minimumBoxSizePx: number; findingCount: number };
  /** The Review task's check: images never checked or changed since their check. False when stopped. */
  refreshReviewFindings(options?: { all?: boolean }): Promise<boolean>;
  /** Writes an image's label file the way automation batches do (queues its review). */
  writeDetectionLabelsForTest(imageName: string, yolo: string): Promise<void>;
  getReviewFindings(): Record<string, unknown>;
  /** Per-image label/mask status behind the image list (box counts included). */
  getImageWorkflowStatuses(): Record<string, unknown>;
  /** Decodes an image of the open folder with the app's decoder (as automation and image loading do). */
  decodeImageForTest(name: string): Promise<HTMLImageElement>;
  getActiveSelectionBounds(): {
    left: number;
    top: number;
    width: number;
    height: number;
  } | null;
  getSegmentationSummary(): {
    activeClassId: string;
    requiresClassSelection?: boolean;
    activeTool: string;
    overlayVisible: boolean;
    overlayOpacity: number;
    visibleClassIds: string[];
  } | null;
  getEdgeSamStatus(): {
    phase: string;
    backend: string | null;
    imageCacheKey: string | null;
    encoderRuns: number;
    message: string | null;
  } | null;
  getSegmentationViewSource(): string | null;
  getSegmentationPreprocessingConfig(): Record<string, unknown> | null;
  /** The element of the base image object (the shown Original or Processed image). */
  getCanvasBackgroundElement(): CanvasImageSource | null;
  getSegmentationEdgeSamInputSource(): string | null;
  getSegmentationSuperpixelInputSource(): string | null;
  /** The superpixels the Segmentation superpixel tool uses now (labels, boundaries, regions). */
  getSegmentationSuperpixels(): import("./features/segmentation/superpixels.js").SuperpixelResult | null;
  getCanvasViewportTransform(): [number, number, number, number, number, number];
  setCanvasViewportTransform(transform: [number, number, number, number, number, number]): void;
  getSegmentationMaskBounds(): {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  } | null;
  getSegmentationClassAtPoint(x: number, y: number): string | null;
  getSegmentationOverlayPixel(x: number, y: number): number[] | null;
  getCanvasObjectCounts(): Record<string, number>;
  getCanvasLayerCounts(): {
    baseImages: number;
    segmentationOverlays: number;
    otherImages: number;
  };
  getCanvasBaseImageInfo(): {
    width: number;
    height: number;
    sourceWidth: number;
    sourceHeight: number;
  } | null;
  canUndo(): boolean;
  canRedo(): boolean;
  selectRectsByIndex(indices: number[]): void;
}

export function getCdnRuntimeGlobals(
  scope: Pick<Window, "fabric" | "Tiff" | "bootstrap"> = window
): CdnRuntimeGlobals {
  return resolveCdnRuntimeGlobals(scope);
}

export function createBootstrapProbe(): "scaffold-ready" {
  return "scaffold-ready";
}

function bootstrapBrowserRuntime(): void {
  installModalDragging(document);
  const gateResult = runLegacyUnsupportedGate({
    windowRef: window,
    documentRef: document,
    navigatorRef: navigator,
    alertRef: window.alert.bind(window)
  });
  if (!gateResult.supported) {
    return;
  }

  const runtimeGlobals = resolveCdnRuntimeGlobals(window);

  const factories: AppServiceFactories = {
    createCanvasController: ({ state }) => {
      return createCanvasControllerAdapter({
        state,
        fabricRef: runtimeGlobals.fabric,
        documentRef: document,
        windowRef: window
      });
    },
    createUIManager: ({ state }) => {
      return createUiManagerAdapter({
        state,
        documentRef: document,
        bootstrapRef: runtimeGlobals.bootstrap,
        windowRef: window,
        storage: localStorage
      });
    },
    createFileSystem: ({ state }) => {
      return createFileSystemAdapter({
        state,
        windowRef: window,
        tiffRef: runtimeGlobals.Tiff
      });
    },
    createEventManager: ({ state, uiManager, fileSystem, canvasController }) => {
      return createEventManagerAdapter({
        state,
        uiManager: uiManager as RuntimeUiManager,
        fileSystem: fileSystem as RuntimeFileSystem,
        canvasController: canvasController as RuntimeCanvasController,
        windowRef: window,
        documentRef: document
      });
    }
  };

  const appResult = createApp({
    runtime: {
      getBrowserRuntimeSnapshot: () => getBrowserRuntimeSnapshot(window, navigator)
    },
    factories
  });

  if (!appResult.ok) {
    return;
  }

  appResult.app.init();
  attachPresetPickers(document, window);

  const runtimeUiManager = appResult.app.uiManager as RuntimeUiManager;
  const runtimeCanvasController = appResult.app.canvasController as RuntimeCanvasController;
  // Browsers may restore the last checked workflow radio after scripts have
  // initialized. Repeat this on the first frame so new sessions always open
  // in Detection mode.
  const startInDetectionMode = (): void => {
    runtimeCanvasController.setWorkflow?.("detection");
    runtimeUiManager.setWorkflow("detection");
    const detectionTab = document.getElementById("detectionWorkflowTab") as HTMLInputElement | null;
    const segmentationTab = document.getElementById("segmentationWorkflowTab") as HTMLInputElement | null;
    if (detectionTab && segmentationTab) {
      detectionTab.checked = true;
      segmentationTab.checked = false;
    }
  };
  startInDetectionMode();
  window.requestAnimationFrame(startInDetectionMode);
  runtimeCanvasController.setMode?.(appResult.app.state.view.currentMode);
  runtimeUiManager.updateLabelFolderButton?.(false);
  let testSelectionIds: string[] = [];
  runtimeUiManager.restoreDarkModeFromStorage();
  runtimeUiManager.setDirectoryPickerSupport(typeof window.showDirectoryPicker === "function");
  runtimeUiManager.setupSplitters();

  // Desktop app: the Preset Library over the profile folders (loaded on first use, like the Refine Lab).
  const presetLibraryButton = document.getElementById("presetLibraryBtn");
  if (presetLibraryButton && typeof (window as { getEasyLabelingProfileDirectory?: unknown }).getEasyLabelingProfileDirectory === "function") {
    presetLibraryButton.hidden = false;
    presetLibraryButton.addEventListener("click", () => {
      void import("./ui/preset-manager.js").then(({ openPresetManager }) => openPresetManager(document, window));
    });
  }

  // Desktop app: AI agents call in through easy-labeling-mcp.exe (src-tauri/src/agent.rs evals these).
  const agentBridge = window.easyLabelingAgentBridge;
  if (agentBridge) {
    let agent: Promise<import("./bootstrap/agent-runtime.js").AgentRuntime> | null = null;
    const loadAgent = () => agent ??= import("./bootstrap/agent-runtime.js").then(({ startAgentRuntime }) => startAgentRuntime({
      state: appResult.app.state,
      canvasController: runtimeCanvasController,
      fileSystem: appResult.app.fileSystem as RuntimeFileSystem,
      documentRef: document,
      bridge: agentBridge,
      openImageFolder: appResult.app.eventManager.openImageFolder?.bind(appResult.app.eventManager),
      syncAfterEdit: appResult.app.eventManager.syncAfterEdit?.bind(appResult.app.eventManager),
      refineAgent: () => (appResult.app.eventManager as Partial<RuntimeEventManager>).refineAgent?.() ?? null,
      automationAgent: () => (appResult.app.eventManager as Partial<RuntimeEventManager>).automationAgent?.() ?? null,
      inferenceAgent: () => (appResult.app.eventManager as Partial<RuntimeEventManager>).inferenceAgent?.() ?? null
    }));
    Reflect.set(window, "__easyLabelingAgent", {
      dispatch: (request: import("./features/agent/agent-api.js").AgentRequest) => {
        loadAgent().then((runtime) => runtime.dispatch(request)).catch((error: unknown) => {
          void agentBridge.reply(request.id, false, null, { code: "failed", message: String(error) });
        });
      },
      cancel: (id: string) => {
        void agent?.then((runtime) => runtime.cancel(id));
      }
    });
    const agentPanelButton = document.getElementById("agentPanelBtn");
    if (agentPanelButton) {
      agentPanelButton.hidden = false;
      agentPanelButton.addEventListener("click", () => { void loadAgent().then((runtime) => runtime.togglePanel()); });
    }
  }

  Reflect.set(window, "__easyLabelingTestApi", {
    getRectCount: () => runtimeCanvasController.raw.getObjects("rect").length,
    seedDetectionBoxesForTest: (count: number) => {
      const normalizedCount = Math.max(0, Math.floor(count));
      runtimeCanvasController.raw.applyDetectionBoxes(
        Array.from({ length: normalizedCount }, (_value, index) => ({
          classId: String(index % 5),
          x: (index % 100) * 7,
          y: Math.floor(index / 100) * 7,
          width: 5,
          height: 5
        })),
        { replaceExisting: true }
      );
    },
    getCurrentImageName: () => appResult.app.state.session.currentImageFile?.name ?? "",
    refreshReviewFindings: (options?: { all?: boolean }) => (appResult.app.fileSystem as RuntimeFileSystem).refreshReviewFindings(options),
    writeDetectionLabelsForTest: (imageName: string, yolo: string) => (appResult.app.fileSystem as RuntimeFileSystem).writeDetectionLabels(imageName, yolo),
    getReviewFindings: () => Object.fromEntries(appResult.app.state.session.reviewFindings),
    getImageWorkflowStatuses: () => Object.fromEntries(appResult.app.state.session.imageWorkflowStatus),
    decodeImageForTest: async (name: string) => {
      const handle = appResult.app.state.session.imageFiles.find((file) => file.name === name);
      if (!handle) throw new Error(`No image named ${name}`);
      return (appResult.app.fileSystem as RuntimeFileSystem).decodeImageForAutomation(handle as unknown as Parameters<RuntimeFileSystem["decodeImageForAutomation"]>[0]);
    },
    getReviewSummary: () => {
      const imageName = appResult.app.state.session.currentImageFile?.name;
      return {
        minimumBoxSizePx: appResult.app.state.session.reviewState.settings.minimumBoxSizePx,
        findingCount: imageName ? appResult.app.state.session.reviewFindings.get(imageName)?.issues.length ?? 0 : 0
      };
    },
    getVisibleRectCount: () => {
      return runtimeCanvasController.raw
        .getObjects("rect")
        .filter((rect) => rect.visible !== false)
        .length;
    },
    getVisibleClassKeys: () => {
      const visibleClassKeys = runtimeCanvasController.raw
        .getObjects("rect")
        .filter((rect) => rect.visible !== false)
        .map((rect) => normalizeFilterClassKey(rect.labelClass));
      return [...new Set(visibleClassKeys)].sort((left, right) => {
        return left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" });
      });
    },
    getVisibleLabelRowCount: () => {
      return runtimeUiManager.elements.labelList.querySelectorAll("li[data-index]").length;
    },
    getRectGeometries: () => {
      return runtimeCanvasController.raw.getObjects("rect").map((rect) => {
        const bounds = rect.getBoundingRect(true);
        return {
          annotationId: ensureAnnotationId(rect as Parameters<typeof ensureAnnotationId>[0]),
          left: bounds.left,
          right: bounds.left + bounds.width,
          top: bounds.top,
          bottom: bounds.top + bounds.height,
          width: bounds.width,
          height: bounds.height
        };
      });
    },
    getLabelTagTexts: () => runtimeCanvasController.raw.getObjects("rect").map((rect) => {
      const box = rect as Parameters<typeof ensureAnnotationId>[0] & { _labelText?: { text?: string; visible?: boolean } };
      return { annotationId: ensureAnnotationId(box), text: box._labelText?.visible ? String(box._labelText.text ?? "") : "" };
    }),
    getRectStates: () => runtimeCanvasController.raw.getObjects("rect").map((rect) => {
      const box = rect as Parameters<typeof ensureAnnotationId>[0] & { labelClass?: string; opacity?: number };
      return { annotationId: ensureAnnotationId(box), classId: String(box.labelClass ?? "0"), opacity: box.opacity ?? 1 };
    }),
    getLabelsAsYolo: () => runtimeCanvasController.raw.getLabelsAsYolo(),
    getSelectedRectIds: () => {
      const activeObject = runtimeCanvasController.raw.canvas.getActiveObject() as {
        getObjects?: () => Array<{ annotationId?: unknown }>;
        _objects?: Array<{ annotationId?: unknown }>;
        type?: string;
        annotationId?: unknown;
      } | null;
      if (!activeObject) {
        return [...testSelectionIds];
      }
      if (typeof activeObject.getObjects === "function") {
        return activeObject.getObjects().map((rect) => ensureAnnotationId(rect as Parameters<typeof ensureAnnotationId>[0]));
      }
      if (Array.isArray(activeObject._objects) && activeObject._objects.length > 0) {
        return activeObject._objects.map((rect) => ensureAnnotationId(rect as Parameters<typeof ensureAnnotationId>[0]));
      }
      if (isRectObject(activeObject as Parameters<typeof isRectObject>[0])) {
        return [ensureAnnotationId(activeObject as Parameters<typeof ensureAnnotationId>[0])];
      }
      return [...testSelectionIds];
    },
    getActiveSelectionBounds: () => {
      const activeObject = runtimeCanvasController.raw.canvas.getActiveObject();
      if (!activeObject || !isActiveSelectionObject(activeObject)) {
        return null;
      }
      const bounds = activeObject.getBoundingRect(true);
      return {
        left: bounds.left,
        top: bounds.top,
        width: bounds.width,
        height: bounds.height
      };
    },
    getSegmentationSummary: () => runtimeCanvasController.raw.getSegmentationSummary?.() ?? null,
    getEdgeSamStatus: () => runtimeCanvasController.raw.getEdgeSamStatus?.() ?? null,
    getSegmentationViewSource: () => (runtimeCanvasController.preprocessing ?? runtimeCanvasController.raw).getSegmentationViewSource?.() ?? null,
    getSegmentationPreprocessingConfig: () => ({ ...(runtimeCanvasController.preprocessing ?? runtimeCanvasController.raw).getSegmentationPreprocessingConfig?.() }),
    getCanvasBackgroundElement: () => {
      const baseImage = (runtimeCanvasController.raw.getObjects("image") as Array<{ _isBaseImage?: boolean; getElement?(): CanvasImageSource }>)
        .find((object) => object._isBaseImage);
      return baseImage?.getElement?.() ?? null;
    },
    getSegmentationEdgeSamInputSource: () => runtimeCanvasController.raw.getSegmentationEdgeSamInputSource?.() ?? null,
    getSegmentationSuperpixelInputSource: () => runtimeCanvasController.raw.getSegmentationSuperpixelInputSource?.() ?? null,
    getSegmentationSuperpixels: () => runtimeCanvasController.raw.getSegmentationSuperpixelResult?.() ?? null,
    getCanvasViewportTransform: () => [...runtimeCanvasController.raw.canvas.viewportTransform] as [number, number, number, number, number, number],
    setCanvasViewportTransform: (transform: [number, number, number, number, number, number]) => {
      const canvas = runtimeCanvasController.raw.canvas;
      canvas.setViewportTransform(transform);
      canvas.renderAll();
    },
    getSegmentationMaskBounds: () => {
      const snapshot = runtimeCanvasController.raw.getSegmentationDocumentSnapshot?.();
      if (!snapshot) {
        return null;
      }
      let left = snapshot.width;
      let top = snapshot.height;
      let right = -1;
      let bottom = -1;
      for (let index = 0; index < snapshot.mask.length; index += 1) {
        if (snapshot.mask[index] === 0) {
          continue;
        }
        const x = index % snapshot.width;
        const y = Math.floor(index / snapshot.width);
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
      }
      if (right < left || bottom < top) {
        return null;
      }
      return {
        left,
        top,
        right,
        bottom,
        width: right - left + 1,
        height: bottom - top + 1
      };
    },
    getSegmentationClassAtPoint: (x: number, y: number) => {
      return runtimeCanvasController.raw.getSegmentationClassAtPoint?.({ x, y }) ?? null;
    },
    getSegmentationOverlayPixel: (x: number, y: number) => {
      const imageObjects = runtimeCanvasController.raw.getObjects("image") as Array<{
        _isSegmentationOverlay?: boolean;
        element?: unknown;
        _element?: unknown;
        _originalElement?: unknown;
        getElement?: () => unknown;
      }>;
      const overlayObject = imageObjects.find((object) => object._isSegmentationOverlay);
      const overlayElement = overlayObject?.element ??
        overlayObject?.getElement?.() ??
        overlayObject?._element ??
        overlayObject?._originalElement;
      if (x < 0 || y < 0) {
        return null;
      }
      const pixelX = Math.round(x);
      const pixelY = Math.round(y);
      if (overlayElement instanceof HTMLCanvasElement) {
        if (pixelX >= overlayElement.width || pixelY >= overlayElement.height) {
          return null;
        }
        const pixel = overlayElement.getContext("2d")?.getImageData(pixelX, pixelY, 1, 1).data;
        return pixel ? Array.from(pixel) : null;
      }
      if (
        overlayElement &&
        typeof overlayElement === "object" &&
        "overlayPixels" in overlayElement &&
        "width" in overlayElement &&
        "height" in overlayElement
      ) {
        const fallback = overlayElement as { overlayPixels: Uint8ClampedArray; width: number; height: number };
        if (pixelX >= fallback.width || pixelY >= fallback.height) {
          return null;
        }
        const offset = ((pixelY * fallback.width) + pixelX) * 4;
        return Array.from(fallback.overlayPixels.slice(offset, offset + 4));
      }
      return null;
    },
    getCanvasObjectCounts: () => {
      const counts = new Map<string, number>();
      const incrementType = (type: string | undefined): void => {
        if (!type) {
          return;
        }
        const key = type.toLowerCase();
        counts.set(key, (counts.get(key) ?? 0) + 1);
      };
      runtimeCanvasController.raw.getObjects().forEach((object) => {
        incrementType(object.type);
      });
      const backgroundImage = runtimeCanvasController.raw.canvas.backgroundImage as { type?: string } | undefined;
      incrementType(backgroundImage?.type);
      return Object.fromEntries(counts.entries());
    },
    getCanvasLayerCounts: () => {
      const imageObjects = runtimeCanvasController.raw.getObjects("image") as Array<{
        _isBaseImage?: boolean;
        _isSegmentationOverlay?: boolean;
      }>;
      return {
        baseImages: imageObjects.filter((object) => object._isBaseImage).length,
        segmentationOverlays: imageObjects.filter((object) => object._isSegmentationOverlay).length,
        otherImages: imageObjects.filter((object) => !object._isBaseImage && !object._isSegmentationOverlay).length
      };
    },
    getCanvasBaseImageInfo: () => {
      const imageObjects = runtimeCanvasController.raw.getObjects("image") as Array<{
        _isBaseImage?: boolean;
        width: number;
        height: number;
        element?: unknown;
        _element?: unknown;
        _originalElement?: unknown;
        getElement?: () => unknown;
      }>;
      const baseImage = imageObjects.find((object) => object._isBaseImage);
      if (!baseImage) return null;
      const source = baseImage.element ?? baseImage.getElement?.() ?? baseImage._element ?? baseImage._originalElement;
      const sourceSize = source && typeof source === "object" && "width" in source && "height" in source
        ? source as { width: number; height: number }
        : null;
      return {
        width: baseImage.width,
        height: baseImage.height,
        sourceWidth: sourceSize?.width ?? 0,
        sourceHeight: sourceSize?.height ?? 0
      };
    },
    canUndo: () => runtimeCanvasController.raw.canUndo(),
    canRedo: () => runtimeCanvasController.raw.canRedo(),
    selectRectsByIndex: (indices: number[]) => {
      const rects = runtimeCanvasController.raw.getObjects("rect");
      const normalizedIndices = [...new Set(indices.filter((index) => Number.isInteger(index) && index >= 0))].sort(
        (left, right) => left - right
      );
      if (normalizedIndices.length === rects.length && normalizedIndices.every((index, position) => index === position)) {
        runtimeCanvasController.raw.selectAllLabels();
        testSelectionIds = runtimeCanvasController.raw
          .getObjects("rect")
          .map((rect) => ensureAnnotationId(rect as Parameters<typeof ensureAnnotationId>[0]));
        return;
      }
      const selectedRects = indices
        .map((index) => (Number.isInteger(index) ? rects[index] : undefined))
        .filter((rect): rect is (typeof rects)[number] => rect != null);
      runtimeCanvasController.raw.canvas.discardActiveObject();
      if (selectedRects.length === 0) {
        testSelectionIds = [];
      } else if (selectedRects.length === 1) {
        runtimeCanvasController.raw.canvas.setActiveObject(selectedRects[0]);
        testSelectionIds = [ensureAnnotationId(selectedRects[0] as Parameters<typeof ensureAnnotationId>[0])];
      } else {
        runtimeCanvasController.raw.canvas.setActiveObject(
          new runtimeGlobals.fabric.ActiveSelection(selectedRects, { canvas: runtimeCanvasController.raw.canvas })
        );
        testSelectionIds = selectedRects.map((rect) => ensureAnnotationId(rect as Parameters<typeof ensureAnnotationId>[0]));
      }
      runtimeCanvasController.raw.renderAll();
    }
  } satisfies TestApi);
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", bootstrapBrowserRuntime, { once: true });
}
