import { describe, expect, it } from "vitest";

import { findFocusedFile } from "../../../src/ui/preset-manager.js";

const files = [
  { fileName: "Grid/layout-a.json", contents: "", items: ["Profile grid"] },
  { fileName: "SEM/fine.json", contents: "", items: ["fine", "coarse"] },
  { fileName: "fine.json", contents: "", items: ["fine"] },
  { fileName: "SEM/fins.yaml", contents: "", items: ["0: fin"] }
];
const itemsOf = (file: { fileName: string }) => files.find((candidate) => candidate.fileName === file.fileName)!.items;

describe("findFocusedFile", () => {
  it("finds a picker's current preset by path, by name in its folder, or by label", () => {
    // Class files: the value is the path.
    expect(findFocusedFile(files, { value: "SEM/fins.yaml", label: "fins", folder: "SEM" }, itemsOf)).toBe("SEM/fins.yaml");
    // Refine and the like: the value is the preset name, looked up in the option's folder (not the top one).
    expect(findFocusedFile(files, { value: "coarse", label: "coarse (profile)", folder: "SEM" }, itemsOf)).toBe("SEM/fine.json");
    expect(findFocusedFile(files, { value: "fine", label: "fine (profile)", folder: "" }, itemsOf)).toBe("fine.json");
    // Layouts and template presets: the value is an id, the label the name.
    expect(findFocusedFile(files, { value: "profile-grid", label: "Profile grid", folder: "Grid" }, itemsOf)).toBe("Grid/layout-a.json");
    expect(findFocusedFile(files, { value: "x", label: "layout-a", folder: "Grid" }, itemsOf)).toBe("Grid/layout-a.json");
    // A dataset preset has no profile file.
    expect(findFocusedFile(files, { value: "dataset-only", label: "dataset-only", folder: "" }, itemsOf)).toBeNull();
  });
});
