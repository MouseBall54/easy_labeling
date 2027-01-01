/**
 * What an AI agent's own verdict adds to an image's review record (docs of the format: ML Platform Studio's
 * docs/AUTO_LABELING_PLAN.md). Studio trains on the images a person reviewed, and on the ones the agent passed only
 * after the person checked a sample of that batch, so the record keeps who decided and what the sample showed.
 * DOM-free.
 */
import type { ReviewImageRecord, ReviewImageStatus } from "./types.js";

/** Of every batch of passed images a person checks this share, and at least this many. */
export const SAMPLE_SHARE = 0.1;
export const SAMPLE_MIN = 5;

/** Labels in short: rows, sum of all numbers, sum of their squares. Row order and rounding in the last digits do not matter. */
export function labelMark(yolo: string): number[] {
  const rows = yolo.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => line.split(/\s+/).map(Number));
  const values = rows.flat();
  return [rows.length, values.reduce((sum, value) => sum + value, 0), values.reduce((sum, value) => sum + value * value, 0)]
    .map((value) => Number(value.toFixed(6)));
}

/** ponytail: three numbers per image, so two edits that cancel out exactly look unchanged; keep the rows if that ever matters. */
export const sameMark = (a: readonly number[], b: readonly number[]): boolean =>
  a.length === b.length && a.every((value, index) => Math.abs(value - b[index]!) < 2e-5);

/** How many of `total` passed images a person has to check. */
export const sampleSize = (total: number): number => Math.min(total, Math.max(SAMPLE_MIN, Math.ceil(total * SAMPLE_SHARE)));

/** The images of a batch the person checks, drawn at random so neither the list order nor the agent decides. */
export function drawSample(names: readonly string[], random: () => number = Math.random): Set<string> {
  const left = [...names];
  const drawn = new Set<string>();
  for (let count = sampleSize(names.length); count > 0; count -= 1) drawn.add(left.splice(Math.floor(random() * left.length), 1)[0]!);
  return drawn;
}

/**
 * The record after the person marks an image. An image the agent had passed keeps its batch and whether the person
 * left the boxes as they were; once changed, it stays "fixed".
 */
export function personRecord(previous: ReviewImageRecord | undefined, status: ReviewImageStatus, now: string, yolo: string): ReviewImageRecord {
  const passed = previous?.agent === "passed" || previous?.agent === "sample";
  const checked = passed ? (status === "reviewed" && sameMark(previous.boxes ?? [], labelMark(yolo)) ? "same" : "fixed")
    : previous?.checked === "same" && status !== "reviewed" ? "fixed" : previous?.checked;
  return {
    status, reviewedAt: status === "reviewed" ? now : null,
    ...(checked && previous?.batch ? { batch: previous.batch, checked } : {})
  };
}

/** Images an AI agent left for the person: the ones it was unsure of, and the sample of the ones it passed. */
export const agentAsks = (record: ReviewImageRecord | undefined): boolean => record?.agent === "ask" || record?.agent === "sample";
