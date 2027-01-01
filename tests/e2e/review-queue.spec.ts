import { expect, test } from "@playwright/test";

test("review workspace filters quality findings, selects an affected box, navigates the queue, and restores review status", async ({ page }) => {
  test.setTimeout(90_000);
  await page.addInitScript(() => {
    Object.defineProperty(window, "showDirectoryPicker", {
      configurable: true,
      value: async () => {
        throw new DOMException("Not used by bundled sample test", "AbortError");
      }
    });
  });
  await page.goto("/index.html");
  await page.locator("#emptyLoadSampleBtn").click();
  await expect.poll(async () => page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi")?.getRectCount?.() ?? -1), { timeout: 30_000 }).toBe(207);

  await expect(page.locator("#detectionReviewWorkspace")).toBeHidden();
  await page.locator("#taskReviewBtn").click();
  await expect(page.locator("#activeOperationPanel")).toBeHidden();
  await expect(page.locator(".app-workspace")).toHaveAttribute("data-active-task", "review");
  await expect(page.locator("#detectionReviewWorkspace")).toBeVisible();
  await expect(page.locator("#right-panel [data-ui=\"review-controls\"]")).toBeVisible();
  await expect(page.locator("#left-panel [data-ui=\"review-controls\"]")).toHaveCount(0);
  await expect(page.locator("#inspectorTitle")).toHaveText("Annotation Inspector");
  await expect(page.locator("#reviewFilterSelect")).toHaveValue("has-issues");
  await page.locator('#detectionReviewWorkspace [data-ui="review-controls"] summary').click();
  await page.locator("#reviewMinimumBoxSizeInput").fill("10000");
  await page.locator("#saveReviewRulesBtn").click();
  await expect.poll(async () => page.evaluate(() => {
    const api = Reflect.get(window, "__easyLabelingTestApi") as { getReviewSummary?: () => { minimumBoxSizePx: number; findingCount: number } } | undefined;
    return api?.getReviewSummary?.() ?? null;
  })).toEqual(expect.objectContaining({ minimumBoxSizePx: 10000 }));
  await expect(page.locator('[data-ui="review-issue-count"]')).toHaveCount(17);

  await page.locator("#taskReviewBtn").click();
  await expect(page.locator("#activeOperationPanel")).toBeHidden();
  await expect(page.locator("#reviewFilterSelect")).toHaveValue("has-issues");
  await expect(page.locator("#image-list [data-file-name]")).toHaveCount(17);
  // sample_1 has no issue under the default rules, so opening Review moved on to an image that had one.
  await expect(page.locator("#reviewQueueSummary")).toHaveText(/^\d+ \/ 17$/);
  await page.locator('#image-list [data-file-name="sample_1.jpg"]').click();
  await expect.poll(async () => page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi")?.getCurrentImageName?.() ?? "")).toBe("sample_1.jpg");
  await expect(page.locator("#activeOperationPanel")).toBeHidden();
  await page.locator("#nextReviewIssueBtn").click();
  await expect.poll(async () => page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi")?.getCurrentImageName?.() ?? "")).toBe("sample_2.jpg");
  await expect(page.locator("#activeOperationPanel")).toBeHidden();
  await page.locator("#previousReviewIssueBtn").click();
  await expect.poll(async () => page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi")?.getCurrentImageName?.() ?? "")).toBe("sample_1.jpg");
  await expect(page.locator("#activeOperationPanel")).toBeHidden();
  await expect(page.locator("#reviewIssueList [data-review-issue-index]").first()).toContainText("smaller than 10000px");
  await expect(page.locator("#reviewIssueList [data-review-issue-index]").first()).toContainText("Box #1");
  await expect(page.locator("#reviewIssueList [data-review-issue-index]").first().locator(".label-color-swatch")).toHaveCount(1);
  await page.locator("#reviewIssueList [data-review-issue-index]").first().click();
  await expect.poll(async () => page.evaluate(() => {
    const api = Reflect.get(window, "__easyLabelingTestApi") as { getSelectedRectIds?: () => string[] } | undefined;
    return api?.getSelectedRectIds?.().length ?? 0;
  })).toBe(1);
  const selectedBox = await page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi").getSelectedRectIds());
  await expect(page.locator("#reviewIssueList [data-review-issue-index]").first()).toHaveClass(/active/);
  await page.locator("#reviewMinimumBoxSizeInput").fill("2");
  await page.locator("#saveReviewRulesBtn").click();
  await expect.poll(async () => page.evaluate(() => {
    const api = Reflect.get(window, "__easyLabelingTestApi") as { getReviewSummary?: () => { minimumBoxSizePx: number } } | undefined;
    return api?.getReviewSummary?.().minimumBoxSizePx ?? -1;
  })).toBe(2);
  await expect(page.locator("#activeOperationPanel")).toBeHidden();
  expect(await page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi").getSelectedRectIds())).toEqual(selectedBox);
  await page.locator("#selectionGeometryWidth").fill("1");
  await page.locator("#selectionGeometryWidth").press("Tab");
  await page.locator("#selectionGeometryHeight").fill("1");
  await page.locator("#selectionGeometryHeight").press("Tab");
  // Nudge the box past the left edge (arrow keys do not stop at the image), so cleanup has something to remove.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (let step = 0; step < 15; step += 1) await page.keyboard.press("Shift+ArrowLeft");
  await page.locator("#saveLabelsBtn").click();
  await expect(page.locator("#headerDocumentStatus")).toContainText("Saved");
  await expect(page.locator("#reviewIssueList")).toContainText("Outside image");
  page.once("dialog", (dialog) => dialog.accept());
  await page.locator("#moreActionsBtn").click();
  await page.locator("#removeOutsideBoxesBtn").click();
  await expect(page.locator("#activeOperationPanel")).toBeHidden();
  await expect(page.locator("#reviewIssueList")).toContainText("No quality issues found.");

  await page.locator("#markReviewedBtn").click();
  await expect(page.locator("#reviewStatusBadge")).toHaveText("Reviewed");
  await page.locator("#reviewFilterSelect").selectOption("reviewed");
  await expect(page.locator("#image-list [data-file-name]")).toHaveCount(1);

  await page.locator("#refreshDatasetBtn").click();
  await expect(page.locator("#reviewStatusBadge")).toHaveText("Reviewed");
  await expect(page.locator("#reviewMinimumBoxSizeInput")).toHaveValue("2");
});

test("review findings follow label writes without opening the Review task", async ({ page }) => {
  test.setTimeout(90_000);
  const findingTypes = (name: string) => page.evaluate((imageName) => {
    const finding = Reflect.get(window, "__easyLabelingTestApi").getReviewFindings()[imageName] as { issues: Array<{ type: string }> } | undefined;
    return finding?.issues.map((issue) => issue.type) ?? null;
  }, name);
  await page.goto("/index.html");
  await page.locator("#emptyLoadSampleBtn").click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi").getRectCount()), { timeout: 30_000 }).toBe(207);
  // Opening the folder checks every image in the background.
  await expect.poll(() => page.evaluate(() => Object.keys(Reflect.get(window, "__easyLabelingTestApi").getReviewFindings()).length), { timeout: 30_000 }).toBe(17);
  expect(await findingTypes("sample_2.jpg")).not.toContain("empty-label");

  await page.locator("#taskReviewBtn").click();
  await page.locator("#reviewFilterSelect").selectOption("all");
  await page.locator('#image-list [data-file-name="sample_2.jpg"]').click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi").getCurrentImageName())).toBe("sample_2.jpg");
  await page.locator("#markReviewedBtn").click();
  await expect(page.locator('#image-list [data-file-name="sample_2.jpg"]')).toHaveAttribute("data-review-status", "reviewed");
  await page.locator('#image-list [data-file-name="sample_3.jpg"]').click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi").getCurrentImageName())).toBe("sample_3.jpg");

  // An automation-style write: only that image is rechecked, and it needs review again.
  await page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi").writeDetectionLabelsForTest("sample_2.jpg", ""));
  await expect.poll(() => findingTypes("sample_2.jpg")).toEqual(["empty-label"]);
  await expect(page.locator('#image-list [data-file-name="sample_2.jpg"]')).toHaveAttribute("data-review-status", "needs-review");
  await expect(page.locator("#activeOperationPanel")).toBeHidden();
});

test("Review gives the left panel to the list and leaves the other tasks' filter as it was", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 860 });
  await page.goto("/index.html");
  await page.locator("#emptyLoadSampleBtn").click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi").getRectCount()), { timeout: 30_000 }).toBe(207);
  await expect(page.locator("#image-list [data-file-name]")).toHaveCount(17);

  await page.locator("#taskReviewBtn").click();
  await expect(page.locator("#activeOperationPanel")).toBeHidden();
  await expect(page.locator("#right-panel #markReviewedBtn")).toBeInViewport();
  await expect(page.locator("#rescanReviewBtn")).toBeInViewport();
  await page.locator("#reviewFilterSelect").selectOption("all");
  const rows = await page.locator("#image-list").evaluate((list) => list.clientHeight / list.firstElementChild!.getBoundingClientRect().height);
  expect(rows).toBeGreaterThanOrEqual(8);
  await expect(page.locator("#reviewFilterSelect option[value=all]")).toHaveText("Review: All (17)");

  await page.locator("#reviewFilterSelect").selectOption("reviewed");
  await expect(page.locator("#image-list [data-file-name]")).toHaveCount(0);
  await page.locator("#taskAnnotateBtn").click();
  await expect(page.locator("#reviewFilterSelect")).toHaveValue("all");
  await expect(page.locator("#image-list [data-file-name]")).toHaveCount(17);
});
