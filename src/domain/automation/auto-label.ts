/**
 * auto_label_folder's decisions: which boxes of the person's examples become templates, which matches are kept, and
 * whether an image can pass or the person has to look. It never drops a doubtful box: it hands the image over.
 * DOM-free.
 */
import type { RefineResult, RefineSide, RefineSideRule } from "../refine/edge-refine.js";
import { analyzeBoxes } from "../refine/box-statistics.js";

export interface LabelBox { classId: string; x0: number; y0: number; x1: number; y1: number }
export interface ExampleImage { image: string; width: number; height: number; boxes: readonly LabelBox[] }
export interface Seed extends LabelBox { image: string; /** Example boxes of this class and size. */ alike: number }
export interface Match extends LabelBox { score: number }

/** Pixels around an example box that belong to its template, so the match sees the edge and not only the fill. */
export const SEED_PADDING = 8;
/** Most templates per run, the most common shapes first. */
export const SEED_LIMIT = 24;
/** Boxes whose width and height each lie within this ratio are one shape. */
const SHAPE_RATIO = 1.3;
const LOWEST_SCORE = 0.65;
/** Without a clear gap between objects and background only matches this good are kept. */
const UNCLEAR_SCORE = 0.75;
const CLEAR_GAP = 0.1;
/** Matches kept per class must not overlap more than this; of two classes, only one box per place. */
const SAME_CLASS_OVERLAP = 0.2;
const OTHER_CLASS_OVERLAP = 0.5;
/** Two classes this close in score on one place: the picture does not say which one it is. */
const CLASS_MARGIN = 0.05;
export const MATCH_FLOOR = 0.5;
/** A place without a box that matches at least this well may hold an object. Bare background stays below it mostly. */
const DOUBTFUL_SCORE = 0.55;
/** Two boxes that share more than this part of the smaller one lie on one object. */
const SAME_PLACE = 0.1;

const width = (box: LabelBox): number => box.x1 - box.x0;
const height = (box: LabelBox): number => box.y1 - box.y0;
const alike = (a: LabelBox, b: LabelBox): boolean => a.classId === b.classId
  && Math.abs(Math.log(width(a) / width(b))) <= Math.log(SHAPE_RATIO) && Math.abs(Math.log(height(a) / height(b))) <= Math.log(SHAPE_RATIO);

export function overlap(a: LabelBox, b: LabelBox): number {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  if (w <= 0 || h <= 0) return 0;
  return w * h / (width(a) * height(a) + width(b) * height(b) - w * h);
}

/** One template per class and shape: the example box closest to that shape's median size, whole with its padding. */
export function pickSeeds(examples: readonly ExampleImage[]): { seeds: Seed[]; unused: Array<{ classId: string; boxes: number; reason: string }> } {
  const shapes: Array<Array<LabelBox & { image: string; inside: boolean }>> = [];
  for (const example of examples) for (const box of example.boxes) {
    const member = { ...box, image: example.image, inside: box.x0 >= SEED_PADDING && box.y0 >= SEED_PADDING && box.x1 <= example.width - SEED_PADDING && box.y1 <= example.height - SEED_PADDING };
    const shape = shapes.find((group) => alike(group[0]!, member));
    if (shape) shape.push(member); else shapes.push([member]);
  }
  shapes.sort((a, b) => b.length - a.length);
  const seeds: Seed[] = [];
  const unused: Array<{ classId: string; boxes: number; reason: string }> = [];
  for (const shape of shapes) {
    const whole = shape.filter((box) => box.inside);
    const { classId } = shape[0]!;
    if (!whole.length) { unused.push({ classId, boxes: shape.length, reason: "every example lies at the image edge" }); continue; }
    if (seeds.length >= SEED_LIMIT) { unused.push({ classId, boxes: shape.length, reason: `more than ${SEED_LIMIT} shapes` }); continue; }
    const middle = (size: (box: LabelBox) => number): number => whole.map(size).sort((a, b) => a - b)[whole.length >> 1]!;
    const [w, h] = [middle(width), middle(height)];
    const off = (box: LabelBox): number => Math.abs(Math.log(width(box) / w)) + Math.abs(Math.log(height(box) / h));
    const { inside: _inside, ...best } = whole.reduce((a, b) => (off(b) < off(a) ? b : a));
    seeds.push({ ...best, alike: shape.length });
  }
  return { seeds, unused };
}

/** The matches of one template that stand out from the background; `clear` is false when no gap separates them. */
export function aboveBackground(matches: readonly Match[]): { kept: Match[]; clear: boolean } {
  const sorted = [...matches].sort((a, b) => b.score - a.score);
  let gap = 0;
  let cut = LOWEST_SCORE;
  for (let index = 1; index < sorted.length; index += 1) {
    const drop = sorted[index - 1]!.score - sorted[index]!.score;
    if (drop > gap) { gap = drop; cut = (sorted[index - 1]!.score + sorted[index]!.score) / 2; }
  }
  // Nothing below the lowest good match counts as a gap down to the floor the search stopped at.
  const last = sorted.at(-1);
  if (last && last.score - MATCH_FLOOR > gap) { gap = last.score - MATCH_FLOOR; cut = LOWEST_SCORE; }
  const clear = !sorted.length || gap >= CLEAR_GAP;
  const lowest = clear ? Math.max(LOWEST_SCORE, cut) : UNCLEAR_SCORE;
  return { kept: sorted.filter((match) => match.score >= lowest), clear };
}

/** One box per object, the best match first; `classUnclear` counts boxes another class of `all` fits about as well. */
export function mergeMatches(matches: readonly Match[], all = matches): { boxes: Match[]; classUnclear: number } {
  const boxes: Match[] = [];
  for (const match of [...matches].sort((a, b) => b.score - a.score)) {
    if (!boxes.some((box) => overlap(box, match) >= (box.classId === match.classId ? SAME_CLASS_OVERLAP : OTHER_CLASS_OVERLAP))) boxes.push(match);
  }
  const fits = (box: Match, match: Match): boolean => match.classId !== box.classId && box.score - match.score < CLASS_MARGIN && overlap(box, match) >= OTHER_CLASS_OVERLAP;
  return { boxes, classUnclear: boxes.filter((box) => all.some((match) => fits(box, match))).length };
}

const samePlace = (a: LabelBox, b: LabelBox): boolean => {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  return w > 0 && h > 0 && w * h > SAME_PLACE * Math.min(width(a) * height(a), width(b) * height(b));
};

/**
 * The objects of one image from the matches of every template. A template also matches objects of other classes, a
 * little worse, which fills the gap down to the background. So the sure ones of all templates are found first, and each
 * template is then cut again without the places another one explains better. `unboxed`: what is left and looks like an object.
 */
export function findObjects(perTemplate: readonly (readonly Match[])[]): { boxes: Match[]; classUnclear: number; unclearShapes: number; unboxed: Match[] } {
  const first = perTemplate.map((matches) => aboveBackground(matches).kept);
  const sure = mergeMatches(first.flat()).boxes;
  let unclearShapes = 0;
  const kept = perTemplate.flatMap((matches, index) => {
    const mine = new Set(first[index]);
    const own = matches.filter((match) => mine.has(match) || !sure.some((box) => box.score > match.score && !mine.has(box) && samePlace(box, match)));
    const { kept: again, clear } = aboveBackground(own);
    // With nothing good enough to keep there is no border to find: doubtful places are reported one by one.
    if (!clear && own.some((match) => match.score >= LOWEST_SCORE)) unclearShapes += 1;
    return [...new Set([...mine, ...again])];
  });
  const { boxes, classUnclear } = mergeMatches(kept, perTemplate.flat());
  const unboxed: Match[] = [];
  for (const match of perTemplate.flat().sort((a, b) => b.score - a.score)) {
    if (match.score >= DOUBTFUL_SCORE && ![...boxes, ...unboxed].some((box) => samePlace(box, match))) unboxed.push(match);
  }
  return { boxes, classUnclear, unclearShapes, unboxed };
}

export interface ImageVerdict { passed: boolean; reasons: string[] }

/** Edge rules per class and side, laid over the Refine settings of a run. */
export type EdgeRules = Record<string, Partial<Record<RefineSide, RefineSideRule>>>;
const SIDE_KEY = { L: "x0", R: "x1", T: "y0", B: "y1" } as const;
const SIDES = Object.keys(SIDE_KEY) as RefineSide[];

/**
 * How far to look for an edge (share of the box), and whether it shows beside the box rather than inside it (the foot
 * of a dark fin on a dark substrate), where the brightness change has its own direction. The first is the run's own.
 */
export const EDGE_TRIALS: ReadonlyArray<{ reach?: number; beside?: "brightInside" | "darkInside" }> = [
  {}, { reach: 0.15 }, { reach: 0.3 },
  ...(["brightInside", "darkInside"] as const).flatMap((beside) => [{ beside }, { reach: 0.15, beside }, { reach: 0.3, beside }])
];
/** The person's boxes are pushed off by these shares of their size (left, right, top, bottom; + is outward). */
export const EDGE_PUSHES: ReadonlyArray<Record<RefineSide, number>> = [
  { L: 0.05, R: 0.05, T: 0.05, B: 0.05 }, { L: -0.05, R: -0.05, T: -0.05, B: -0.05 },
  { L: 0.2, R: -0.05, T: 0.2, B: -0.05 }, { L: -0.05, R: 0.2, T: -0.05, B: 0.2 },
  { L: -0.2, R: 0.05, T: -0.2, B: 0.05 }, { L: 0.05, R: -0.2, T: 0.05, B: -0.2 }
];
/** An edge this close to the person's counts as found. */
const EDGE_HIT = 1.5;

export function edgeRules(trial: (typeof EDGE_TRIALS)[number], boxes: readonly LabelBox[]): EdgeRules {
  const rules: EdgeRules = {};
  for (const classId of new Set(boxes.map((box) => box.classId))) {
    const own = boxes.filter((box) => box.classId === classId);
    const middle = (size: (box: LabelBox) => number): number => own.map(size).sort((a, b) => a - b)[own.length >> 1]!;
    rules[classId] = Object.fromEntries(SIDES.map((side) => {
      const reach = trial.reach && Math.max(10, Math.round(trial.reach * middle(side === "L" || side === "R" ? width : height)));
      return [side, { ...(reach ? { rangeIn: reach, rangeOut: reach } : {}), ...(trial.beside ? { scanSpan: "outside" as const, polarity: trial.beside, extendStart: SEED_PADDING, extendEnd: SEED_PADDING } : {}) }];
    }));
  }
  return rules;
}

export const pushed = (box: LabelBox, push: Record<RefineSide, number>): LabelBox => ({
  classId: box.classId,
  x0: box.x0 - push.L * width(box), x1: box.x1 + push.R * width(box), y0: box.y0 - push.T * height(box), y1: box.y1 + push.B * height(box)
});

/** Counts, per class and side, how often each trial came back to the person's edges, and picks the best for each side. */
export function createEdgeTally(): {
  add(trial: number, boxes: readonly LabelBox[], results: readonly { box: Omit<LabelBox, "classId"> }[]): void;
  best(boxes: readonly LabelBox[]): { rules: EdgeRules; notFound: Array<{ classId: string; side: RefineSide; found: number }> };
} {
  const hits = new Map<string, { hit: number; all: number }[]>();
  return {
    add(trial, boxes, results) {
      boxes.forEach((box, index) => {
        for (const side of SIDES) {
          const key = `${box.classId} ${side}`;
          const row = hits.get(key) ?? EDGE_TRIALS.map(() => ({ hit: 0, all: 0 }));
          hits.set(key, row);
          row[trial]!.all += 1;
          if (Math.abs(results[index]!.box[SIDE_KEY[side]] - box[SIDE_KEY[side]]) <= EDGE_HIT) row[trial]!.hit += 1;
        }
      });
    },
    best(boxes) {
      const rules: EdgeRules = {};
      const notFound: Array<{ classId: string; side: RefineSide; found: number }> = [];
      const perTrial = EDGE_TRIALS.map((trial) => edgeRules(trial, boxes));
      for (const [key, row] of hits) {
        const [classId, side] = key.split(" ") as [string, RefineSide];
        const share = row.map(({ hit, all }) => (all ? hit / all : 0));
        // The first of equals: the run's own settings, then the shorter reach.
        const winner = share.indexOf(Math.max(...share));
        (rules[classId] ??= {})[side] = perTrial[winner]![classId]![side]!;
        if (share[winner]! < 0.8) notFound.push({ classId, side, found: Number(share[winner]!.toFixed(2)) });
      }
      return { rules, notFound };
    }
  };
}

/** Objects closer to the image border than this may be cut by it; the examples decide what happens to them. */
export const BORDER = 2 * SEED_PADDING;
export const borderDistance = (box: LabelBox, image: { width: number; height: number }): number =>
  Math.max(0, Math.min(box.x0, box.y0, image.width - box.x1, image.height - box.y1));

/** Only what touches the border is left out without asking: a whole object can lie a few pixels away from it. */
const TOUCHING = 3;

/**
 * What the person does with objects at the border: left out up to `skipWithin` px, labelled from `labelFrom` px on.
 * Between the two nobody has shown it, so the image is handed over.
 */
export interface BorderPractice { skipWithin: number; labelFrom: number }
export function borderPractice(examples: ReadonlyArray<{ size: { width: number; height: number }; labelled: readonly LabelBox[]; leftOut: readonly LabelBox[] }>): BorderPractice {
  const distances = (pick: "labelled" | "leftOut"): number[] => examples.flatMap((example) => example[pick].map((box) => borderDistance(box, example.size)));
  const labelFrom = Math.min(BORDER, ...distances("labelled"));
  const left = distances("leftOut").filter((distance) => distance < Math.min(labelFrom, TOUCHING + 1));
  const skipWithin = left.length ? Math.max(...left) : -1;
  // The same object lies a pixel or two nearer on the next image.
  return { skipWithin, labelFrom: Math.max(skipWithin + 1, labelFrom === BORDER ? BORDER : labelFrom - 2) };
}

/** Part of the example boxes whose absence the check for holes must notice. */
const IN_ROWS = 0.6;
export type PatternCheck = "missing" | "overlap";
const patternCounts = (boxes: readonly LabelBox[]) => analyzeBoxes(boxes.map((box, index) => ({ ...box, id: String(index) }))).counts;

/** The pattern checks that say something here: one that also fires on the person's own boxes describes the layout, not a mistake. */
export function usefulChecks(examples: readonly ExampleImage[]): PatternCheck[] {
  const counts = examples.map((example) => patternCounts(example.boxes));
  // Scattered objects stand in a row by chance now and then: a hole means something only where one made in the
  // person's own boxes would be noticed.
  const boxes = examples.flatMap((example) => example.boxes.slice(0, 60).map((box) => patternCounts(example.boxes.filter((other) => other !== box)).missing > 0));
  const inRows = boxes.filter(Boolean).length >= IN_ROWS * boxes.length;
  return (["missing", "overlap"] as const).filter((check) => counts.every((count) => !count[check]) && (check !== "missing" || inRows));
}

/** Passed only when every check is clean. `results`: Refine run again on the refined boxes. */
export function judgeImage(input: {
  image: { width: number; height: number }; labelFrom: number; boxes: readonly LabelBox[]; results: readonly RefineResult[]; minConfidence: number; unclearShapes?: number; classUnclear?: number; unboxed?: number; /** Classes every example shows and this image does not. */ absent?: readonly string[]; /** Far fewer objects than on any example. */ few?: boolean; checks: readonly PatternCheck[];
}): ImageVerdict {
  const { boxes, results, minConfidence } = input;
  if (!boxes.length) return { passed: false, reasons: ["no object found"] };
  const reasons: string[] = [];
  const atBorder = boxes.map((box) => borderDistance(box, input.image) < input.labelFrom);
  const add = (count: number, text: string): void => { if (count) reasons.push(`${count} ${text}`); };
  add(results.filter((result, index) => result.conf < minConfidence && !atBorder[index]).length, "boxes with a weak edge");
  add(atBorder.filter(Boolean).length, "objects at the image border");
  add(input.classUnclear ?? 0, "boxes that fit two classes");
  add(input.unclearShapes ?? 0, "shapes hard to tell from the background");
  add(input.unboxed ?? 0, "places that look like an object but have no box");
  if (input.absent?.length) reasons.push(`${input.absent.length} classes of the examples not found: ${input.absent.join(", ")}`);
  if (input.few) reasons.push("far fewer objects than on the examples");
  const counts = patternCounts(boxes);
  if (input.checks.includes("missing")) add(counts.missing, "positions without a box in a regular row");
  if (input.checks.includes("overlap")) add(counts.overlap, "boxes overlapping another");
  return { passed: !reasons.length, reasons };
}
