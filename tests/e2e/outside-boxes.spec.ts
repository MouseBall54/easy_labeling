import { expect, test } from "@playwright/test";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { desktopExe, openDesktop } from "./fixtures/tauri-app.js";

test.skip(!existsSync(desktopExe), `Desktop executable not built: ${desktopExe}`);

test("Save and Auto save preserve outside boxes; explicit cleanup covers all images in only the active folder with backups", async () => {
  test.setTimeout(120_000);
  const dataset = await mkdtemp(path.join(os.tmpdir(), "easy-labeling-outside-"));
  const root = path.resolve(".");
  const source = path.join(dataset, "label");
  const comparison = path.join(dataset, "comparison");
  const original = "0 0.5 0.5 0.2 0.2\n1 -0.1 0.5 0.1 0.1\n2 0.98 0.5 0.1 0.1\n";
  const allOutside = "3 0.5 1.1 0.1 0.1\n";
  await mkdir(source); await mkdir(comparison);
  for (const [index, name] of ["image.jpg", "second.jpg", "third.jpg"].entries()) {
    await copyFile(path.join(root, `assets/sample/sample_${index + 1}.jpg`), path.join(dataset, name));
    await writeFile(path.join(source, name.replace(".jpg", ".txt")), original);
  }
  await writeFile(path.join(comparison, "image.txt"), original);
  await writeFile(path.join(comparison, "second.txt"), allOutside);
  const app = await openDesktop([dataset, comparison, dataset]);
  try {
    const { page } = app;
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.locator("#selectImageFolderBtn").click();
    const count = () => page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi").getRectCount());
    await expect.poll(count).toBe(3);
    await expect(page.locator("#activeOperationPanel")).toBeHidden();
    await page.locator("#saveLabelsBtn").click();
    await expect(page.locator("#headerDocumentStatus")).toHaveAttribute("data-state", "saved");
    expect(await count()).toBe(3);
    expect((await readFile(path.join(source, "image.txt"), "utf8")).trim().split("\n")).toHaveLength(3);
    const savedSource = await readFile(path.join(source, "image.txt"), "utf8");
    await page.locator("#selectLabelFolderBtn").click();
    await expect(page.locator("#labelSourceTabs")).toHaveAttribute("data-active-index", "1");
    await expect(page.locator("#activeOperationPanel")).toBeHidden();
    await page.locator("#autoSaveToggle").check();
    await page.locator('label[for="editMode"]').click();
    await page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi").selectRectsByIndex([0]));
    await page.keyboard.press("ArrowRight");
    await expect(page.locator("#headerDocumentStatus")).toHaveAttribute("data-state", "dirty");
    // Auto save runs when moving to another image.
    await page.keyboard.press("d");
    await expect(page.locator("#current-image-name")).toHaveText("second.jpg");
    await expect.poll(count).toBe(1);
    await expect(page.locator("#activeOperationPanel")).toBeHidden();
    await page.keyboard.press("a");
    await expect(page.locator("#current-image-name")).toHaveText("image.jpg");
    await expect.poll(count).toBe(3);
    await expect(page.locator("#activeOperationPanel")).toBeHidden();
    const secondBeforeCleanup = await readFile(path.join(comparison, "second.txt"), "utf8");
    expect(secondBeforeCleanup.trim().split("\n")).toHaveLength(1);
    const beforeCleanup = await readFile(path.join(comparison, "image.txt"), "utf8");
    expect(beforeCleanup).not.toBe(original);
    expect(beforeCleanup.trim().split("\n")).toHaveLength(3);
    await page.locator("#autoSaveToggle").uncheck();
    await page.locator("#taskReviewBtn").click();
    await expect(page.locator("#activeOperationPanel")).toBeHidden();
    await page.locator("#reviewFilterSelect").selectOption("all");
    const currentView = await page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi").getCanvasViewportTransform());
    await page.locator("#moreActionsBtn").click();
    await page.locator("#removeCurrentOutsideBoxesBtn").click();
    await expect.poll(count).toBe(1);
    await expect(page.locator("#headerDocumentStatus")).toHaveAttribute("data-state", "dirty");
    expect(await readFile(path.join(comparison, "image.txt"), "utf8")).toBe(beforeCleanup);
    expect(await readFile(path.join(comparison, "second.txt"), "utf8")).toBe(secondBeforeCleanup);
    expect(await page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi").getCanvasViewportTransform())).toEqual(currentView);
    await page.locator('[data-ui="history-undo"]').click();
    await expect.poll(count).toBe(3);
    await page.locator('[data-ui="history-redo"]').click();
    await expect.poll(count).toBe(1);
    await page.locator("#rescanReviewBtn").click();
    await expect(page.locator("#rescanReviewBtn")).toBeEnabled();
    await expect(page.locator("#reviewIssueList")).toContainText("No quality issues found.");
    expect(await readFile(path.join(comparison, "image.txt"), "utf8")).toBe(beforeCleanup);
    // Undo reveals the same on-disk outside boxes again; rescan must use current edits.
    await page.locator('[data-ui="history-undo"]').click();
    await expect.poll(count).toBe(3);
    await page.locator("#rescanReviewBtn").click();
    await expect(page.locator("#rescanReviewBtn")).toBeEnabled();
    await expect(page.locator("#reviewIssueList")).toContainText("Outside image");
    // A clean current document must pick up external TXT changes without writing them.
    await page.locator("#saveLabelsBtn").click();
    await expect(page.locator("#headerDocumentStatus")).toHaveAttribute("data-state", "saved");
    const cleanBeforeExternal = await readFile(path.join(comparison, "image.txt"), "utf8");
    await writeFile(path.join(comparison, "image.txt"), cleanBeforeExternal.split("\n")[0] + "\n");
    await page.locator("#rescanReviewBtn").click();
    await expect(page.locator("#rescanReviewBtn")).toBeEnabled();
    await expect(page.locator("#reviewIssueList")).toContainText("No quality issues found.");
    expect(await count()).toBe(3);
    await writeFile(path.join(comparison, "image.txt"), beforeCleanup);
    await page.locator("#taskAnnotateBtn").click();
    const cleanup = page.locator("#removeOutsideBoxesBtn");
    await expect(cleanup).toHaveText("All images");
    await expect(page.locator("#removeCurrentOutsideBoxesBtn")).toHaveText("Current image");
    await expect(page.locator("#outsideBoxesScope")).toHaveCount(0);
    // Far-reaching and seldom used: behind a menu, so it is not one slip away from Save.
    await expect(cleanup).toBeHidden();
    const openMenu = () => page.locator("#moreActionsBtn").click();
    for (const theme of ["light", "dark"]) {
      if (await page.locator("#darkModeToggle").isChecked() !== (theme === "dark")) await page.locator('label[for="darkModeToggle"]').click();
      for (const width of [1280, 900]) {
        await page.setViewportSize({ width, height: 720 });
        await openMenu();
        const save = (await page.locator("#saveLabelsBtn").boundingBox())!;
        const clean = (await cleanup.boundingBox())!;
        expect(clean.y + clean.height).toBeLessThanOrEqual(save.y);
        expect(clean.x).toBeGreaterThanOrEqual(0);
        expect(clean.x + clean.width).toBeLessThanOrEqual(width);
        await page.screenshot({ path: `output/outside-boxes-${theme}-${width}.png` });
        await page.keyboard.press("Escape");
      }
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    page.once("dialog", async (dialog) => { expect(dialog.message()).toContain("all 3 images"); await dialog.dismiss(); });
    await openMenu();
    await cleanup.click();
    expect(await readFile(path.join(comparison, "image.txt"), "utf8")).toBe(beforeCleanup);
    expect(await readFile(path.join(comparison, "second.txt"), "utf8")).toBe(secondBeforeCleanup);
    // The canvas re-fits a few hundred ms after the window is resized back to 1280 x 720; take the view once it holds still.
    let view: unknown = null;
    await expect.poll(async () => {
      const now = await page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi").getCanvasViewportTransform());
      const settled = JSON.stringify(now) === JSON.stringify(view);
      view = now;
      return settled;
    }, { intervals: [250] }).toBe(true);
    page.once("dialog", (dialog) => dialog.accept());
    await openMenu();
    await cleanup.click();
    await expect.poll(count).toBe(1);
    await expect(page.locator("#activeOperationPanel")).toBeHidden();
    expect((await readFile(path.join(comparison, "image.txt"), "utf8")).trim().split("\n")).toHaveLength(1);
    expect(await readFile(path.join(comparison, "second.txt"), "utf8")).toBe("");
    expect(await readdir(comparison)).not.toContain("third.txt");
    const backupName = (await readdir(path.join(comparison, ".easy-labeling"))).find((name) => name.startsWith("outside-boxes-"))!;
    expect(await readFile(path.join(comparison, ".easy-labeling", backupName, "image.txt"), "utf8")).toBe(beforeCleanup);
    expect(await readFile(path.join(comparison, ".easy-labeling", backupName, "second.txt"), "utf8")).toBe(secondBeforeCleanup);
    expect(await readFile(path.join(source, "image.txt"), "utf8")).toBe(savedSource);
    expect(await readFile(path.join(source, "second.txt"), "utf8")).toBe(original);
    expect(await page.locator("#current-image-name").textContent()).toBe("image.jpg");
    expect(await page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi").getCanvasViewportTransform())).toEqual(view);
    await page.locator('label[for="segmentationWorkflowTab"]').click();
    await expect(page.locator("#outsideBoxesActions")).toBeHidden();
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    expect(path.dirname(dataset)).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(dataset)).toMatch(/^easy-labeling-outside-/);
    await rm(dataset, { recursive: true, force: true });
  }
});
