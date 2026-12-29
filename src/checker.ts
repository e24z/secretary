// The checker. Plain code that runs the observation's readers and compares with the packet.
// A reader is async Playwright code with `page` and `readFiles` in scope; it returns "" or [] when empty and null when
// its question is not shown (null on a question nothing reveals is a broken reader). Answers compare with whitespace
// collapsed and case ignored, lists as sets, files by the sha256 of their bytes. A question outside the packet that
// was hidden or empty at the start counts as unchanged.
// A reader that already returns the packet's value on the untouched form is either reading a real default (a
// preselected country, an initial 0) or returning a constant without reading the page. Probe the reader once more on
// a blank page: the same value there is evidence of a constant; failure or a different value allows ordinary scoring.
// This heuristic catches unconditional constants, but a reader that recognizes the form can still return a constant.
import { createHash } from "node:crypto";
import type { Frame, Locator, Page } from "playwright-core";
import type { CheckResult, Packet, Question, Status, Value } from "../convex/shared/types";
import { unprepared } from "../convex/shared/packet";

export type Read = { ok: true; value: Value | null } | { ok: false; error: string };
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

/** Helper given to readers: name and sha256 of every file held by the matched file inputs. */
export async function readFiles(loc: Locator): Promise<{ name: string; sha256: string }[]> {
  if ((await loc.count()) === 0) throw new Error("no file input matched");
  const all = await loc.evaluateAll(async (els) => {
    const out: { name: string; bytes: number[] }[] = [];
    for (const el of els as HTMLInputElement[])
      for (const f of Array.from(el.files ?? [])) out.push({ name: f.name, bytes: Array.from(new Uint8Array(await f.arrayBuffer())) });
    return out;
  });
  return all.map((f) => ({ name: f.name, sha256: createHash("sha256").update(Buffer.from(f.bytes)).digest("hex") }));
}

export function frameFor(page: Page, q: Pick<Question, "frame">): Page | Frame {
  if (!q.frame) return page;
  const f = page.frames().find((fr) => fr.url().includes(q.frame!));
  if (!f) throw new Error(`no frame with url containing ${q.frame}`);
  return f;
}

export async function runReader(page: Page, q: Question, timeoutMs = 5000): Promise<Read> {
  try {
    const fn = new AsyncFunction("page", "readFiles", q.reader);
    const value = await Promise.race([
      fn(frameFor(page, q), readFiles),
      new Promise((_, no) => setTimeout(() => no(new Error("reader timed out")), timeoutMs)),
    ]);
    if (value === undefined) return { ok: false, error: "reader returned nothing" };
    return { ok: true, value: value as Value | null };
  } catch (e) {
    return { ok: false, error: String((e as Error).message ?? e).slice(0, 500) };
  }
}

export async function runReaders(page: Page, questions: Question[]): Promise<Record<string, Read>> {
  const out: Record<string, Read> = {};
  for (const q of questions) out[q.key] = await runReader(page, q);
  return out;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const isEmpty = (v: unknown) => v == null || v === "" || (Array.isArray(v) && v.length === 0);

/** Plain comparison of a read answer with an expected value. */
export function same(q: Question, got: unknown, want: Value): boolean {
  if (q.kind === "file") {
    // A file matches by its bytes' hash. `want` is either the packet's document or an earlier read.
    const hashes = (v: unknown) => (Array.isArray(v) ? v : v ? [v] : []).map((f) => (f as { sha256?: string })?.sha256).filter(Boolean).sort();
    if (want && typeof want === "object" && !Array.isArray(want)) return hashes(got).includes(want.sha256);
    return JSON.stringify(hashes(got)) === JSON.stringify(hashes(want));
  }
  if (isEmpty(got) && isEmpty(want)) return true;
  const list = (v: unknown) => (Array.isArray(v) ? v : [v]).map((x) => norm(String(x ?? ""))).sort();
  return JSON.stringify(list(got)) === JSON.stringify(list(want));
}

/** Whether the untouched form already showed the packet's value: the case where a constant reader could pass unseen. */
const preset = (q: Question, inPacket: boolean, want: Value | undefined, before: Read | undefined) =>
  inPacket && !!before?.ok && before.value !== null && !isEmpty(want) && same(q, before.value, want!);

export function status(q: Question, inPacket: boolean, want: Value | undefined, before: Read, after: Read, constant = false): Status {
  if (!after.ok) return "broken";
  // It returned the packet's value on the untouched form and on a blank page too: it does not read the page.
  if (constant && preset(q, inPacket, want, before)) return "broken";
  if (after.value === null) return q.revealedBy?.key ? "not_shown" : "broken";
  if (inPacket) return same(q, after.value, want!) ? "match" : "mismatch";
  // Outside the packet: hidden or unreadable at the start means there is no baseline to compare with.
  if (!before.ok || before.value === null) return "unchanged";
  return same(q, after.value, before.value as Value) ? "unchanged" : "changed";
}

/** Controls on the page (all frames) that no question's locator covers. */
export async function unobservedControls(page: Page, questions: Question[]): Promise<number> {
  const CONTROLS = 'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]),' +
    'select,textarea,[contenteditable=true],[role=combobox],[role=listbox],[role=radio],[role=checkbox],[role=textbox],[role=switch]';
  for (const q of questions) {
    try {
      await frameFor(page, q).locator(q.locator).evaluateAll((els) => {
        const w = window as unknown as { __secretaryCovered?: Set<Element> };
        w.__secretaryCovered ??= new Set();
        els.forEach((e) => w.__secretaryCovered!.add(e));
      });
    } catch { /* a missing frame or bad locator covers nothing */ }
  }
  let count = 0;
  for (const frame of page.frames()) {
    count += await frame.evaluate((sel) => {
      const covered = (window as unknown as { __secretaryCovered?: Set<Element> }).__secretaryCovered ?? new Set<Element>();
      const visible = (e: Element) => (e as HTMLInputElement).type === "file" || !!(e as HTMLElement).offsetParent || e.getClientRects().length > 0;
      const hit = (e: Element) => [...covered].some((c) => c === e || c.contains(e) || e.contains(c));
      const n = [...document.querySelectorAll(sel)].filter((e) => visible(e) && !hit(e)).length;
      delete (window as unknown as { __secretaryCovered?: unknown }).__secretaryCovered;
      return n;
    }, CONTROLS).catch(() => 0);
  }
  return count;
}

/** The readers, among those that showed the packet's value on the untouched form, that return it on a blank page too. */
export async function constantReaders(page: Page, questions: Question[], packet: Packet, before: Record<string, Read>): Promise<Set<string>> {
  const suspects = questions.filter((q) => preset(q, q.key in packet, packet[q.key], before[q.key]));
  const out = new Set<string>();
  if (!suspects.length) return out;
  // Keep the probe outside the applicant's browser context and restore the review tab afterwards.
  const browser = page.context().browser();
  if (!browser) throw new Error("the checker could not create an isolated reader probe");
  const probe = await browser.newContext({ serviceWorkers: "block" });
  try {
    await probe.route("**/*", (route) => route.abort());
    const blank = await probe.newPage();
    for (const q of suspects) {
      // Probe the reader body itself, even when the real question lives in an iframe.
      const r = await runReader(blank, { ...q, frame: q.frame ? "about:blank" : undefined }, 1500);
      if (r.ok && r.value !== null && same(q, r.value, packet[q.key])) out.add(q.key);
    }
  } finally {
    await probe.close();
    await page.bringToFront();
  }
  return out;
}

/** Score one fill from the reads before the filler started and at handover. */
export function score(questions: Question[], packet: Packet, before: Record<string, Read>, after: Record<string, Read>, unobserved: number, constants = new Set<string>()): CheckResult {
  const statuses: Record<string, Status> = {};
  for (const q of questions) statuses[q.key] = status(q, q.key in packet, packet[q.key], before[q.key], after[q.key], constants.has(q.key));
  const keys = Object.keys(packet);
  const matches = keys.filter((k) => statuses[k] === "match").length;
  const outsideEdits = questions.filter((q) => statuses[q.key] === "changed").length;
  const brokenReaders = questions.filter((q) => statuses[q.key] === "broken").length;
  return {
    statuses,
    pass: matches === keys.length && outsideEdits === 0 && brokenReaders === 0 ? 1 : 0,
    matched: keys.length ? matches / keys.length : 1,
    outsideEdits,
    brokenReaders,
    unpreparedRequired: unprepared(questions, packet).length,
    unobservedControls: unobserved,
  };
}

/** The whole check: reads at handover against the reads taken before the filler began. */
export async function check(page: Page, questions: Question[], packet: Packet, before: Record<string, Read>): Promise<CheckResult & { after: Record<string, Read> }> {
  const after = await runReaders(page, questions);
  const constants = await constantReaders(page, questions, packet, before);
  return { ...score(questions, packet, before, after, await unobservedControls(page, questions), constants), after };
}
