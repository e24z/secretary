// The one rule that decides what is kept. Pure code; Convex runs it when an evaluation ends.
//
// The test, exactly. Both sides ran the same forms the same number of times, at the same time, on the same test data,
// so the evidence is paired by form. For each form f and a metric, d_f = candidate's mean over repeats - current's.
// Levels, in order:
//   1. pass (share of repeats passing)   2. share matched   3. outside edits (fewer is better: d_f is negated)
// At each level, an exact sign-flip test on the d_f (forms with d_f = 0 drop out): under "no difference" each
// nonzero d_f is as likely to be +|d_f| as -|d_f|, so the one-sided p-value of "better" is the share of the 2^n sign
// assignments whose sum is at least the observed sum (and of "worse", at most). Above 20 nonzero forms the 2^n
// assignments are sampled (200,000, seeded). If p(better) <= ALPHA the candidate is better; if p(worse) <= ALPHA it is
// worse; otherwise the level is a tie and the next level decides. With ALPHA = 0.05 a candidate needs at least 5
// forms that differ, all in its favour, to be better: that is why the full stage runs on every open visible form.
//
// The candidate is kept only if, on the visible forms, it is better; on the held-out forms it is not worse by the same
// test; and on both it leaves no more broken readers, unobserved controls or unprepared required questions (per
// repeat, averaged).
//
// The fix rule (keepFix), for an evaluation a research session asked for on an incident: one form applicants are
// waiting on, which the core chose, not the researcher. A statistical test cannot fit one form, so the rule is exact:
// on that form the candidate passes every repeat (at least FIX_REPEATS) where the current version does not, and its
// fills there leave nothing the core's checker sees unanswered (no unobserved controls, broken readers or unprepared
// required questions); on every other form, visible or held out, a form the current version passed on every repeat
// the candidate passes on every repeat too (a form the current version only sometimes passes is set aside as flaky);
// and the guards above hold on both parts.
//
// Stages: a candidate first runs on the few forms the researcher chose (the screen). It goes on to the full stage
// only if it is not worse there by point estimate: at the first level where the mean d_f is not 0, it is above 0.
import type { FillScore } from "../shared/types";

export interface ScoredFill extends FillScore { form: string; repeat: number }

export const ALPHA = 0.05;
export const FIX_REPEATS = 3;

export interface SideScore {
  forms: string[];
  repeats: number;
  passAll: number; // forms passing on every repeat
  passing: number[]; // per repeat
  matched: number[]; // per repeat, mean over forms
  outsideEdits: number[]; // per repeat
  brokenReaders: number; // per repeat, averaged; the same for the two below
  unobservedControls: number;
  unpreparedRequired: number;
}

const EPS = 1e-9;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(xs.length, 1);

/** A summary of one side, for people and the researcher to read; the decision is made on pairs (compare). */
export function sideScore(fills: ScoredFill[]): SideScore {
  const forms = [...new Set(fills.map((f) => f.form))].sort();
  const repeats = [...new Set(fills.map((f) => f.repeat))].sort((a, b) => a - b);
  const each = (pick: (fs: ScoredFill[]) => number) => repeats.map((r) => pick(fills.filter((f) => f.repeat === r)));
  const sum = (k: keyof FillScore) => (fs: ScoredFill[]) => fs.reduce((t, f) => t + f[k], 0);
  return {
    forms, repeats: repeats.length,
    passAll: forms.filter((form) => fills.filter((f) => f.form === form).every((f) => f.pass === 1)).length,
    passing: each(sum("pass")),
    matched: each((fs) => mean(fs.map((f) => f.matched))),
    outsideEdits: each(sum("outsideEdits")),
    brokenReaders: mean(each(sum("brokenReaders"))),
    unobservedControls: mean(each(sum("unobservedControls"))),
    unpreparedRequired: mean(each(sum("unpreparedRequired"))),
  };
}

const LEVELS: { name: string; of: (f: ScoredFill) => number }[] = [
  { name: "pass", of: (f) => f.pass },
  { name: "share matched", of: (f) => f.matched },
  { name: "outside edits", of: (f) => -f.outsideEdits },
];

/** Per form, candidate minus current, of a metric's mean over repeats. */
export function pairedDiffs(cand: ScoredFill[], cur: ScoredFill[], of: (f: ScoredFill) => number): number[] {
  const forms = [...new Set([...cand, ...cur].map((f) => f.form))].sort();
  const m = (fs: ScoredFill[], form: string) => mean(fs.filter((f) => f.form === form).map(of));
  return forms.map((form) => m(cand, form) - m(cur, form));
}

/** Exact (or, above 20 nonzero differences, sampled) one-sided sign-flip p-values: of "better" and of "worse". */
export function signFlip(ds: number[]): { better: number; worse: number; n: number } {
  const xs = ds.filter((d) => Math.abs(d) > EPS).map(Math.abs);
  const n = xs.length;
  if (!n) return { better: 1, worse: 1, n };
  const observed = ds.reduce((a, b) => a + b, 0);
  let atLeast = 0, atMost = 0, total = 0;
  const count = (s: number) => { total++; if (s >= observed - EPS) atLeast++; if (s <= observed + EPS) atMost++; };
  if (n <= 20) {
    for (let mask = 0; mask < 1 << n; mask++) {
      let s = 0;
      for (let i = 0; i < n; i++) s += mask & (1 << i) ? xs[i] : -xs[i];
      count(s);
    }
  } else {
    let seed = 12345;
    const rand = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
    for (let k = 0; k < 200_000; k++) count(xs.reduce((s, x) => s + (rand() < 0.5 ? x : -x), 0));
  }
  return { better: atLeast / total, worse: atMost / total, n };
}

export interface Comparison { result: -1 | 0 | 1; level: string; tests: { level: string; better: number; worse: number; n: number; meanDiff: number }[] }

/** 1 if the candidate is better at ALPHA, -1 if worse, 0 if neither, at the first level that decides. */
export function compare(cand: ScoredFill[], cur: ScoredFill[]): Comparison {
  const tests: Comparison["tests"] = [];
  for (const { name, of } of LEVELS) {
    const ds = pairedDiffs(cand, cur, of);
    const p = signFlip(ds);
    tests.push({ level: name, ...p, meanDiff: mean(ds) });
    if (p.better <= ALPHA) return { result: 1, level: name, tests };
    if (p.worse <= ALPHA) return { result: -1, level: name, tests };
  }
  return { result: 0, level: `no level differs at p <= ${ALPHA}`, tests };
}

/** The screen: not worse by point estimate, at the first level whose mean difference is not 0. */
export function screen(cand: ScoredFill[], cur: ScoredFill[]): { pass: boolean; reason: string } {
  for (const { name, of } of LEVELS) {
    const d = mean(pairedDiffs(cand, cur, of));
    if (Math.abs(d) > EPS) return { pass: d > 0, reason: `${d > 0 ? "better" : "worse"} on ${name} (mean difference per form ${d.toFixed(3)})` };
  }
  return { pass: true, reason: "no difference" };
}

const guards = ["brokenReaders", "unobservedControls", "unpreparedRequired"] as const;

export interface Verdict { kept: boolean; reasons: string[] }
type Sides = { visible: ScoredFill[]; heldOut: ScoredFill[] };

export function keep(cand: Sides, cur: Sides): Verdict & { visible: Comparison; heldOut: Comparison } {
  const reasons: string[] = [];
  const forms = (fs: ScoredFill[]) => [...new Set(fs.map((f) => f.form))].sort().join();
  for (const part of ["visible", "heldOut"] as const)
    if (forms(cand[part]) !== forms(cur[part])) reasons.push(`${part}: not the same forms`);
  if (!cur.visible.length) reasons.push("visible: no forms");
  const visible = compare(cand.visible, cur.visible);
  if (visible.result <= 0) reasons.push(visible.result < 0 ? `visible: worse on ${visible.level}` : `visible: not better (${visible.level})`);
  const heldOut = compare(cand.heldOut, cur.heldOut);
  if (heldOut.result < 0) reasons.push(`held out: worse on ${heldOut.level}`);
  for (const part of ["visible", "heldOut"] as const) {
    const a = sideScore(cand[part]), b = sideScore(cur[part]);
    for (const g of guards) if (a[g] > b[g] + EPS) reasons.push(`${part}: more ${g} (${a[g]} > ${b[g]})`);
  }
  return { kept: reasons.length === 0, reasons, visible, heldOut };
}

/** The fix rule: see the top of this file. `target` is the incident's form. */
export function keepFix(cand: Sides, cur: Sides, target: string): Verdict {
  const reasons: string[] = [];
  const forms = (fs: ScoredFill[]) => [...new Set(fs.map((f) => f.form))].sort();
  for (const part of ["visible", "heldOut"] as const)
    if (forms(cand[part]).join() !== forms(cur[part]).join()) reasons.push(`${part}: not the same forms`);
  const on = (fs: ScoredFill[], form: string) => fs.filter((f) => f.form === form);
  const everyRepeat = (fs: ScoredFill[]) => fs.length > 0 && fs.every((f) => f.pass === 1);
  const all = (s: Sides) => [...s.visible, ...s.heldOut];
  const c = on(all(cand), target), k = on(all(cur), target);
  if (c.length < FIX_REPEATS) reasons.push(`the incident's form: ${c.length} repeat(s), at least ${FIX_REPEATS} needed`);
  else if (!everyRepeat(c)) reasons.push(`the incident's form: passed ${c.filter((f) => f.pass === 1).length} of ${c.length} repeats, not every one`);
  if (everyRepeat(k)) reasons.push("the incident's form: the current version passes it too, so there is nothing to fix");
  for (const g of guards) if (c.some((f) => f[g] > 0)) reasons.push(`the incident's form: ${g} left in a fill`);
  for (const part of ["visible", "heldOut"] as const)
    for (const form of forms(cur[part])) {
      if (form === target || !everyRepeat(on(cur[part], form))) continue;
      const mine = on(cand[part], form);
      if (!everyRepeat(mine)) reasons.push(`${part === "visible" ? `form ${form}` : "a held-out form"}: the current version passes every repeat, the candidate ${mine.filter((f) => f.pass === 1).length} of ${mine.length}`);
    }
  for (const part of ["visible", "heldOut"] as const) {
    const a = sideScore(cand[part]), b = sideScore(cur[part]);
    for (const g of guards) if (a[g] > b[g] + EPS) reasons.push(`${part}: more ${g} (${a[g]} > ${b[g]})`);
  }
  return { kept: reasons.length === 0, reasons };
}
