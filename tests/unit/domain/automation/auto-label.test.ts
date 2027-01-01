import { describe, expect, it } from "vitest";
import { aboveBackground, judgeImage, borderPractice, createEdgeTally, EDGE_TRIALS, edgeRules, mergeMatches, pickSeeds, pushed, usefulChecks, type LabelBox, type Match } from "../../../../src/domain/automation/auto-label.js";

const box = (x0: number, y0: number, w = 40, h = 20, classId = "0"): LabelBox => ({ classId, x0, y0, x1: x0 + w, y1: y0 + h });
const match = (score: number, ...at: Parameters<typeof box>): Match => ({ ...box(...at), score });
const result = (id: string, conf: number) => ({ id, classId: "0", box: box(0, 0), conf, sideConf: {}, weakSides: [], areaChange: 0, areaFlagged: false, sizeLimited: false, flagged: false });

describe("auto label decisions", () => {
  it("learns one template per class and shape, whole with its padding", () => {
    const { seeds, unused } = pickSeeds([
      { image: "a.png", width: 400, height: 400, boxes: [box(2, 50), box(50, 50, 42), box(100, 50), box(150, 50, 90), box(50, 200, 40, 20, "1")] },
      { image: "b.png", width: 400, height: 400, boxes: [box(60, 60), box(0, 300, 200, 60)] }
    ]);
    expect(seeds.map(({ classId, image, x0, x1, alike }) => [classId, image, x0, x1 - x0, alike])).toEqual([["0", "a.png", 100, 40, 4], ["0", "a.png", 150, 90, 1], ["1", "a.png", 50, 40, 1]]);
    expect(unused).toEqual([{ classId: "0", boxes: 1, reason: "every example lies at the image edge" }]);
  });

  it("cuts at the gap to the background, and says so when there is none", () => {
    const scores = (...values: number[]) => values.map((score, index) => match(score, index * 50, 0));
    expect(aboveBackground(scores(0.97, 0.95, 0.9, 0.66, 0.6)).kept.length).toBe(3);
    expect(aboveBackground(scores(0.97, 0.95))).toMatchObject({ clear: true, kept: { length: 2 } });
    const unclear = aboveBackground(scores(0.8, 0.76, 0.72, 0.68, 0.64, 0.6, 0.56, 0.52));
    expect([unclear.clear, unclear.kept.length]).toEqual([false, 2]);
    expect(aboveBackground(scores(0.6, 0.55)).kept).toEqual([]);
    expect(aboveBackground([])).toEqual({ kept: [], clear: true });
  });

  it("keeps one box per object and reports a place two classes fit", () => {
    const merged = mergeMatches([match(0.95, 0, 0), match(0.9, 3, 0), match(0.93, 1, 0, 40, 20, "1"), match(0.9, 100, 0), match(0.7, 100, 0, 40, 20, "1")]);
    expect(merged.boxes.map((kept) => [kept.classId, kept.x0])).toEqual([["0", 0], ["0", 100]]);
    expect(merged.classUnclear).toBe(1);
  });

  it("passes an image only when every check is clean", () => {
    const row = [box(50, 50), box(110, 50), box(170, 50), box(230, 50), box(290, 50)];
    const sure = row.map((_, index) => result(String(index), 0.9));
    expect(judgeImage({ labelFrom: 16, image: { width: 500, height: 500 }, boxes: row, results: sure, minConfidence: 0.3, checks: ["missing", "overlap"] })).toEqual({ passed: true, reasons: [] });
    expect(judgeImage({ labelFrom: 16, image: { width: 500, height: 500 }, boxes: [], results: [], minConfidence: 0.3, checks: ["missing", "overlap"] })).toEqual({ passed: false, reasons: ["no object found"] });
    expect(judgeImage({ labelFrom: 16, image: { width: 500, height: 500 }, boxes: row, results: [...sure.slice(1), result("0", 0.29)], minConfidence: 0.3, checks: ["missing", "overlap"] }).reasons).toEqual(["1 boxes with a weak edge"]);
    expect(judgeImage({ labelFrom: 16, image: { width: 500, height: 500 }, boxes: row, results: sure, minConfidence: 0.3, checks: ["missing", "overlap"], classUnclear: 2, unclearShapes: 1 }).reasons).toHaveLength(2);
    expect(judgeImage({ labelFrom: 16, image: { width: 500, height: 500 }, boxes: [...row.slice(0, 2), ...row.slice(3), box(350, 50), box(410, 50)], results: sure, minConfidence: 0.3, checks: ["missing", "overlap"] }).reasons[0]).toMatch(/positions without a box/);
    const gap = [...row.slice(0, 2), ...row.slice(3), box(350, 50), box(410, 50)];
    const example = (boxes: LabelBox[]) => ({ image: "a.png", width: 500, height: 100, boxes });
    expect([usefulChecks([example(row)]), usefulChecks([example(row), example(gap)])]).toEqual([["missing", "overlap"], ["overlap"]]);
  });

  it("keeps objects at the border apart from weak edges", () => {
    const verdict = judgeImage({ labelFrom: 16, image: { width: 500, height: 500 }, boxes: [box(10, 50), box(200, 50)], results: [result("0", 0), result("1", 0)], minConfidence: 0.3, checks: [] });
    expect(verdict.reasons).toEqual(["1 boxes with a weak edge", "1 objects at the image border"]);
    const size = { width: 500, height: 500 };
    expect(borderPractice([{ size, labelled: [box(200, 50)], leftOut: [] }])).toEqual({ skipWithin: -1, labelFrom: 16 });
    expect(borderPractice([{ size, labelled: [box(9, 50)], leftOut: [box(1, 90), box(3, 90), box(6, 90)] }])).toEqual({ skipWithin: 3, labelFrom: 7 });
    expect(borderPractice([{ size, labelled: [box(4, 50)], leftOut: [box(3, 90)] }])).toEqual({ skipWithin: 3, labelFrom: 4 });
  });

  it("picks for every side the edge search that finds the person's edge, the run's own settings on a tie", () => {
    const boxes = [box(100, 100, 100, 20)];
    const moved = pushed(boxes[0]!, { L: 0.2, R: -0.1, T: 0, B: 0.5 });
    expect([moved.x0, moved.x1, moved.y0, moved.y1]).toEqual([80, 190, 100, 130]);
    expect(edgeRules({ reach: 0.3 }, boxes)["0"]).toMatchObject({ L: { rangeIn: 30, rangeOut: 30 }, T: { rangeIn: 10 } });
    const tally = createEdgeTally();
    EDGE_TRIALS.forEach((trial, index) => tally.add(index, boxes, [{ box: { ...boxes[0]!, x0: trial.reach === 0.3 ? 101 : 110, y1: 50 } }]));
    const { rules, notFound } = tally.best(boxes);
    expect(rules["0"]).toMatchObject({ L: { rangeIn: 30 }, R: {}, T: {} });
    expect(Object.keys(rules["0"]!.R!)).toEqual([]);
    expect(notFound).toEqual([{ classId: "0", side: "B", found: 0 }]);
  });
});
