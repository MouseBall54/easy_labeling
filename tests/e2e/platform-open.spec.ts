import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { desktopExe, launchDesktop } from "./fixtures/tauri-app.js";

// How ML Platform Studio starts the app: `--open <folder>` (branch track/platform).
test.skip(!existsSync(desktopExe), `Tauri executable not built: ${desktopExe}`);

test("--open starts with the folder, its labels and its own class file", async () => {
  test.setTimeout(90_000);
  const sandbox = await mkdtemp(path.join(os.tmpdir(), "easy-labeling-platform-"));
  const dataset = path.join(sandbox, "라벨링 대상", "집단 A");
  await mkdir(path.join(dataset, "label"), { recursive: true });
  await copyFile(path.resolve("assets/sample/sample_1.jpg"), path.join(dataset, "이미지 1.jpg"));
  await writeFile(path.join(dataset, "label/이미지 1.txt"), "1 0.25 0.25 0.1 0.1\n");
  await writeFile(path.join(dataset, "classes.yaml"), "0: 게이트\n1: 핀\n");
  // Listed before classes.yaml, but not next to the images.
  await mkdir(path.join(dataset, "0 old"));
  await writeFile(path.join(dataset, "0 old/old.yaml"), "0: other\n1: wrong\n");
  await writeFile(path.join(dataset, "label/other.yaml"), "0: 게이트\n1: 핀\n2: 소스\n");
  // A class file of the same name in the shared library must not win.
  await mkdir(path.join(sandbox, "profiles/Class Info"), { recursive: true });
  await writeFile(path.join(sandbox, "profiles/Class Info/classes.yaml"), "0: other\n1: wrong\n");

  const app = await launchDesktop(desktopExe, sandbox, [], { args: ["--open", dataset] });
  try {
    const { page } = app;
    const loaded = () => page.evaluate(() => {
      const api = Reflect.get(window, "__easyLabelingTestApi");
      return [api.getCurrentImageName(), api.getRectCount()];
    });
    await expect.poll(loaded, { timeout: 30_000 }).toEqual(["이미지 1.jpg", 1]);
    await expect(page.locator("#class-file-select")).toHaveValue("classes.yaml");
    await expect(page.locator("body")).toContainText("핀", { useInnerText: true });
    await expect(page.locator("body")).not.toContainText("wrong", { useInnerText: true }); // hidden panels redraw when opened

    // Refresh keeps the folder's class file, and Mark reviewed is written where Studio reads it.
    await page.locator("#refreshDatasetBtn").click();
    await expect(page.locator("#refreshDatasetBtn")).toBeEnabled();
    await expect(page.locator("body")).toContainText("핀", { useInnerText: true });
    // Another file the person picks stays picked.
    await page.locator("#class-file-select").selectOption("label/other.yaml");
    await page.locator("#refreshDatasetBtn").click();
    await expect(page.locator("#refreshDatasetBtn")).toBeEnabled();
    await expect.poll(() => page.locator("#loading-overlay").isHidden()).toBe(true);
    await expect(page.locator("#class-file-select")).toHaveValue("label/other.yaml");
    // Mark reviewed with unsaved boxes: Studio takes the label file of a reviewed image, so it must hold them.
    await page.evaluate(() => Reflect.get(window, "__easyLabelingTestApi").seedDetectionBoxesForTest(3));
    await page.locator("#taskReviewBtn").click();
    await page.locator("#markReviewedBtn").click();
    // The file appears empty first (created, then written).
    await expect.poll(async () => JSON.parse(await readFile(path.join(dataset, ".easy-labeling/review-state.json"), "utf8").catch(() => "") || "{}").images?.["이미지 1.jpg"]?.status).toBe("reviewed");
    expect((await readFile(path.join(dataset, "label/이미지 1.txt"), "utf8")).trim().split("\n")).toHaveLength(3);

    // Opening the same folder again (also after Studio restarted) shows this window instead of a second one.
    const second = spawn(desktopExe, ["--open", dataset], { env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: path.join(sandbox, "webview2"), EASY_LABELING_TEST_PROFILE_ROOT: path.join(sandbox, "profiles"), EASY_LABELING_AGENT_PIPE: "\\\\.\\pipe\\easy-labeling-agent-test-second" }, stdio: "ignore" });
    const exited = await Promise.race([
      new Promise((resolve) => second.once("exit", resolve)),
      new Promise((resolve) => setTimeout(() => resolve("still running"), 5_000))
    ]);
    if (exited === "still running") spawn("taskkill", ["/pid", String(second.pid), "/t", "/f"], { stdio: "ignore" });
    expect(exited).toBe(0);
    expect(await loaded()).toEqual(["이미지 1.jpg", 3]);
  } finally {
    await app.close();
    await rm(sandbox, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
  }
});
