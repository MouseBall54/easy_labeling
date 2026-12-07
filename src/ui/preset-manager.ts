// Desktop: the Preset Library, one window for every kind of profile preset (template matching presets, layouts,
// Refine / Reclass / Recenter, preprocessing and Superpixel presets, class files) under Documents/Easy Labeling.
// Pick a kind on the left; the middle shows its folder as a tree (folders collapse, showing how many files they
// hold; remembered per kind), searchable, with several presets selectable (Ctrl / Shift click). Opened from a
// picker, it shows that picker's current preset first: its folder opened, the file selected. Presets and folders are created, renamed (F2, edited in place), duplicated, moved (drag onto
// a folder or Move to) and deleted (Delete) into the kind's trash, from which they are restored or purged.
// After a change it fires "easy-labeling:presets-changed" ({ kind, moves, removed }) so each panel rereads its presets.
import { summarizePresetFile, type PresetFileSummary } from "../domain/presets/preset-summary.js";
import {
  getPresetSaveFolder,
  openProfilePresetFolder,
  presetFolderOf,
  setPresetSaveFolder,
  type PresetTrashEntry,
  type ProfilePresetFile,
  type ProfilePresetFolder,
  type ProfilePresetKind,
  type ProfilePresetWindow
} from "../features/presets/profile-presets.js";

export const PRESETS_CHANGED_EVENT = "easy-labeling:presets-changed";

export interface PresetMove { from: string; to: string }
export interface PresetsChangedDetail {
  kind: ProfilePresetKind;
  /** Files or folders that now live at another path, so a panel holding one by path can follow it. */
  moves?: PresetMove[];
  /** Files that went to the trash. */
  removed?: string[];
}

export const PRESET_KIND_LABELS: Record<ProfilePresetKind, string> = {
  preset: "Template matching presets",
  layout: "Layouts",
  refine: "Refine presets",
  reclass: "Reclass presets",
  recenter: "Recenter presets",
  preprocessing: "Preprocessing presets",
  segmentation: "Superpixel presets",
  "class-info": "Class files"
};

const KIND_ICONS: Record<ProfilePresetKind, string> = {
  preset: "bi-crosshair2",
  layout: "bi-grid-1x2",
  refine: "bi-bounding-box",
  reclass: "bi-tags",
  recenter: "bi-bullseye",
  preprocessing: "bi-sliders2",
  segmentation: "bi-grid-3x3",
  "class-info": "bi-list-ol"
};

const KINDS = Object.keys(PRESET_KIND_LABELS) as ProfilePresetKind[];
const LAST_KIND_KEY = "easyLabeling.presetLibrary.kind";
const COLLAPSED_KEY = "easyLabeling.presetLibrary.collapsed.";
const DRAG_TYPE = "text/x-easy-labeling-preset";
const TOP = "";

let openWindow: { close(): void } | null = null;

/** A picker's current choice: the option's value, text and folder (see preset-picker.ts). */
export interface PresetFocus { value: string; label: string; folder: string }

/**
 * The file holding a picker's current preset: the file itself for class files (their value is the path), otherwise
 * the file in that folder naming the preset (by value or by its label, which may carry " (profile)").
 */
export function findFocusedFile(files: readonly ProfilePresetFile[], focus: PresetFocus, itemsOf: (file: ProfilePresetFile) => readonly string[]): string | null {
  const exact = files.find((file) => file.fileName === focus.value);
  if (exact) return exact.fileName;
  const label = focus.label.replace(/\s+\(profile\)$/, "").trim();
  const inFolder = files.filter((file) => presetFolderOf(file.fileName) === focus.folder);
  const named = inFolder.find((file) => itemsOf(file).some((item) => item === focus.value || item === label))
    ?? inFolder.find((file) => displayName(file.fileName) === label);
  return named?.fileName ?? null;
}

/** Opens the library on `kind` (the last kind shown when omitted). Does nothing in the web build. */
export async function openPresetManager(documentRef: Document, windowRef: Window & ProfilePresetWindow, kind?: ProfilePresetKind, focus?: PresetFocus): Promise<void> {
  if (typeof windowRef.getEasyLabelingProfileDirectory !== "function") return;
  openWindow?.close();
  const remembered = readStorage(windowRef, LAST_KIND_KEY) as ProfilePresetKind | null;
  let currentKind: ProfilePresetKind = kind ?? (remembered && KINDS.includes(remembered) ? remembered : "preset");
  const opener = documentRef.activeElement as HTMLElement | null;

  const backdrop = documentRef.createElement("div");
  backdrop.className = "modal-backdrop show";
  const modal = documentRef.createElement("div");
  modal.className = "modal show d-block preset-manager";
  modal.tabIndex = -1;
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-labelledby", "presetManagerTitle");
  modal.innerHTML = `
    <div class="modal-dialog modal-xl modal-dialog-scrollable">
      <div class="modal-content">
        <div class="modal-header">
          <h5 class="modal-title" id="presetManagerTitle"><i class="bi bi-collection" aria-hidden="true"></i> Preset Library</h5>
          <button type="button" class="btn-close" data-action="close" aria-label="Close"></button>
        </div>
        <div class="modal-body preset-library">
          <nav class="preset-library-kinds" aria-label="Preset kinds"></nav>
          <section class="preset-library-main">
            <div class="preset-library-heading">
              <h6 class="preset-library-kind-title mb-0"></h6>
              <button type="button" class="btn btn-sm btn-outline-secondary" data-action="toggle-trash" title="Deleted presets of this kind: restore or delete them for good"><i class="bi bi-trash3" aria-hidden="true"></i> <span>Trash</span></button>
            </div>
            <div class="preset-library-toolbar" data-view="presets">
              <input type="search" class="form-control form-control-sm preset-library-search" placeholder="Search names and contents" aria-label="Search presets">
              <div class="btn-group btn-group-sm" role="group" aria-label="Folders">
                <button type="button" class="btn btn-outline-secondary" data-action="expand-all" title="Expand all folders" aria-label="Expand all folders"><i class="bi bi-arrows-expand" aria-hidden="true"></i></button>
                <button type="button" class="btn btn-outline-secondary" data-action="collapse-all" title="Collapse all folders" aria-label="Collapse all folders"><i class="bi bi-arrows-collapse" aria-hidden="true"></i></button>
              </div>
              <button type="button" class="btn btn-sm btn-outline-secondary" data-action="new-folder" title="New folder inside the selected one"><i class="bi bi-folder-plus" aria-hidden="true"></i> New folder</button>
              <button type="button" class="btn btn-sm btn-outline-secondary" data-action="rename" title="Rename the selected preset or folder (F2)"><i class="bi bi-pencil" aria-hidden="true"></i> Rename</button>
              <button type="button" class="btn btn-sm btn-outline-secondary" data-action="duplicate" title="Copy the selected presets next to themselves"><i class="bi bi-copy" aria-hidden="true"></i> Duplicate</button>
              <button type="button" class="btn btn-sm btn-outline-danger" data-action="delete" title="Move the selected presets or folder to the trash (Delete)"><i class="bi bi-trash" aria-hidden="true"></i> Delete</button>
            </div>
            <div class="preset-library-toolbar" data-view="trash" hidden>
              <span class="small text-muted flex-grow-1">Deleted presets stay here until you delete them for good.</span>
              <button type="button" class="btn btn-sm btn-outline-primary" data-action="restore" title="Put the selected presets back where they were"><i class="bi bi-arrow-counterclockwise" aria-hidden="true"></i> Restore</button>
              <button type="button" class="btn btn-sm btn-outline-danger" data-action="purge" title="Delete the selected presets for good"><i class="bi bi-x-octagon" aria-hidden="true"></i> Delete forever</button>
              <button type="button" class="btn btn-sm btn-outline-danger" data-action="empty-trash" title="Delete every preset in this trash for good">Empty trash</button>
            </div>
            <div class="preset-manager-tree" role="tree" aria-multiselectable="true" aria-label="Presets" tabindex="0"></div>
            <div class="preset-library-bar" data-view="presets">
              <div class="input-group input-group-sm">
                <span class="input-group-text">Move selected to</span>
                <select class="form-select" data-role="move-target" aria-label="Folder to move the selected presets to"></select>
                <button type="button" class="btn btn-outline-primary" data-action="move">Move</button>
              </div>
              <div class="input-group input-group-sm">
                <label class="input-group-text" for="presetManagerSaveFolder">Save new presets in</label>
                <select id="presetManagerSaveFolder" class="form-select"></select>
              </div>
            </div>
            <div class="preset-manager-status small" role="status"></div>
          </section>
          <aside class="preset-library-detail" aria-label="Selected item"></aside>
        </div>
        <div class="modal-footer">
          <span class="small text-muted me-auto preset-manager-location"></span>
          <span class="small text-muted d-none d-lg-inline">Ctrl/Shift+click selects several · ←/→ collapse/expand · F2 rename · Delete to trash</span>
          <button type="button" class="btn btn-secondary btn-sm" data-action="close">Close</button>
        </div>
      </div>
    </div>`;
  documentRef.body.append(backdrop, modal);
  const query = <T extends HTMLElement>(selector: string) => modal.querySelector(selector) as T;
  const kindNav = query<HTMLElement>(".preset-library-kinds");
  const kindTitle = query<HTMLElement>(".preset-library-kind-title");
  const trashButton = query<HTMLButtonElement>("[data-action='toggle-trash']");
  const search = query<HTMLInputElement>(".preset-library-search");
  const tree = query<HTMLDivElement>(".preset-manager-tree");
  const detail = query<HTMLElement>(".preset-library-detail");
  const saveSelect = query<HTMLSelectElement>("#presetManagerSaveFolder");
  const moveSelect = query<HTMLSelectElement>("[data-role='move-target']");
  const status = query<HTMLDivElement>(".preset-manager-status");
  const location = query<HTMLElement>(".preset-manager-location");
  const button = (action: string) => query<HTMLButtonElement>(`[data-action='${action}']`);

  let folder: ProfilePresetFolder | null = null;
  let files: ProfilePresetFile[] = [];
  let folders: string[] = [];
  let trash: PresetTrashEntry[] = [];
  const summaries = new Map<string, PresetFileSummary>();
  const counts = new Map<ProfilePresetKind, number>();
  let view: "presets" | "trash" = "presets";
  /** Selected file names (presets view) or trash paths (trash view). */
  let selected = new Set<string>();
  let anchor: string | null = null;
  /** The folder whose row is selected when no file is. */
  let selectedFolder = TOP;
  let visibleItems: string[] = [];
  let editing = false;
  let busy = false;
  /** Collapsed folders of the current kind (all open by default). */
  let collapsed = new Set<string>();
  const loadCollapsed = (): void => {
    try { collapsed = new Set(JSON.parse(readStorage(windowRef, COLLAPSED_KEY + currentKind) ?? "[]") as string[]); } catch { collapsed = new Set(); }
  };
  const saveCollapsed = (): void => writeStorage(windowRef, COLLAPSED_KEY + currentKind, JSON.stringify([...collapsed]));
  const setCollapsed = (path: string, on: boolean): void => {
    if (!path || collapsed.has(path) === on) return;
    on ? collapsed.add(path) : collapsed.delete(path);
    saveCollapsed();
    render();
  };
  /** Opens every folder above `path` (and `path` itself) so its row shows. */
  const reveal = (path: string): void => {
    let changed = false;
    for (let folderPath = path; folderPath; folderPath = presetFolderOf(folderPath)) changed = collapsed.delete(folderPath) || changed;
    if (changed) saveCollapsed();
  };
  loadCollapsed();

  const close = (): void => {
    documentRef.removeEventListener("keydown", onKey, true);
    modal.remove();
    backdrop.remove();
    openWindow = null;
    opener?.focus?.();
  };
  openWindow = { close };
  const report = (message: string, error = false): void => {
    status.textContent = message;
    status.classList.toggle("text-danger", error);
  };
  const failed = (error: unknown): void => report(error instanceof Error ? error.message : String(error), true);
  const summaryOf = (file: ProfilePresetFile): PresetFileSummary => {
    let summary = summaries.get(file.fileName);
    if (!summary) summaries.set(file.fileName, summary = summarizePresetFile(currentKind, file.contents));
    return summary;
  };

  const load = async (): Promise<void> => {
    folder = await openProfilePresetFolder(windowRef, currentKind);
    if (!folder) return;
    [files, folders, trash] = await Promise.all([folder.list(), folder.folders(), folder.trashEntries()]);
    summaries.clear();
    counts.set(currentKind, files.length);
    const fileNames = new Set(files.map((file) => file.fileName));
    const trashPaths = new Set(trash.map((entry) => entry.trashPath));
    selected = new Set([...selected].filter((item) => (view === "presets" ? fileNames : trashPaths).has(item)));
    if (selectedFolder && !folders.includes(selectedFolder)) selectedFolder = TOP;
  };

  const render = (): void => {
    editing = false;
    kindNav.replaceChildren(...KINDS.map((kind) => {
      const item = documentRef.createElement("button");
      item.type = "button";
      item.className = `preset-library-kind${kind === currentKind ? " active" : ""}`;
      item.dataset.kind = kind;
      item.setAttribute("aria-current", kind === currentKind ? "true" : "false");
      item.innerHTML = `<i class="bi ${KIND_ICONS[kind]}" aria-hidden="true"></i><span></span><span class="preset-library-count"></span>`;
      item.querySelector("span")!.textContent = PRESET_KIND_LABELS[kind];
      item.querySelector(".preset-library-count")!.textContent = counts.has(kind) ? String(counts.get(kind)) : "";
      return item;
    }));
    kindTitle.textContent = view === "trash" ? `${PRESET_KIND_LABELS[currentKind]} · Trash` : PRESET_KIND_LABELS[currentKind];
    trashButton.classList.toggle("active", view === "trash");
    trashButton.querySelector("span")!.textContent = view === "trash" ? "Back to presets" : `Trash${trash.length ? ` (${trash.length})` : ""}`;
    modal.querySelectorAll<HTMLElement>("[data-view]").forEach((element) => { element.hidden = element.dataset.view !== view; });
    location.textContent = `Documents / Easy Labeling / ${folder?.name ?? ""}${view === "trash" ? " / .trash" : ""}`;
    tree.setAttribute("aria-label", view === "trash" ? "Deleted presets" : "Presets");
    tree.replaceChildren(...(view === "trash" ? trashRows() : presetRows()));
    fillFolderOptions(moveSelect, folders, folders.includes(moveSelect.value) ? moveSelect.value : TOP);
    const saveFolder = getPresetSaveFolder(windowRef, currentKind);
    fillFolderOptions(saveSelect, folders, folders.includes(saveFolder) ? saveFolder : TOP);
    const filesChosen = view === "presets" ? selected.size : 0;
    const folderChosen = view === "presets" && !filesChosen && selectedFolder !== TOP;
    button("rename").disabled = !(filesChosen === 1 || folderChosen);
    button("duplicate").disabled = !filesChosen;
    button("delete").disabled = !(filesChosen || folderChosen);
    button("move").disabled = !filesChosen;
    button("restore").disabled = view !== "trash" || !selected.size;
    button("purge").disabled = view !== "trash" || !selected.size;
    button("empty-trash").disabled = !trash.length;
    renderDetail();
  };

  /** `twisty`: "open" / "closed" for a folder that can collapse, "none" for an empty slot keeping files aligned. */
  const row = (label: string, depth: number, icon: string, twisty?: "open" | "closed" | "none"): HTMLDivElement => {
    const item = documentRef.createElement("div");
    item.className = "preset-manager-row";
    item.setAttribute("role", "treeitem");
    item.style.paddingLeft = `${0.5 + (depth * 1.2) - (twisty ? 1.1 : 0)}rem`;
    const toggle = twisty === "open" || twisty === "closed"
      ? `<button type="button" class="preset-library-twisty" data-action="toggle-folder" tabindex="-1" aria-label="${twisty === "open" ? "Collapse" : "Expand"} folder"><i class="bi bi-chevron-${twisty === "open" ? "down" : "right"}" aria-hidden="true"></i></button>`
      : twisty ? `<span class="preset-library-twisty" aria-hidden="true"></span>` : "";
    if (twisty === "open" || twisty === "closed") item.setAttribute("aria-expanded", twisty === "open" ? "true" : "false");
    item.innerHTML = `${toggle}<i class="bi ${icon}" aria-hidden="true"></i>`;
    const text = documentRef.createElement("span");
    text.className = "preset-manager-label";
    text.textContent = ` ${label}`;
    item.append(text);
    return item;
  };

  const presetRows = (): HTMLElement[] => {
    const needle = search.value.trim().toLowerCase();
    const matches = (file: ProfilePresetFile): boolean => !needle || file.fileName.toLowerCase().includes(needle)
      || summaryOf(file).items.some((item) => item.toLowerCase().includes(needle));
    const shown = files.filter(matches);
    const shownFolders = needle
      ? folders.filter((path) => shown.some((file) => file.fileName.startsWith(`${path}/`)))
      : folders;
    const rows: HTMLElement[] = [];
    visibleItems = [];
    const top = row("Top folder", 0, "bi-folder2-open");
    top.dataset.folder = TOP;
    markSelected(top, !selected.size && selectedFolder === TOP);
    rows.push(top);
    const walk = (path: string, depth: number): void => {
      for (const child of shownFolders.filter((candidate) => presetFolderOf(candidate) === path)) {
        // Searching shows every match, collapsed or not.
        const closed = !needle && collapsed.has(child);
        const item = row(child.slice(child.lastIndexOf("/") + 1), depth, closed ? "bi-folder" : "bi-folder2-open", closed ? "closed" : "open");
        item.dataset.folder = child;
        item.title = child;
        markSelected(item, !selected.size && selectedFolder === child);
        if (closed) {
          const inside = files.filter((file) => file.fileName.startsWith(`${child}/`)).length;
          const count = documentRef.createElement("span");
          count.className = "preset-library-badge preset-library-folder-count";
          count.textContent = String(inside);
          count.title = `${inside} file${inside === 1 ? "" : "s"} inside`;
          item.append(count);
        }
        rows.push(item);
        if (!closed) walk(child, depth + 1);
      }
      for (const file of shown.filter((candidate) => presetFolderOf(candidate.fileName) === path)) {
        const summary = summaryOf(file);
        const item = row(displayName(file.fileName), depth, summary.error ? "bi-file-earmark-x" : "bi-file-earmark-text", "none");
        item.dataset.file = file.fileName;
        item.draggable = true;
        item.title = file.fileName;
        if (summary.items.length > 1 || currentKind === "class-info") {
          const count = documentRef.createElement("span");
          count.className = "preset-library-badge";
          count.textContent = currentKind === "class-info" ? `${summary.items.length} classes` : `${summary.items.length} presets`;
          item.append(count);
        }
        markSelected(item, selected.has(file.fileName));
        visibleItems.push(file.fileName);
        rows.push(item);
      }
    };
    walk(TOP, 1);
    if (needle && !shown.length) rows.push(emptyNote(`Nothing matches "${search.value.trim()}".`));
    else if (!files.length && !folders.length) rows.push(emptyNote("No presets of this kind yet. Save one from its panel."));
    return rows;
  };

  const trashRows = (): HTMLElement[] => {
    visibleItems = trash.map((entry) => entry.trashPath);
    if (!trash.length) return [emptyNote("The trash is empty.")];
    return trash.map((entry) => {
      const item = row(entry.fileName, 0, "bi-file-earmark");
      item.dataset.trash = entry.trashPath;
      item.title = `${entry.fileName}, deleted ${formatTime(entry.deletedAt)}`;
      const when = documentRef.createElement("span");
      when.className = "preset-library-badge";
      when.textContent = formatTime(entry.deletedAt);
      item.append(when);
      markSelected(item, selected.has(entry.trashPath));
      return item;
    });
  };

  const emptyNote = (text: string): HTMLElement => {
    const note = documentRef.createElement("div");
    note.className = "preset-library-empty small text-muted";
    note.textContent = text;
    return note;
  };

  const renderDetail = (): void => {
    const heading = (text: string, sub?: string): HTMLElement[] => {
      const title = documentRef.createElement("h6");
      title.className = "preset-library-detail-title";
      title.textContent = text;
      const parts: HTMLElement[] = [title];
      if (sub) {
        const path = documentRef.createElement("div");
        path.className = "small text-muted preset-library-detail-path";
        path.textContent = sub;
        parts.push(path);
      }
      return parts;
    };
    const list = (label: string, items: readonly string[]): HTMLElement[] => {
      const caption = documentRef.createElement("div");
      caption.className = "small fw-semibold mt-3 mb-1";
      caption.textContent = label;
      if (!items.length) return [caption];
      const box = documentRef.createElement("ul");
      box.className = "preset-library-items";
      for (const item of items.slice(0, 500)) {
        const li = documentRef.createElement("li");
        li.textContent = item;
        box.append(li);
      }
      if (items.length > 500) box.append(Object.assign(documentRef.createElement("li"), { textContent: `… ${items.length - 500} more` }));
      return [caption, box];
    };
    if (view === "trash") {
      const entries = trash.filter((entry) => selected.has(entry.trashPath));
      if (entries.length === 1) {
        detail.replaceChildren(...heading(displayName(entries[0]!.fileName), entries[0]!.fileName),
          ...list("Deleted", [formatTime(entries[0]!.deletedAt)]));
      } else {
        detail.replaceChildren(...heading(entries.length ? `${entries.length} deleted presets selected` : "Trash",
          entries.length ? undefined : `${trash.length} deleted preset file${trash.length === 1 ? "" : "s"}. Select some to restore or delete them for good.`));
      }
      return;
    }
    const chosen = files.filter((file) => selected.has(file.fileName));
    if (chosen.length === 1) {
      const file = chosen[0]!;
      const summary = summaryOf(file);
      const parts = heading(displayName(file.fileName), file.fileName);
      if (summary.error) parts.push(Object.assign(documentRef.createElement("div"), { className: "small text-danger mt-2", textContent: summary.error }));
      else parts.push(...list(currentKind === "class-info" ? `${summary.items.length} classes` : `${summary.items.length} preset${summary.items.length === 1 ? "" : "s"} in this file`, summary.items));
      detail.replaceChildren(...parts);
      return;
    }
    if (chosen.length > 1) {
      const total = chosen.reduce((sum, file) => sum + summaryOf(file).items.length, 0);
      detail.replaceChildren(...heading(`${chosen.length} files selected`, currentKind === "class-info" ? undefined : `${total} presets in them`),
        ...list("Files", chosen.map((file) => file.fileName)));
      return;
    }
    const inside = files.filter((file) => !selectedFolder || file.fileName.startsWith(`${selectedFolder}/`));
    detail.replaceChildren(...heading(selectedFolder ? selectedFolder.slice(selectedFolder.lastIndexOf("/") + 1) : "Top folder",
      selectedFolder || `Documents / Easy Labeling / ${folder?.name ?? ""}`),
    ...list(`${inside.length} file${inside.length === 1 ? "" : "s"}${selectedFolder ? " in this folder" : ""}`, inside.map((file) => file.fileName)));
  };

  /** Rereads the kind's folder, redraws, and tells the panels what changed. */
  const changed = async (message: string, change: Omit<PresetsChangedDetail, "kind"> = {}): Promise<void> => {
    await load();
    render();
    report(message);
    windowRef.dispatchEvent(new CustomEvent<PresetsChangedDetail>(PRESETS_CHANGED_EVENT, { detail: { kind: currentKind, ...change } }));
  };
  /** Runs one change at a time, reporting its error in the status line. */
  const act = (work: () => Promise<void>): void => {
    if (busy) return;
    busy = true;
    void work().catch(failed).finally(() => { busy = false; });
  };

  /** Keeps the save folder pointing at the same place after `from` is renamed to `to` (null: removed). */
  const followSaveFolder = (from: string, to: string | null): void => {
    const current = getPresetSaveFolder(windowRef, currentKind);
    if (current !== from && !current.startsWith(`${from}/`)) return;
    setPresetSaveFolder(windowRef, currentKind, to === null ? TOP : to + current.slice(from.length));
  };

  const switchKind = (kind: ProfilePresetKind): void => act(async () => {
    currentKind = kind;
    writeStorage(windowRef, LAST_KIND_KEY, kind);
    loadCollapsed();
    view = "presets";
    selected = new Set();
    anchor = null;
    selectedFolder = TOP;
    search.value = "";
    report("");
    await load();
    render();
  });

  const moveFiles = (fileNames: readonly string[], target: string): void => act(async () => {
    if (!folder) return;
    const moves: PresetMove[] = [];
    const errors: string[] = [];
    for (const fileName of fileNames) {
      try {
        const to = await folder.move(fileName, target);
        if (to !== fileName) moves.push({ from: fileName, to });
      } catch (error: unknown) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    selected = new Set(moves.map((move) => move.to));
    reveal(target);
    if (!moves.length) {
      if (errors.length) report(errors.join(" "), true);
      return;
    }
    const where = target || "the top folder";
    await changed(moves.length === 1 ? `Moved ${baseName(moves[0]!.from)} to ${where}.` : `Moved ${moves.length} presets to ${where}.`, { moves });
    if (errors.length) report(`${status.textContent} ${errors.join(" ")}`, true);
  });

  /** Replaces a row's label with a text box; Enter or leaving it commits, Esc cancels. */
  const editInPlace = (item: HTMLElement, initial: string, commit: (value: string) => Promise<void>): void => {
    const label = item.querySelector(".preset-manager-label");
    if (!label) return;
    editing = true;
    const input = documentRef.createElement("input");
    input.type = "text";
    input.className = "form-control form-control-sm preset-manager-edit";
    input.value = initial;
    input.setAttribute("aria-label", "Name");
    label.replaceWith(input);
    input.focus();
    input.select();
    let finished = false;
    const finish = (save: boolean): void => {
      if (finished) return;
      finished = true;
      const value = input.value.trim();
      // A refused name (taken, empty) redraws the row as it was; the status line says why.
      if (save && value && value !== initial) act(() => commit(value).catch((error: unknown) => { render(); throw error; }));
      else render();
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") { event.preventDefault(); finish(true); }
      if (event.key === "Escape") { event.preventDefault(); finish(false); tree.focus(); }
      event.stopPropagation();
    });
    input.addEventListener("blur", () => finish(true));
    input.addEventListener("click", (event) => event.stopPropagation());
  };

  const rename = (): void => {
    if (!folder || view !== "presets") return;
    const current = folder;
    if (selected.size === 1) {
      const fileName = [...selected][0]!;
      const item = tree.querySelector<HTMLElement>(`[data-file="${cssEscape(fileName)}"]`);
      if (item) editInPlace(item, displayName(fileName), async (name) => {
        const to = await current.rename(fileName, name);
        if (to === fileName) return render();
        selected = new Set([to]);
        reveal(presetFolderOf(to));
        await changed(`Renamed ${baseName(fileName)} to ${baseName(to)}.`, { moves: [{ from: fileName, to }] });
      });
    } else if (!selected.size && selectedFolder) {
      const from = selectedFolder;
      const item = tree.querySelector<HTMLElement>(`[data-folder="${cssEscape(from)}"]`);
      if (item) editInPlace(item, baseName(from), async (name) => {
        const to = await current.renameFolder(from, name);
        if (to === from) return render();
        followSaveFolder(from, to);
        collapsed = new Set([...collapsed].map((path) => (path === from || path.startsWith(`${from}/`) ? to + path.slice(from.length) : path)));
        saveCollapsed();
        selectedFolder = to;
        await changed(`Renamed ${from} to ${to}.`, { moves: [{ from, to }] });
      });
    }
  };

  const newFolder = (): void => {
    if (!folder || view !== "presets") return;
    const current = folder;
    const parent = selected.size ? presetFolderOf([...selected][0]!) : selectedFolder;
    const parentRow = tree.querySelector<HTMLElement>(`[data-folder="${cssEscape(parent)}"]`);
    const depth = parent ? parent.split("/").length + 1 : 1;
    const item = row("", depth, "bi-folder-plus");
    item.classList.add("preset-library-new");
    parentRow ? parentRow.after(item) : tree.prepend(item);
    editInPlace(item, "", async (name) => {
      const created = await current.createFolder(parent ? `${parent}/${name}` : name);
      selected = new Set();
      selectedFolder = created;
      reveal(created);
      await changed(`Created ${created}.`);
    });
  };

  const duplicate = (): void => act(async () => {
    if (!folder || !selected.size) return;
    const copies: string[] = [];
    for (const fileName of selected) copies.push(await folder.duplicate(fileName));
    selected = new Set(copies);
    await changed(copies.length === 1 ? `Copied to ${baseName(copies[0]!)}.` : `Made ${copies.length} copies.`);
  });

  const remove = (): void => {
    if (!folder || view !== "presets") return;
    const current = folder;
    if (selected.size) {
      const chosen = files.filter((file) => selected.has(file.fileName));
      const presets = chosen.reduce((sum, file) => sum + summaryOf(file).items.length, 0);
      const what = chosen.length === 1 ? `"${chosen[0]!.fileName}"` : `${chosen.length} files`;
      const inside = currentKind === "class-info" ? "" : presets > chosen.length ? ` (${presets} presets)` : "";
      if (!(windowRef.confirm?.(`Move ${what}${inside} to the trash? You can restore it from Trash.`) ?? false)) return;
      act(async () => {
        const fileNames = chosen.map((file) => file.fileName);
        const count = await current.trash(fileNames);
        selected = new Set();
        await changed(count === 1 ? `Moved ${baseName(fileNames[0]!)} to the trash.` : `Moved ${count} presets to the trash.`, { removed: fileNames });
      });
      return;
    }
    if (!selectedFolder) return;
    const from = selectedFolder;
    const removed = files.filter((file) => file.fileName.startsWith(`${from}/`)).map((file) => file.fileName);
    if (!(windowRef.confirm?.(`Delete folder "${from}"? Its ${removed.length} preset${removed.length === 1 ? "" : "s"} go to the trash.`) ?? false)) return;
    act(async () => {
      const count = await current.removeFolder(from);
      followSaveFolder(from, null);
      selectedFolder = presetFolderOf(from);
      await changed(count ? `Deleted ${from}; ${count} preset${count === 1 ? "" : "s"} moved to the trash.` : `Deleted ${from}.`, { removed });
    });
  };

  const restore = (): void => act(async () => {
    if (!folder || !selected.size) return;
    const restored: string[] = [];
    for (const trashPath of selected) restored.push(await folder.restore(trashPath));
    selected = new Set();
    await changed(restored.length === 1 ? `Restored ${restored[0]}.` : `Restored ${restored.length} presets.`);
  });

  const purge = (all: boolean): void => {
    if (!folder) return;
    const current = folder;
    const count = all ? trash.length : selected.size;
    if (!count) return;
    if (!(windowRef.confirm?.(`Delete ${count === 1 ? "this preset" : `${count} presets`} for good? This cannot be undone.`) ?? false)) return;
    act(async () => {
      const gone = await current.purge(all ? undefined : [...selected]);
      selected = new Set();
      await load();
      render();
      report(`Deleted ${gone} preset${gone === 1 ? "" : "s"} for good.`);
    });
  };

  const selectRow = (item: HTMLElement, event: MouseEvent | null): void => {
    const key = item.dataset.file ?? item.dataset.trash;
    if (key === undefined) {
      selected = new Set();
      anchor = null;
      selectedFolder = item.dataset.folder ?? TOP;
    } else if (event?.shiftKey && anchor && visibleItems.includes(anchor)) {
      const [from, to] = [visibleItems.indexOf(anchor), visibleItems.indexOf(key)].sort((left, right) => left - right);
      selected = new Set(visibleItems.slice(from, to + 1));
    } else if (event?.ctrlKey || event?.metaKey) {
      selected.has(key) ? selected.delete(key) : selected.add(key);
      anchor = key;
    } else {
      selected = new Set([key]);
      anchor = key;
    }
    if (item.dataset.file) selectedFolder = presetFolderOf(item.dataset.file);
    render();
  };

  modal.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const kind = target.closest<HTMLElement>("[data-kind]")?.dataset.kind as ProfilePresetKind | undefined;
    if (kind) return kind === currentKind ? undefined : switchKind(kind);
    const action = target.closest<HTMLElement>("[data-action]")?.dataset.action;
    if (action === "close" || target === modal) return close();
    if (action === "toggle-trash") {
      view = view === "trash" ? "presets" : "trash";
      selected = new Set();
      anchor = null;
      report("");
      return render();
    }
    if (action === "toggle-folder") {
      const path = target.closest<HTMLElement>("[data-folder]")?.dataset.folder;
      return path ? setCollapsed(path, !collapsed.has(path)) : undefined;
    }
    if (action === "expand-all" || action === "collapse-all") {
      collapsed = action === "collapse-all" ? new Set(folders) : new Set();
      saveCollapsed();
      return render();
    }
    if (action === "new-folder") return newFolder();
    if (action === "rename") return rename();
    if (action === "duplicate") return duplicate();
    if (action === "delete") return remove();
    if (action === "move") return selected.size ? moveFiles([...selected], moveSelect.value) : report("Select a preset first.", true);
    if (action === "restore") return restore();
    if (action === "purge") return purge(false);
    if (action === "empty-trash") return purge(true);
    const item = target.closest<HTMLElement>(".preset-manager-row");
    if (!item || item.classList.contains("preset-library-new")) return;
    // The first click redraws the rows, so a double-click arrives as a click with detail 2, not as dblclick.
    if (event.detail === 2 && !event.shiftKey && !event.ctrlKey && !event.metaKey) return rename();
    selectRow(item, event);
  });

  // On the document: a button that turns disabled after an action drops the focus out of the dialog.
  const onKey = (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement;
    if (editing || target.classList.contains("preset-manager-edit")) return;
    const typing = target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement;
    if (event.key === "Escape") {
      event.stopPropagation();
      if (target === search && search.value) {
        search.value = "";
        render();
        return;
      }
      close();
      return;
    }
    if (typing) return;
    if (event.key === "Delete") {
      event.preventDefault();
      if (view === "trash") purge(false);
      else remove();
    } else if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && view === "presets" && !selected.size && selectedFolder) {
      event.preventDefault();
      setCollapsed(selectedFolder, event.key === "ArrowLeft");
    } else if (event.key === "F2") {
      event.preventDefault();
      rename();
    } else if ((event.ctrlKey || event.metaKey) && event.code === "KeyA" && modal.contains(target)) {
      event.preventDefault();
      selected = new Set(visibleItems);
      render();
    }
  };
  documentRef.addEventListener("keydown", onKey, true);
  search.addEventListener("input", () => render());
  saveSelect.addEventListener("change", () => {
    setPresetSaveFolder(windowRef, currentKind, saveSelect.value);
    report(`New presets go to ${saveSelect.value || "the top folder"}.`);
  });

  tree.addEventListener("dragstart", (event) => {
    const file = (event.target as HTMLElement).closest<HTMLElement>("[data-file]")?.dataset.file;
    if (!file) return;
    // Dragging one of the selected presets drags them all.
    const dragged = selected.has(file) ? [...selected] : [file];
    event.dataTransfer?.setData(DRAG_TYPE, JSON.stringify(dragged));
  });
  tree.addEventListener("dragover", (event) => {
    const item = (event.target as HTMLElement).closest<HTMLElement>("[data-folder]");
    if (!item || !event.dataTransfer?.types.includes(DRAG_TYPE)) return;
    event.preventDefault();
    tree.querySelectorAll(".drop-target").forEach((other) => other.classList.remove("drop-target"));
    item.classList.add("drop-target");
  });
  tree.addEventListener("dragleave", (event) => (event.target as HTMLElement).closest(".drop-target")?.classList.remove("drop-target"));
  tree.addEventListener("drop", (event) => {
    const item = (event.target as HTMLElement).closest<HTMLElement>("[data-folder]");
    const data = event.dataTransfer?.getData(DRAG_TYPE);
    tree.querySelectorAll(".drop-target").forEach((other) => other.classList.remove("drop-target"));
    if (!item || !data) return;
    event.preventDefault();
    moveFiles(JSON.parse(data) as string[], item.dataset.folder ?? TOP);
  });

  try {
    await load();
    // Opened from a picker: its current preset first.
    const focused = focus && view === "presets" ? findFocusedFile(files, focus, (file) => summaryOf(file).items) : null;
    if (focused) {
      selected = new Set([focused]);
      anchor = focused;
      selectedFolder = presetFolderOf(focused);
      reveal(selectedFolder);
    }
  } catch (error: unknown) {
    failed(error);
  }
  render();
  modal.focus();
  tree.querySelector(".preset-manager-row.selected")?.scrollIntoView({ block: "nearest" });
  // Counts for the other kinds, filled in as they are read.
  void Promise.all(KINDS.filter((kind) => kind !== currentKind).map(async (kind) => {
    const other = await openProfilePresetFolder(windowRef, kind).catch(() => null);
    const list = await other?.list().catch(() => null);
    if (list) counts.set(kind, list.length);
  })).then(() => { if (modal.isConnected && !editing) render(); });
}

function markSelected(item: HTMLElement, on: boolean): void {
  item.classList.toggle("selected", on);
  item.setAttribute("aria-selected", on ? "true" : "false");
}

function fillFolderOptions(select: HTMLSelectElement, folders: readonly string[], selected: string): void {
  select.replaceChildren(new Option("Top folder", TOP), ...folders.map((path) => new Option(path.replace(/\//g, " / "), path)));
  select.value = selected;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function cssEscape(value: string): string {
  return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(value) : value.replace(/["\\]/g, "\\$&");
}

function readStorage(windowRef: Window, key: string): string | null {
  try { return windowRef.localStorage?.getItem(key) ?? null; } catch { return null; }
}

function writeStorage(windowRef: Window, key: string, value: string): void {
  try { windowRef.localStorage?.setItem(key, value); } catch { /* storage unavailable: the library opens on the default kind */ }
}

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const displayName = (path: string): string => baseName(path).replace(/\.(json|ya?ml)$/i, "");
