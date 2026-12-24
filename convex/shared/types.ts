// The data Secretary holds as truth, and the contract with the researcher's side.
// Shared by Convex functions and the boxes.

export type Kind = "text" | "select" | "choice" | "file";

/** One question of a form, as the surveyor recorded it. */
export interface Question {
  key: string;
  label: string;
  kind: Kind;
  required: boolean;
  multiple?: boolean; // checkboxes, multi-selects, several files
  options?: string[]; // select and choice: the labels the applicant sees
  revealedBy?: { key: string; values: string[] }; // shown only when another answer is one of values
  frame?: string; // substring of the iframe URL the question lives in; absent = main frame
  locator: string; // Playwright selector covering the question's control(s)
  reader: string; // async Playwright code body; `page` and `readFiles` in scope; returns the answer or null when not shown
}

/** What a question looks like to the applicant: no readers, no page internals. */
export type PublicQuestion = Omit<Question, "locator" | "reader" | "frame">;

export interface FileValue { file: string; sha256: string }
export type Value = string | string[] | FileValue;
/** Answers bound to question keys. */
export type Packet = Record<string, Value>;

export interface Observation {
  url: string;
  questions: Question[];
}

export type Status = "match" | "mismatch" | "broken" | "not_shown" | "unchanged" | "changed";

export interface FillScore {
  pass: 0 | 1;
  matched: number; // share of packet values that match
  outsideEdits: number;
  brokenReaders: number;
  unpreparedRequired: number;
  unobservedControls: number;
}

export interface CheckResult extends FillScore {
  statuses: Record<string, Status>;
}

export const publicQuestion = ({ locator, reader, frame, ...q }: Question): PublicQuestion => q;

/** The schema a packet answers: questions without readers or page internals, as one string. Test data is made per schema. */
export const schemaKey = (questions: Question[]) =>
  JSON.stringify(questions.map(publicQuestion).map((q) => [q.key, q.label, q.kind, q.required, !!q.multiple, q.options ?? [], q.revealedBy ?? null]));

/** What is wrong with a survey's questions as an observation (the contract), or nothing. */
export function observationProblems(questions: unknown): string[] {
  if (!Array.isArray(questions) || !questions.length) return ["no questions"];
  const problems: string[] = [];
  const keys = new Set<string>();
  for (const q of questions as Question[]) {
    if (typeof q?.key !== "string" || !q.key) { problems.push("a question without a key"); continue; }
    if (keys.has(q.key)) problems.push(`${q.key}: duplicate key`);
    keys.add(q.key);
    if (!["text", "select", "choice", "file"].includes(q.kind)) problems.push(`${q.key}: unknown kind ${q.kind}`);
    if ((q.kind === "select" || q.kind === "choice") && !q.options?.length) problems.push(`${q.key}: needs options`);
    if (typeof q.reader !== "string" || typeof q.locator !== "string") problems.push(`${q.key}: needs a locator and a reader`);
  }
  return problems;
}
