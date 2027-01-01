import { describe, expect, it } from "vitest";
import { drawSample, labelMark, personRecord, sameMark, sampleSize } from "../../../../src/features/review/agent-review.js";
import { parseReviewStateDocument } from "../../../../src/features/review/review-state.js";

const LABEL = "0 0.5 0.5 0.1 0.1\n1 0.25 0.5 0.1 0.2";
const passed = { status: "needs-review" as const, reviewedAt: "t0", agent: "sample" as const, batch: "b1", boxes: labelMark(LABEL) };

describe("agent review records", () => {
  it("tells a changed label from one written again", () => {
    expect(sameMark(labelMark(LABEL), labelMark("1 0.250000000000001 0.5 0.1 0.2\r\n0 0.5 0.5 0.1 0.1\n"))).toBe(true);
    expect(sameMark(labelMark(LABEL), labelMark(LABEL.replace("0.25 0.5", "0.2505 0.5")))).toBe(false);
    expect(sameMark(labelMark(LABEL), labelMark(LABEL.replace("1 0.25", "2 0.25")))).toBe(false);
    expect(sameMark(labelMark(LABEL), labelMark(""))).toBe(false);
  });

  it("draws 10 %, at least 5, all of a small batch", () => {
    expect([0, 3, 5, 30, 51, 200].map(sampleSize)).toEqual([0, 3, 5, 5, 6, 20]);
    const names = Array.from({ length: 60 }, (_, index) => `${index}.png`);
    const drawn = drawSample(names);
    expect(drawn.size).toBe(6);
    expect([...drawn].every((name) => names.includes(name))).toBe(true);
  });

  it("keeps what the person's check showed, and nothing for other images", () => {
    expect(personRecord(passed, "reviewed", "t1", LABEL)).toEqual({ status: "reviewed", reviewedAt: "t1", batch: "b1", checked: "same" });
    const fixed = personRecord(passed, "reviewed", "t1", "0 0.5 0.5 0.1 0.1");
    expect(fixed.checked).toBe("fixed");
    expect(personRecord(fixed, "reviewed", "t2", LABEL).checked).toBe("fixed");
    expect(personRecord(passed, "needs-review", "t1", LABEL)).toEqual({ status: "needs-review", reviewedAt: null, batch: "b1", checked: "fixed" });
    expect(personRecord({ status: "needs-review", reviewedAt: null, agent: "ask", note: "3 weak" }, "reviewed", "t1", LABEL)).toEqual({ status: "reviewed", reviewedAt: "t1" });
    expect(personRecord(undefined, "reviewed", "t1", LABEL)).toEqual({ status: "reviewed", reviewedAt: "t1" });
  });

  it("survives reading the file, and drops values it does not know", () => {
    const read = (record: object) => parseReviewStateDocument(JSON.stringify({ schemaVersion: 1, images: { "a.png": record } })).images["a.png"];
    expect(read(passed)).toEqual(passed);
    expect(read({ status: "reviewed", reviewedAt: "t", agent: "x", boxes: "y", checked: 1 })).toEqual({ status: "reviewed", reviewedAt: "t" });
  });
});
