import { expect, test } from "@playwright/test";

test("bootstrap-smoke: modular dist/main.js entry boots with parity defaults", async ({ page }) => {
  const runtimeErrors: string[] = [];

  await page.addInitScript(() => {
    localStorage.setItem("darkMode", "enabled");
  });

  page.on("console", (message) => {
    const text = message.text();
    if (/ReferenceError|TypeError/.test(text)) {
      runtimeErrors.push(text);
    }
  });

  await page.goto("/index.html");

  // The standby closes within seconds: the matching engine starts in the background afterwards.
  await expect(page.locator('[data-standby-step="interface"]')).toHaveAttribute("data-state", "ready");
  await expect(page.locator('[data-standby-step="automation"]')).toHaveAttribute("data-state", "ready");
  await expect(page.locator('[data-standby-step="matching"]')).toHaveAttribute("data-state", "ready", { timeout: 25_000 });
  await expect(page.locator("#workspaceStandbyPanel")).toBeHidden({ timeout: 25_000 });
  await expect(page.locator("body")).not.toHaveClass(/\bworkspace-standby-active\b/);
  await expect(page.locator("#selectImageFolderBtn")).toBeVisible();
  await expect(page.locator("#selectLabelFolderBtn")).toBeVisible();
  await expect(page.locator("#canvas")).toBeVisible();
  await expect(page.locator("#current-image-name")).toHaveCount(1);
  await expect(page.locator('script[type="module"][src$="dist/main.js"]')).toHaveCount(1);
  await expect(page.locator("#undoBtn .history-icon")).toHaveClass(/bi-arrow-counterclockwise/);
  await expect(page.locator("#redoBtn .history-icon")).toHaveClass(/bi-arrow-clockwise/);
  await expect(page.locator("#resetZoomBtn")).toHaveAttribute("aria-label", "Fit to screen");
  await expect(page.locator("#label-font-size")).toHaveAttribute("min", "6");
  await expect(page.locator("#label-font-size")).toHaveAttribute("max", "20");

  const canvasToolbarOrder = await page.locator('[data-ui="canvas-toolbar"]').locator('[data-ui="label-only-status"], [data-ui="canvas-view-toggle"], [data-ui="zoom-controls"], [data-ui="coordinates-toolbar"], [data-ui="mouse-coordinates"]').evaluateAll((elements) => {
    return elements.map((element) => element.getAttribute("data-ui"));
  });
  expect(canvasToolbarOrder).toEqual([
    "label-only-status",
    "canvas-view-toggle",
    "zoom-controls",
    "coordinates-toolbar",
    "mouse-coordinates"
  ]);

  await expect(page.locator("#darkModeToggle")).toBeChecked();
  await expect(page.locator("body")).toHaveClass(/\bdark-mode\b/);
  await expect(page.locator("#selectLabelFolderBtn")).toHaveClass(/\bbtn-danger\b/);

  expect(runtimeErrors).toEqual([]);
});

test("bootstrap-smoke: 200 percent equivalent viewport keeps empty actions visible", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 360 });
  await page.goto("/index.html");
  await expect(page.locator("#workspaceStandbyPanel")).toBeHidden({ timeout: 25_000 });
  await expect(page.locator("#left-panel")).not.toHaveClass(/\bmobile-open\b/);
  await expect(page.locator("#right-panel")).not.toHaveClass(/\bmobile-open\b/);
  await expect(page.locator("#emptyOpenDatasetBtn")).toBeVisible();
  await expect(page.locator("#emptyLoadSampleBtn")).toBeVisible();

  const layout = await page.evaluate(() => {
    const actions = document.querySelector<HTMLElement>(".empty-state-actions")?.getBoundingClientRect();
    return {
      viewportWidth: window.innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      actionsBottom: actions?.bottom ?? Number.POSITIVE_INFINITY,
      viewportHeight: window.innerHeight
    };
  });

  expect(layout.documentWidth).toBeLessThanOrEqual(layout.viewportWidth);
  expect(layout.actionsBottom).toBeLessThanOrEqual(layout.viewportHeight);

  // The startup standby closes too quickly to measure; the sample's standby is the same panel, held open here.
  let releaseManifest: () => void = () => undefined;
  const manifestHeld = new Promise<void>((resolve) => { releaseManifest = resolve; });
  await page.route("**/manifest.json", async (route) => { await manifestHeld; await route.continue(); });
  await page.locator("#emptyLoadSampleBtn").click();
  await expect(page.locator("#workspaceStandbyPanel")).toBeVisible();
  const standbyBounds = await page.locator("#workspaceStandbyPanel").boundingBox();
  expect(standbyBounds?.x).toBeGreaterThanOrEqual(0);
  expect((standbyBounds?.x ?? 0) + (standbyBounds?.width ?? Number.POSITIVE_INFINITY)).toBeLessThanOrEqual(640);
  expect(standbyBounds?.y).toBeGreaterThanOrEqual(0);
  expect((standbyBounds?.y ?? 0) + (standbyBounds?.height ?? Number.POSITIVE_INFINITY)).toBeLessThanOrEqual(360);
  releaseManifest();
  await expect(page.locator("#workspaceStandbyPanel")).toBeHidden({ timeout: 60_000 });
});

test("bootstrap-smoke: matching startup failure stays actionable", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    Object.defineProperty(window, "Worker", {
      configurable: true,
      value: new Proxy(NativeWorker, {
        construct(target, args) {
          const options = args[1] as WorkerOptions | undefined;
          if (options?.name === "easy-labeling-template-matching") {
            throw new Error("Worker unavailable for readiness test");
          }
          return Reflect.construct(target, args);
        }
      })
    });
  });

  await page.goto("/index.html");

  // The engine starts in the background: the workspace opens anyway, and the failure shows in the status bar.
  await expect(page.locator('[data-standby-step="matching"]')).toHaveAttribute("data-state", "ready");
  await expect(page.locator("#workspaceStandbyPanel")).toBeHidden({ timeout: 30_000 });
  await expect(page.locator("#matchingEngineStatus")).toHaveAttribute("data-state", "error", { timeout: 30_000 });
  await expect(page.locator("#matchingEngineStatus")).toContainText("Retry on use");
  await expect(page.locator("#matchingEngineStatus")).toHaveAttribute("title", /Worker unavailable/);
});
