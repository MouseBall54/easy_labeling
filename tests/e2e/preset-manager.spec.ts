import { readFileSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";

// The Preset Library (desktop): a profile folder held in memory stands in for Documents/Easy Labeling, through
// the same window functions the desktop app defines (getEasyLabelingProfileDirectory, listEasyLabelingLibraryFiles).
const sample = JSON.parse(readFileSync("assets/sample/.easy-labeling/automation-library.json", "utf8")) as { layouts: Array<Record<string, unknown>> };
const layout = { ...sample.layouts[0], id: "profile-grid", name: "Profile grid" };

async function installMemoryProfile(page: Page, withClassFiles = false): Promise<void> {
  await page.addInitScript(({ layoutJson, withClassFiles }: { layoutJson: string; withClassFiles: boolean }) => {
    interface MemoryDir { kind: "directory"; name: string; files: Map<string, string>; dirs: Map<string, MemoryDir> }
    const notFound = (name: string) => Object.assign(new Error(`${name} not found`), { name: "NotFoundError" });
    const fileHandle = (dir: MemoryDir, name: string) => ({
      kind: "file" as const,
      name,
      async getFile() { return { name, text: async () => dir.files.get(name) ?? "" }; },
      async createWritable() {
        let text = "";
        return { async write(data: string) { text += data; }, async close() { dir.files.set(name, text); } };
      }
    });
    const makeDir = (name: string): MemoryDir & Record<string, unknown> => {
      const dir = { kind: "directory" as const, name, files: new Map<string, string>(), dirs: new Map<string, MemoryDir>() };
      return Object.assign(dir, {
        async *values() {
          for (const file of dir.files.keys()) yield fileHandle(dir, file);
          for (const child of dir.dirs.values()) yield child;
        },
        async getDirectoryHandle(child: string, options?: { create?: boolean }) {
          if (!dir.dirs.has(child)) {
            if (!options?.create) throw notFound(child);
            dir.dirs.set(child, makeDir(child));
          }
          return dir.dirs.get(child);
        },
        async getFileHandle(file: string, options?: { create?: boolean }) {
          if (!dir.files.has(file)) {
            if (!options?.create) throw notFound(file);
            dir.files.set(file, "");
          }
          return fileHandle(dir, file);
        },
        async removeEntry(file: string) {
          const child = dir.dirs.get(file);
          if (child) {
            if (child.files.size || child.dirs.size) throw new Error(`${file} is not empty`);
            dir.dirs.delete(file);
            return;
          }
          if (!dir.files.delete(file)) throw notFound(file);
        }
      });
    };
    const roots = new Map<string, MemoryDir>();
    const root = (kind: string) => {
      if (!roots.has(kind)) roots.set(kind, makeDir(kind));
      return roots.get(kind)!;
    };
    const grid = makeDir("Grid");
    grid.files.set("grid copy.json", layoutJson);
    root("layout").dirs.set("Grid", grid);
    if (withClassFiles) {
      root("class-info").files.set("default.yaml", "0: car\n");
      const sem = makeDir("SEM");
      sem.files.set("fins.yaml", "0: fin\n1: gap\n");
      root("class-info").dirs.set("SEM", sem);
    }
    const walk = (dir: MemoryDir, prefix: string): Array<{ name: string; filePath: string; contents: string }> => [
      ...[...dir.files].filter(([name]) => name.endsWith(".json")).map(([name, contents]) => ({ name: prefix + name, filePath: prefix + name, contents })),
      ...[...dir.dirs.values()].filter((child) => !child.name.startsWith("."))
        .flatMap((child) => walk(child, `${prefix}${child.name}/`))
    ];
    Object.assign(window, {
      getEasyLabelingProfileDirectory: async (kind: string) => root(kind),
      listEasyLabelingLibraryFiles: async (kind: string) => walk(root(kind), ""),
      profilePaths: (kind: string) => walk(root(kind), "").map((file) => file.name),
      classPaths: () => walk(root("class-info"), "").map((file) => file.name).concat(...[...root("class-info").dirs.values()].flatMap((dir) => [...dir.files.keys()].filter((name) => name.endsWith(".yaml")).map((name) => `${dir.name}/${name}`))),
      trashPaths: (kind: string) => walk(root(kind).dirs.get(".trash") ?? makeDir(".trash"), "").map((file) => file.name.replace(/^[^/]+\//, ""))
    });
  }, { layoutJson: JSON.stringify(layout), withClassFiles });
}

const labels = (scope: Locator) => scope.locator(".preset-manager-row .preset-manager-label");

async function openSample(page: Page): Promise<void> {
  await page.goto("/index.html", { waitUntil: "domcontentloaded" });
  await page.locator("#emptyLoadSampleBtn").click();
  await expect(page.locator("#loading-overlay")).toBeHidden({ timeout: 45_000 });
}

/** Types a name into the row being edited in place and commits it with Enter. */
async function typeName(manager: Locator, name: string): Promise<void> {
  const input = manager.locator(".preset-manager-edit");
  await expect(input).toBeFocused();
  await input.fill(name);
  await input.press("Enter");
}

test("preset library moves presets between folders, creates folders and picks where new presets are saved", async ({ page }) => {
  test.setTimeout(90_000);
  await installMemoryProfile(page);
  await openSample(page);
  await page.locator("#taskAutomateBtn").click();
  const profilePaths = () => page.evaluate(() => (window as unknown as { profilePaths(kind: string): string[] }).profilePaths("layout"));
  const option = page.locator('#boxLayoutSelect option[value="profile-grid"]');
  await expect(option).toHaveAttribute("data-folder", "Grid");

  // The picker opens the library on its kind.
  await page.locator("#boxLayoutSelect + .preset-picker-button").click();
  await page.locator(".preset-picker-manage").click();
  const manager = page.locator(".preset-manager");
  await expect(manager).toBeVisible();
  await expect(manager.locator(".preset-library-kind-title")).toHaveText("Layouts");
  await expect(manager.locator(".preset-library-kind.active")).toContainText("Layouts");
  const rows = manager.locator(".preset-manager-row");
  const status = manager.locator(".preset-manager-status");
  await expect(labels(manager)).toHaveText([" Top folder", " Grid", " grid copy"]);

  // Opened from the picker, the current layout is selected first.
  await expect(manager.locator(".preset-manager-row.selected")).toHaveAttribute("data-file", "Grid/grid copy.json");
  await rows.filter({ hasText: "Top folder" }).click();
  await manager.locator("[data-action='new-folder']").click();
  await typeName(manager, "SEM / Metal");
  await expect(labels(manager)).toHaveText([" Top folder", " Grid", " grid copy", " SEM", " Metal"]);

  // Move by the Move-to bar.
  await rows.filter({ hasText: "grid copy" }).click();
  await expect(manager.locator(".preset-library-detail")).toContainText("Grid/grid copy.json");
  await manager.locator("[data-role='move-target']").selectOption("SEM/Metal");
  await manager.locator("[data-action='move']").click();
  await expect(status).toHaveText("Moved grid copy.json to SEM/Metal.");
  expect(await profilePaths()).toEqual(["SEM/Metal/grid copy.json"]);
  // The panel reread its layouts: the option now carries the new folder.
  await expect(option).toHaveAttribute("data-folder", "SEM/Metal");

  // Move by dragging onto a folder.
  await rows.filter({ hasText: "grid copy" }).dragTo(rows.filter({ hasText: "Top folder" }));
  await expect.poll(profilePaths).toEqual(["grid copy.json"]);
  await expect(option).not.toHaveAttribute("data-folder", /.+/);

  // Where new presets go.
  await manager.locator("#presetManagerSaveFolder").selectOption("SEM");
  expect(await page.evaluate(() => localStorage.getItem("easyLabeling.presetSaveFolder.layout"))).toBe("SEM");
  await rows.filter({ hasText: "Metal" }).click();
  await page.screenshot({ path: "test-results/preset-manager-light.png" });

  // Rename a folder in place: its content goes along and the save folder follows it.
  const rename = manager.locator("[data-action='rename']");
  const remove = manager.locator("[data-action='delete']");
  await rows.filter({ hasText: "Top folder" }).click();
  await expect(rename).toBeDisabled();
  await rows.filter({ hasText: "SEM" }).click();
  await expect(rename).toBeEnabled();
  await rename.click();
  await typeName(manager, "Grid");
  await expect(status).toHaveText('"Grid" already exists there.');
  await rows.filter({ hasText: "SEM" }).click();
  await page.keyboard.press("F2");
  await typeName(manager, "Scanning");
  await expect(labels(manager)).toHaveText([" Top folder", " Grid", " Scanning", " Metal", " grid copy"]);
  await expect(manager.locator("#presetManagerSaveFolder")).toHaveValue("Scanning");

  // Delete a folder holding a preset: it goes to the trash, the panel drops it, the save folder falls back to the top.
  await rows.filter({ hasText: "grid copy" }).dragTo(rows.filter({ hasText: "Metal" }));
  await expect.poll(profilePaths).toEqual(["Scanning/Metal/grid copy.json"]);
  await rows.filter({ hasText: "Scanning" }).click();
  page.once("dialog", (dialog) => { expect(dialog.type()).toBe("confirm"); void dialog.accept(); });
  await remove.click();
  await expect(status).toHaveText("Deleted Scanning; 1 preset moved to the trash.");
  await expect(labels(manager)).toHaveText([" Top folder", " Grid"]);
  expect(await profilePaths()).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { trashPaths(kind: string): string[] }).trashPaths("layout"))).toEqual(["Scanning/Metal/grid copy.json"]);
  await expect(option).toHaveCount(0);
  await expect(manager.locator("#presetManagerSaveFolder")).toHaveValue("");

  // Restore it from the trash: it comes back where it was, and so does the panel's option.
  await manager.locator("[data-action='toggle-trash']").click();
  await expect(manager.locator(".preset-library-kind-title")).toHaveText("Layouts · Trash");
  await rows.filter({ hasText: "Scanning/Metal/grid copy.json" }).click();
  await manager.locator("[data-action='restore']").click();
  await expect(status).toHaveText("Restored Scanning/Metal/grid copy.json.");
  expect(await profilePaths()).toEqual(["Scanning/Metal/grid copy.json"]);
  await expect(option).toHaveAttribute("data-folder", "Scanning/Metal");
  await manager.locator("[data-action='toggle-trash']").click();
  await page.keyboard.press("Escape");
  await expect(manager).toBeHidden();

  await page.locator('label[for="darkModeToggle"]').click();
  await page.locator("#boxLayoutSelect + .preset-picker-button").click();
  await page.locator(".preset-picker-manage").click();
  await expect(manager).toBeVisible();
  await rows.filter({ hasText: "grid copy" }).click();
  await page.screenshot({ path: "test-results/preset-manager-dark.png" });
  await manager.locator(".modal-footer [data-action='close']").click();
  await expect(manager).toBeHidden();
});

test("preset library renames, duplicates, deletes several presets at once and purges the trash", async ({ page }) => {
  test.setTimeout(90_000);
  await installMemoryProfile(page);
  await openSample(page);
  const profilePaths = () => page.evaluate(() => (window as unknown as { profilePaths(kind: string): string[] }).profilePaths("layout"));

  // The rail button opens the library; the last kind shown comes back.
  const railButton = page.locator("#presetLibraryBtn");
  await expect(railButton).toBeVisible();
  await railButton.click();
  const manager = page.locator(".preset-manager");
  const rows = manager.locator(".preset-manager-row");
  const status = manager.locator(".preset-manager-status");
  await manager.locator(".preset-library-kind[data-kind='layout']").click();
  await expect(manager.locator(".preset-library-kind-title")).toHaveText("Layouts");
  await expect(manager.locator(".preset-library-kind[data-kind='layout'] .preset-library-count")).toHaveText("1");

  // Folders collapse, showing how many files they hold; the state is kept for the next time.
  const grid = rows.filter({ hasText: "Grid" });
  await grid.locator("[data-action='toggle-folder']").click();
  await expect(labels(manager)).toHaveText([" Top folder", " Grid"]);
  await expect(grid.locator(".preset-library-folder-count")).toHaveText("1");
  await page.screenshot({ path: "test-results/preset-manager-collapsed.png" });
  await page.keyboard.press("Escape");
  await railButton.click();
  await expect(labels(manager)).toHaveText([" Top folder", " Grid"]);
  // Searching shows matches inside collapsed folders.
  await manager.locator(".preset-library-search").fill("grid copy");
  await expect(labels(manager)).toHaveText([" Top folder", " Grid", " grid copy"]);
  await manager.locator(".preset-library-search").fill("");
  await grid.click();
  await page.keyboard.press("ArrowRight");
  await expect(labels(manager)).toHaveText([" Top folder", " Grid", " grid copy"]);
  await manager.locator("[data-action='collapse-all']").click();
  await expect(labels(manager)).toHaveText([" Top folder", " Grid"]);
  await manager.locator("[data-action='expand-all']").click();
  await expect(labels(manager)).toHaveText([" Top folder", " Grid", " grid copy"]);

  // Rename a preset file in place (double-click), duplicate it twice.
  await rows.filter({ hasText: "grid copy" }).dblclick();
  await typeName(manager, "fins");
  await expect(status).toHaveText("Renamed grid copy.json to fins.json.");
  await manager.locator("[data-action='duplicate']").click();
  await expect(status).toHaveText("Copied to fins copy.json.");
  await rows.filter({ hasText: /^ fins$/ }).click();
  await manager.locator("[data-action='duplicate']").click();
  expect((await profilePaths()).sort()).toEqual(["Grid/fins copy 2.json", "Grid/fins copy.json", "Grid/fins.json"]);

  // Search filters by name.
  await manager.locator(".preset-library-search").fill("copy 2");
  await expect(labels(manager)).toHaveText([" Top folder", " Grid", " fins copy 2"]);
  await manager.locator(".preset-library-search").fill("");

  // Ctrl+click two, Delete: both go to the trash in one step.
  await rows.filter({ hasText: /^ fins copy$/ }).click();
  await rows.filter({ hasText: "fins copy 2" }).click({ modifiers: ["Control"] });
  await expect(manager.locator(".preset-library-detail")).toContainText("2 files selected");
  page.once("dialog", (dialog) => { expect(dialog.message()).toContain("Move 2 files to the trash?"); void dialog.accept(); });
  await page.keyboard.press("Delete");
  await expect(status).toHaveText("Moved 2 presets to the trash.");
  expect(await profilePaths()).toEqual(["Grid/fins.json"]);
  await expect(manager.locator("[data-action='toggle-trash']")).toContainText("Trash (2)");

  // Delete one for good, then empty the trash.
  await manager.locator("[data-action='toggle-trash']").click();
  await expect(rows).toHaveCount(2);
  await rows.first().click();
  page.once("dialog", (dialog) => { expect(dialog.message()).toContain("for good"); void dialog.accept(); });
  await manager.locator("[data-action='purge']").click();
  await expect(status).toHaveText("Deleted 1 preset for good.");
  page.once("dialog", (dialog) => void dialog.accept());
  await manager.locator("[data-action='empty-trash']").click();
  await expect(manager.locator(".preset-library-empty")).toHaveText("The trash is empty.");
  expect(await page.evaluate(() => (window as unknown as { trashPaths(kind: string): string[] }).trashPaths("layout"))).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(manager).toBeHidden();
});

test("class files: subfolders in the picker, managed in the library with the choice following, new files in the save folder", async ({ page }) => {
  test.setTimeout(90_000);
  await installMemoryProfile(page, true);
  await openSample(page);
  const select = page.locator("#class-file-select");
  const button = page.locator("#class-file-select + .preset-picker-button");
  await expect(select.locator('option[value="SEM/fins.yaml"]')).toHaveAttribute("data-folder", "SEM");

  // Pick a class file inside a folder.
  await button.click();
  const menu = page.locator(".preset-picker-menu");
  const rows = menu.locator(".preset-picker-row");
  await expect(rows.first()).toHaveText("＋ Create new class file...");
  await rows.filter({ hasText: "SEM" }).click();
  await rows.filter({ hasText: "fins" }).click();
  await expect(select).toHaveValue("SEM/fins.yaml");
  await expect(button.locator(".preset-picker-folder")).toHaveText("SEM");

  // Move the chosen file to the top: the choice follows it.
  await button.click();
  await page.locator(".preset-picker-manage").click();
  const manager = page.locator(".preset-manager");
  await expect(manager.locator(".preset-library-kind-title")).toHaveText("Class files");
  const managerRows = manager.locator(".preset-manager-row");
  // Opened from the picker, the library shows the chosen class file first.
  await expect(manager.locator(".preset-manager-row.selected")).toHaveAttribute("data-file", "SEM/fins.yaml");
  await expect(manager.locator(".preset-library-detail")).toContainText("SEM/fins.yaml");
  await expect(labels(manager)).toHaveText([" Top folder", " SEM", " fins", " default"]);
  await expect(managerRows.filter({ hasText: "fins" }).locator(".preset-library-badge")).toHaveText("2 classes");
  await managerRows.filter({ hasText: "fins" }).click();
  await expect(manager.locator(".preset-library-items li")).toHaveText(["0: fin", "1: gap"]);
  await managerRows.filter({ hasText: "fins" }).dragTo(managerRows.filter({ hasText: "Top folder" }));
  await expect(manager.locator(".preset-manager-status")).toHaveText("Moved fins.yaml to the top folder.");
  await expect(select).toHaveValue("fins.yaml");

  // Renaming the chosen file keeps it chosen under its new name.
  await managerRows.filter({ hasText: "fins" }).click();
  await page.keyboard.press("F2");
  await typeName(manager, "fin rows");
  await expect(select).toHaveValue("fin rows.yaml");

  // New class files go to the chosen save folder.
  await manager.locator("#presetManagerSaveFolder").selectOption("SEM");
  await page.keyboard.press("Escape");
  await expect(manager).toBeHidden();
  await button.click();
  await rows.filter({ hasText: "Create new class file" }).click();
  await expect(page.locator("#createClassFileModal")).toBeVisible();
  await page.locator("#newClassFileNameInput").fill("wafer");
  await page.locator("#confirmCreateClassFileBtn").click();
  await expect(select).toHaveValue("SEM/wafer.yaml");
  expect((await page.evaluate(() => (window as unknown as { classPaths(): string[] }).classPaths())).sort()).toContain("SEM/wafer.yaml");
});
