// The rules for an applicant's answers (a packet): options must be options, required questions must be answered.
import type { Packet, Question, Value } from "./types";

const isFile = (v: Value): v is { file: string; sha256: string } =>
  typeof v === "object" && !Array.isArray(v);

/** Is a conditional question shown, given the packet's answers? */
export function shown(q: Question, packet: Packet, byKey: Map<string, Question>): boolean {
  if (!q.revealedBy?.key) return true; // a blank one is no condition: the surveyor may write { key: "", values: [] }
  const parent = byKey.get(q.revealedBy.key);
  const v = packet[q.revealedBy.key];
  if (!parent || v === undefined || !shown(parent, packet, byKey)) return false;
  const vals = Array.isArray(v) ? v : [String(isFile(v) ? v.file : v)];
  return vals.some((x) => q.revealedBy!.values.includes(x));
}

/** Every reason the packet is invalid for these questions, each naming the question. */
export function packetErrors(questions: Question[] | Omit<Question, "locator" | "reader">[], packet: Packet): string[] {
  const byKey = new Map(questions.map((q) => [q.key, q as Question]));
  const errors: string[] = [];
  for (const [key, v] of Object.entries(packet)) {
    const q = byKey.get(key);
    if (!q) { errors.push(`"${key}": no question has this key`); continue; }
    const where = `"${key}" (${q.label})`;
    if (q.kind === "file") {
      const files = Array.isArray(v) ? [] : [v];
      if (!files.length || !isFile(files[0])) errors.push(`${where}: takes a document, not text`);
      continue;
    }
    if (isFile(v)) { errors.push(`${where}: is a ${q.kind} question, not a document`); continue; }
    if (Array.isArray(v) && !q.multiple) { errors.push(`${where}: takes one answer, got ${v.length}`); continue; }
    if (q.kind === "select" || q.kind === "choice") {
      for (const x of Array.isArray(v) ? v : [v])
        if (!q.options?.includes(x))
          errors.push(`${where}: "${x}" is not one of the options: ${JSON.stringify(q.options ?? [])}`);
    }
  }
  return errors;
}

/** Required questions that the packet does not answer and that would be shown. */
export function unprepared(questions: Question[], packet: Packet): string[] {
  const byKey = new Map(questions.map((q) => [q.key, q]));
  const empty = (v: Value | undefined) => v === undefined || v === "" || (Array.isArray(v) && !v.length);
  return questions.filter((q) => q.required && empty(packet[q.key]) && shown(q, packet, byKey)).map((q) => q.key);
}
