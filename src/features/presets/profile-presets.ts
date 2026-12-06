// Desktop app: every kind of preset is a JSON file in its folder under Documents/Easy Labeling
// (getEasyLabelingProfileDirectory in src/platform/tauri-desktop.ts). Saving writes there directly, without a
// dialog. The web build has no such folder (null below), so its presets stay in the dataset's .easy-labeling files.
// Subfolders group presets (any depth); a preset's fileName is its path inside the kind's folder ("SEM/fine.json").
// Folders whose name starts with "." are the app's own and are not listed.
import { isFileHandleLike, isNotFoundError, readFileText, writeTextFileByName } from "../../platform/file-system-access.js";
import type { DirectoryHandleLike, FileHandleLike } from "../../types/files.js";

/** Every profile folder kind; "class-info" holds class files (.yaml), the others JSON presets. */
export type ProfilePresetKind = EasyLabelingProfileDirectoryKind;

/** Whether a file name is one of this kind's files. */
export function isProfilePresetFileName(kind: ProfilePresetKind, name: string): boolean {
  return kind === "class-info" ? /\.ya?ml$/i.test(name) : name.toLowerCase().endsWith(".json");
}

export interface ProfilePresetFile {
  /** Path inside the kind's folder, "/"-separated ("SEM/Metal pattern/fine.json"). */
  fileName: string;
  contents: string;
}

export interface ProfilePresetFolder {
  readonly name: string;
  /** The .json files of the folder and its subfolders, in natural path order. */
  list(): Promise<ProfilePresetFile[]>;
  exists(fileName: string): Promise<boolean>;
  /**
   * Writes the preset called `name`. `fileName` is the file it was loaded from: that file is overwritten.
   * Otherwise it goes to `<name>.json` in the kind's save folder (getPresetSaveFolder), asking first when that
   * file already exists. Returns the file name, or null when the user declined.
   */
  save(name: string, contents: string, fileName?: string | null, options?: PresetSaveOptions): Promise<string | null>;
  /** Deletes a preset file into the trash (see trash); a file already gone is fine. */
  remove(fileName: string): Promise<void>;
  /** Renames a preset file in its folder, keeping its extension. Refuses a name already used there. Returns the new fileName. */
  rename(fileName: string, name: string): Promise<string>;
  /** Copies a preset file next to itself as "<name> copy" (then "copy 2", ...). Returns the copy's fileName. */
  duplicate(fileName: string): Promise<string>;
  /**
   * Moves preset files to `.trash/<time>/<path>` in the kind's folder (not listed, kept until purged), all under
   * one time. Files already gone are skipped. Returns how many were moved.
   */
  trash(fileNames: readonly string[]): Promise<number>;
  /** The trashed preset files, newest deletion first. */
  trashEntries(): Promise<PresetTrashEntry[]>;
  /** Puts a trashed file back at its old path ("<name> (restored)" when that is taken). Returns the fileName. */
  restore(trashPath: string): Promise<string>;
  /** Deletes trashed files for good: the given ones, or the whole trash. Returns how many files went. */
  purge(trashPaths?: readonly string[]): Promise<number>;
  /** Every subfolder path, empty ones included, in natural order. */
  folders(): Promise<string[]>;
  /** Creates a subfolder ("a/b" nests); names are cleaned like file names. Returns its path. */
  createFolder(path: string): Promise<string>;
  /** Moves a preset file into `folder` ("" = the top). Refuses to replace a file there. Returns the new fileName. */
  move(fileName: string, folder: string): Promise<string>;
  /** Renames a subfolder in place (its presets and subfolders go along). Refuses a name already used there. Returns the new path. */
  renameFolder(path: string, name: string): Promise<string>;
  /**
   * Removes a subfolder. Its presets are moved to `.trash/<time>/<path>` in the kind's folder (not listed, kept
   * for recovery). Returns how many presets were moved there.
   */
  removeFolder(path: string): Promise<number>;
}

export interface PresetTrashEntry {
  /** Path inside the kind's .trash folder ("2026-12-07T10-00-00-000Z/SEM/fine.json"). */
  trashPath: string;
  /** Where the file was before it was deleted ("SEM/fine.json"). */
  fileName: string;
  /** When it was deleted (ISO time), from its trash folder's name. */
  deletedAt: string;
}

const TRASH = ".trash";

/** A trash folder name for now: an ISO time with ":" and "." replaced, so it sorts by time. */
function trashStamp(now = new Date()): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

/** The ISO time back from a trash folder name ("2026-12-07T10-00-00-000Z"), or the name itself when it is not one. */
export function trashStampTime(stamp: string): string {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(stamp);
  return match ? `${match[1]}:${match[2]}:${match[3]}.${match[4]}Z` : stamp;
}

/** The file name part and extension of a preset path ("SEM/fine.json" -> ["fine", ".json"]). */
function splitExtension(fileName: string): [string, string] {
  const base = fileName.slice(fileName.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? [base.slice(0, dot), base.slice(dot)] : [base, ""];
}

export interface ProfilePresetWindow {
  getEasyLabelingProfileDirectory?: (kind: EasyLabelingProfileDirectoryKind) => Promise<FileSystemDirectoryHandle>;
  confirm?: (message?: string) => boolean;
  localStorage?: Pick<Storage, "getItem" | "setItem">;
}

/**
 * Where a save goes when it does not follow the person's "Save new presets in" choice. `folder` replaces that
 * choice; `onExists` decides what happens when `<name>.json` is already there ("ask" = window.confirm, the default;
 * "fail" throws; "replace" overwrites). Agent saves pass { folder: AGENT_PRESET_FOLDER } and never "ask".
 */
export interface PresetSaveOptions {
  folder?: string;
  onExists?: "ask" | "fail" | "replace";
}

/** Subfolder of every profile kind that holds what AI agents (MCP) saved; agents change only files under it. */
export const AGENT_PRESET_FOLDER = "Agent";

/** Whether a preset's fileName lies in the agent folder (any depth). */
export function isAgentPresetFile(fileName: string | null | undefined): boolean {
  // Windows folder names ignore case, so "agent/x.json" is the same folder.
  return typeof fileName === "string" && fileName.toLowerCase().startsWith(`${AGENT_PRESET_FOLDER.toLowerCase()}/`);
}

const SAVE_FOLDER_KEY = "easyLabeling.presetSaveFolder.";

/** Subfolder new presets of this kind are saved in ("" = the top), kept in this app's storage. */
export function getPresetSaveFolder(windowRef: ProfilePresetWindow, kind: ProfilePresetKind): string {
  try { return windowRef.localStorage?.getItem(SAVE_FOLDER_KEY + kind) ?? ""; } catch { return ""; }
}

export function setPresetSaveFolder(windowRef: ProfilePresetWindow, kind: ProfilePresetKind, folder: string): void {
  try { windowRef.localStorage?.setItem(SAVE_FOLDER_KEY + kind, folder); } catch { /* storage unavailable: new presets go to the top */ }
}

/** A folder path with each name cleaned like a file name; "" for the top. */
export function presetFolderPath(path: string): string {
  return path.split(/[\\/]+/).map((part) => part.trim().replace(/[<>:"|?*\u0000-\u001f]/g, "-").replace(/^\.+|[. ]+$/g, ""))
    .filter(Boolean).join("/");
}

/** The subfolder part of a preset's fileName ("" at the top). */
export function presetFolderOf(fileName: string): string {
  const slash = fileName.lastIndexOf("/");
  return slash < 0 ? "" : fileName.slice(0, slash);
}

/** `<name>.json` with the characters Windows does not allow in file names replaced (as save_library_file does). */
export function presetFileName(name: string): string {
  const safe = name.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").replace(/[. ]+$/, "") || "preset";
  return safe.toLowerCase().endsWith(".json") ? safe : `${safe}.json`;
}

export async function openProfilePresetFolder(windowRef: ProfilePresetWindow, kind: ProfilePresetKind): Promise<ProfilePresetFolder | null> {
  if (typeof windowRef.getEasyLabelingProfileDirectory !== "function") return null;
  const directory = await windowRef.getEasyLabelingProfileDirectory(kind) as unknown as RemovableDirectory;
  /** The folder holding `fileName` and the file's own name; refuses paths that leave the kind's folder. */
  const locate = async (fileName: string, create: boolean): Promise<{ parent: RemovableDirectory; name: string }> => {
    const parts = fileName.split("/");
    if (parts.some((part) => part === "" || part === "." || part === ".." || part.includes("\\"))) {
      throw new Error(`Not a preset path: ${fileName}`);
    }
    let parent = directory;
    for (const part of parts.slice(0, -1)) parent = await parent.getDirectoryHandle(part, { create }) as RemovableDirectory;
    return { parent, name: parts[parts.length - 1]! };
  };
  const exists = async (fileName: string): Promise<boolean> => {
    try {
      const { parent, name } = await locate(fileName, false);
      await parent.getFileHandle(name);
      return true;
    } catch (error) {
      if (isNotFoundError(error)) return false;
      throw error;
    }
  };
  /** Moves every file and subfolder of `from` to `to` (written first, then removed), then removes `from`. */
  const moveTree = async (from: string, to: string): Promise<number> => {
    const source = await walkDirectory(directory, from);
    const files = await listAllFiles(source, "");
    const folders = await listAllFolders(source, "");
    await locate(`${to}/x`, true);
    for (const folder of folders) await locate(`${to}/${folder}/x`, true);
    for (const file of files) {
      const destination = await locate(`${to}/${file.path}`, true);
      await writeTextFileByName(destination.parent, destination.name, await readFileText(file.handle));
    }
    for (const file of files) {
      const { parent, name } = await locate(`${from}/${file.path}`, false);
      await parent.removeEntry?.(name);
    }
    // Deepest first, so each folder is empty when it goes.
    for (const folder of [...folders].sort((left, right) => right.split("/").length - left.split("/").length)) {
      const { parent, name } = await locate(`${from}/${folder}`, false);
      await parent.removeEntry?.(name);
    }
    const { parent, name } = await locate(from, false);
    await parent.removeEntry?.(name);
    return files.filter((file) => isProfilePresetFileName(kind, file.path)).length;
  };
  /** Moves one file (written first, then the old one removed, so a failure leaves it where it was). */
  const moveFile = async (from: string, to: string): Promise<void> => {
    const { parent, name } = await locate(from, false);
    const contents = await readFileText(await parent.getFileHandle(name));
    const destination = await locate(to, true);
    await writeTextFileByName(destination.parent, destination.name, contents);
    await parent.removeEntry?.(name);
  };
  /** Removes the now-empty folders holding `path` inside the trash, up to (not including) .trash itself. */
  const pruneTrash = async (path: string): Promise<void> => {
    for (let folder = presetFolderOf(path); folder.includes("/"); folder = presetFolderOf(folder)) {
      const handle = await walkDirectory(directory, folder).catch(() => null);
      if (!handle) continue;
      for await (const _entry of handle.values()) return;
      const { parent, name } = await locate(folder, false);
      await parent.removeEntry?.(name);
    }
  };
  /** `<folder>/<stem><suffix><ext>` with the first suffix that no file uses yet. */
  const freePath = async (folder: string, stem: string, ext: string, suffix: (attempt: number) => string): Promise<string> => {
    for (let attempt = 0; ; attempt += 1) {
      const base = `${stem}${suffix(attempt)}${ext}`;
      const candidate = folder ? `${folder}/${base}` : base;
      if (!await exists(candidate)) return candidate;
    }
  };
  const trashFiles = async (fileNames: readonly string[]): Promise<number> => {
    const stamp = trashStamp();
    let count = 0;
    for (const fileName of new Set(fileNames)) {
      if (!await exists(fileName)) continue;
      await moveFile(fileName, `${TRASH}/${stamp}/${fileName}`);
      count += 1;
    }
    return count;
  };
  const trashEntries = async (): Promise<PresetTrashEntry[]> => {
    const trash = await walkDirectory(directory, TRASH).catch(() => null);
    if (!trash) return [];
    return (await listAllFiles(trash, ""))
      .filter((file) => file.path.includes("/") && isProfilePresetFileName(kind, file.path))
      .map((file) => {
        const stamp = file.path.slice(0, file.path.indexOf("/"));
        return { trashPath: file.path, fileName: file.path.slice(stamp.length + 1), deletedAt: trashStampTime(stamp) };
      })
      .sort((left, right) => right.trashPath.localeCompare(left.trashPath, undefined, { numeric: true }));
  };
  return {
    name: directory.name,
    exists,
    async list() {
      const files = (await listPresetFiles(directory, "", kind))
        .sort((left, right) => left.fileName.localeCompare(right.fileName, undefined, { numeric: true, sensitivity: "base" }));
      return Promise.all(files.map(async ({ fileName, handle }) => ({ fileName, contents: await readFileText(handle) })));
    },
    async save(name, contents, fileName, options) {
      const saveFolder = presetFolderPath(options?.folder ?? getPresetSaveFolder(windowRef, kind));
      const target = fileName ?? (saveFolder ? `${saveFolder}/${presetFileName(name)}` : presetFileName(name));
      if (!fileName && await exists(target)) {
        const onExists = options?.onExists ?? "ask";
        if (onExists === "fail") throw new Error(`"${target}" already exists in ${directory.name}.`);
        if (onExists === "ask" && !(windowRef.confirm?.(`"${target}" already exists in ${directory.name}. Replace it?`) ?? true)) return null;
      }
      const { parent, name: targetName } = await locate(target, true);
      await writeTextFileByName(parent, targetName, contents);
      return target;
    },
    async remove(fileName) {
      await trashFiles([fileName]);
    },
    trash: trashFiles,
    async rename(fileName, name) {
      const [, ext] = splitExtension(fileName);
      let stem = name.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").replace(/[. ]+$/, "");
      if (ext && stem.toLowerCase().endsWith(ext.toLowerCase())) stem = stem.slice(0, -ext.length).replace(/[. ]+$/, "");
      if (!stem) throw new Error("Enter a name.");
      const folder = presetFolderOf(fileName);
      const target = folder ? `${folder}/${stem}${ext}` : `${stem}${ext}`;
      if (target === fileName) return fileName;
      // Windows names ignore case: "Fine.json" to "fine.json" is the same file, so only another file blocks it.
      if (target.toLowerCase() !== fileName.toLowerCase() && await exists(target)) throw new Error(`"${stem}${ext}" already exists in ${folder || "the top folder"}.`);
      await moveFile(fileName, target);
      return target;
    },
    async duplicate(fileName) {
      const [stem, ext] = splitExtension(fileName);
      const target = await freePath(presetFolderOf(fileName), stem, ext, (attempt) => (attempt === 0 ? " copy" : ` copy ${attempt + 1}`));
      const { parent, name } = await locate(fileName, false);
      const destination = await locate(target, true);
      await writeTextFileByName(destination.parent, destination.name, await readFileText(await parent.getFileHandle(name)));
      return target;
    },
    trashEntries,
    async restore(trashPath) {
      const source = `${TRASH}/${trashPath}`;
      const original = trashPath.slice(trashPath.indexOf("/") + 1);
      if (!original || original === trashPath) throw new Error(`Not a trashed preset: ${trashPath}`);
      const [stem, ext] = splitExtension(original);
      const target = await freePath(presetFolderOf(original), stem, ext, (attempt) => (attempt === 0 ? "" : attempt === 1 ? " (restored)" : ` (restored ${attempt})`));
      await moveFile(source, target);
      await pruneTrash(source);
      return target;
    },
    async purge(trashPaths) {
      const entries = await trashEntries();
      const chosen = trashPaths ? entries.filter((entry) => trashPaths.includes(entry.trashPath)) : entries;
      for (const entry of chosen) {
        const { parent, name } = await locate(`${TRASH}/${entry.trashPath}`, false);
        await parent.removeEntry?.(name);
        await pruneTrash(`${TRASH}/${entry.trashPath}`);
      }
      return chosen.length;
    },
    async folders() {
      return (await listPresetFolders(directory, ""))
        .sort((left, right) => left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" }));
    },
    async createFolder(path) {
      const folder = presetFolderPath(path);
      if (!folder) throw new Error("Enter a folder name.");
      await locate(`${folder}/x`, true);
      return folder;
    },
    async renameFolder(path, name) {
      const from = presetFolderPath(path);
      const leaf = presetFolderPath(name);
      if (!from) throw new Error("The top folder cannot be renamed.");
      if (!leaf || leaf.includes("/")) throw new Error("Enter a folder name without \"/\".");
      const parentPath = presetFolderOf(from);
      const to = parentPath ? `${parentPath}/${leaf}` : leaf;
      if (to === from) return from;
      const siblings = await locate(to, false);
      if (await hasEntry(siblings.parent, siblings.name) || await exists(`${to}.json`)) throw new Error(`"${leaf}" already exists there.`);
      await moveTree(from, to);
      return to;
    },
    async removeFolder(path) {
      const from = presetFolderPath(path);
      if (!from) throw new Error("The top folder cannot be removed.");
      return moveTree(from, `${TRASH}/${trashStamp()}/${from}`);
    },
    async move(fileName, folder) {
      const base = fileName.slice(fileName.lastIndexOf("/") + 1);
      const target = folder ? `${presetFolderPath(folder)}/${base}` : base;
      if (target === fileName) return fileName;
      if (await exists(target)) throw new Error(`"${base}" already exists in ${folder || "the top folder"}.`);
      await moveFile(fileName, target);
      return target;
    }
  };
}

type RemovableDirectory = DirectoryHandleLike & { removeEntry?(name: string): Promise<void> };

async function listPresetFiles(directory: DirectoryHandleLike, prefix: string, kind: ProfilePresetKind): Promise<Array<{ fileName: string; handle: FileHandleLike }>> {
  const found: Array<{ fileName: string; handle: FileHandleLike }> = [];
  for await (const entry of directory.values()) {
    if (isFileHandleLike(entry)) {
      if (isProfilePresetFileName(kind, entry.name)) found.push({ fileName: prefix + entry.name, handle: entry });
    } else if (entry.kind === "directory" && !entry.name.startsWith(".") && "values" in entry) {
      found.push(...await listPresetFiles(entry, `${prefix}${entry.name}/`, kind));
    }
  }
  return found;
}

async function listPresetFolders(directory: DirectoryHandleLike, prefix: string): Promise<string[]> {
  const found: string[] = [];
  for await (const entry of directory.values()) {
    if (entry.kind === "directory" && !entry.name.startsWith(".") && "values" in entry) {
      found.push(prefix + entry.name, ...await listPresetFolders(entry, `${prefix}${entry.name}/`));
    }
  }
  return found;
}

async function walkDirectory(directory: DirectoryHandleLike, path: string): Promise<DirectoryHandleLike> {
  let current = directory;
  for (const part of path.split("/")) current = await current.getDirectoryHandle(part);
  return current;
}

async function hasEntry(directory: DirectoryHandleLike, name: string): Promise<boolean> {
  for await (const entry of directory.values()) if (entry.name.toLowerCase() === name.toLowerCase()) return true;
  return false;
}

/** Every file (any type, dot folders included) under `directory`, by relative path. */
async function listAllFiles(directory: DirectoryHandleLike, prefix: string): Promise<Array<{ path: string; handle: FileHandleLike }>> {
  const found: Array<{ path: string; handle: FileHandleLike }> = [];
  for await (const entry of directory.values()) {
    if (isFileHandleLike(entry)) found.push({ path: prefix + entry.name, handle: entry });
    else if (entry.kind === "directory" && "values" in entry) found.push(...await listAllFiles(entry, `${prefix}${entry.name}/`));
  }
  return found;
}

async function listAllFolders(directory: DirectoryHandleLike, prefix: string): Promise<string[]> {
  const found: string[] = [];
  for await (const entry of directory.values()) {
    if (entry.kind === "directory" && "values" in entry) found.push(prefix + entry.name, ...await listAllFolders(entry, `${prefix}${entry.name}/`));
  }
  return found;
}
