export const REVIEW_STATE_SCHEMA_VERSION = 1 as const;

export type ReviewImageStatus = "needs-review" | "reviewed";
export type ReviewIssueSeverity = "error" | "warning";
export type ReviewIssueType = "empty-label" | "out-of-bounds" | "small-box" | "duplicate-box" | "missing-class";

export interface ReviewSettings {
  minimumBoxSizePx: number;
  duplicateIouThreshold: number;
  requiredClassIds: string[];
}

export interface ReviewImageRecord {
  status: ReviewImageStatus;
  reviewedAt: string | null;
  /** The AI agent's own verdict (absent: the person decided). sample = passed, and drawn for the person to check. */
  agent?: "passed" | "sample" | "ask";
  /** Why the agent asks. */
  note?: string;
  /** The images the agent passed in one go; the sample is counted per batch. */
  batch?: string;
  /** labelMark() of the boxes the agent passed. */
  boxes?: number[];
  /** The person looked at an image the agent had passed: left as it was, or changed. */
  checked?: "same" | "fixed";
}

export interface ReviewStateDocument {
  schemaVersion: typeof REVIEW_STATE_SCHEMA_VERSION;
  settings: ReviewSettings;
  images: Record<string, ReviewImageRecord>;
}

export interface ReviewIssue {
  type: ReviewIssueType;
  severity: ReviewIssueSeverity;
  message: string;
  rectIndexes: number[];
}

export interface ReviewFinding {
  issues: ReviewIssue[];
  highestSeverity: ReviewIssueSeverity | null;
}
