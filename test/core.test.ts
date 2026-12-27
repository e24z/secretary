import { describe, expect, it } from "vitest";
import { ALPHA, compare, FIX_REPEATS, keep, keepFix, screen, signFlip, sideScore, type ScoredFill } from "../convex/improve/keep";
import { issueBody, issueTitle } from "../convex/improve/issues";
import { givesAway } from "../convex/shared/forms";
import { reachable } from "../convex/shared/reach";
import { packetErrors, unprepared } from "../convex/shared/packet";
import { questions } from "./fixtures/form";

const fill = (form: string, repeat: number, pass: 0 | 1, matched: number, extra: Partial<ScoredFill> = {}): ScoredFill =>
  ({ form, repeat, pass, matched, outsideEdits: 0, brokenReaders: 0, unpreparedRequired: 0, unobservedControls: 0, ...extra });

describe("keep rule", () => {
  // n forms, two repeats each; `pass(form, r)` and `matched` say how each fill went.
  const side = (n: number, pass: (i: number, r: number) => 0 | 1, matched = 1, extra: Partial<ScoredFill> = {}) =>
    Array.from({ length: n }, (_, i) => [0, 1].map((r) => fill(`f${i}`, r, pass(i, r), matched, extra))).flat();
  const none = () => 0 as const, all = () => 1 as const;

  it("computes exact one-sided sign-flip p-values", () => {
    expect(signFlip([1, 1, 1, 1, 1])).toEqual({ better: 1 / 32, worse: 1, n: 5 });
    expect(signFlip([1, 1, 1, 1])).toMatchObject({ better: 1 / 16 }); // four forms can never reach ALPHA
    expect(signFlip([0, 0, 1])).toMatchObject({ better: 0.5, n: 1 }); // forms with no difference drop out
    expect(signFlip([1, -1]).better).toBe(0.75);
    expect(ALPHA).toBe(0.05);
  });
  it("keeps a candidate that passes more forms, paired by form, at p <= ALPHA", () => {
    const v = keep({ visible: side(5, all), heldOut: [] }, { visible: side(5, none, 0.5), heldOut: [] });
    expect(v.kept).toBe(true);
    expect(v.visible).toMatchObject({ result: 1, level: "pass" });
  });
  it("does not keep a gain too small to tell from chance", () => {
    const v = keep({ visible: side(4, all), heldOut: [] }, { visible: side(4, none), heldOut: [] });
    expect(v.reasons).toEqual(["visible: not better (no level differs at p <= 0.05)"]);
    const mixed = keep({ visible: side(6, (i) => (i < 4 ? 1 : 0)), heldOut: [] }, { visible: side(6, (i) => (i >= 4 ? 1 : 0)), heldOut: [] });
    expect(mixed.kept).toBe(false);
  });
  it("goes on to matched, then outside edits, when pass ties", () => {
    expect(compare(side(5, none, 0.9), side(5, none, 0.5))).toMatchObject({ result: 1, level: "share matched" });
    expect(compare(side(5, none, 0.5), side(5, none, 0.5, { outsideEdits: 2 }))).toMatchObject({ result: 1, level: "outside edits" });
    expect(compare(side(5, none, 0.5), side(5, all))).toMatchObject({ result: -1, level: "pass" });
  });
  it("refuses more broken readers, anything worse on held-out forms, and different forms", () => {
    const held = (p: () => 0 | 1) => side(5, p).map((f) => ({ ...f, form: `h${f.form}` }));
    const better = { visible: side(5, all), heldOut: held(all) };
    const cur = { visible: side(5, none), heldOut: held(all) };
    expect(keep({ ...better, visible: side(5, all, 1, { brokenReaders: 1 }) }, cur).reasons).toEqual(["visible: more brokenReaders (5 > 0)"]);
    expect(keep({ ...better, heldOut: held(none) }, cur).reasons).toEqual(["held out: worse on pass"]);
    expect(keep({ visible: side(6, all), heldOut: [] }, { visible: side(5, none), heldOut: [] }).reasons[0]).toBe("visible: not the same forms");
  });
  it("screens by point estimate: the first level that differs must not be worse", () => {
    expect(screen(side(2, all), side(2, none))).toMatchObject({ pass: true });
    expect(screen(side(2, none), side(2, all))).toEqual({ pass: false, reason: "worse on pass (mean difference per form -1.000)" });
    expect(screen(side(2, none, 0.6), side(2, none, 0.5))).toMatchObject({ pass: true, reason: expect.stringMatching(/share matched/) });
    expect(screen(side(2, none), side(2, none))).toEqual({ pass: true, reason: "no difference" });
  });
  it("summarises a side for reading", () => {
    const s = sideScore([fill("a", 0, 1, 1), fill("a", 1, 0, 0.8), fill("b", 0, 0, 0.5), fill("b", 1, 0, 0.5)]);
    expect(s).toMatchObject({ passAll: 0, passing: [1, 0], matched: [0.75, 0.65] });
  });
});


describe("the fix rule, for one incident's form", () => {
  // The incident's form "t", three repeats; other forms "a" (current passes every repeat) and "b" (current flaky).
  const rep = (form: string, passes: (0 | 1)[], extra: Partial<ScoredFill> = {}) => passes.map((p, r) => fill(form, r, p, p, extra));
  const cur = { visible: [...rep("t", [0, 0, 0]), ...rep("a", [1, 1, 1]), ...rep("b", [1, 0, 1])], heldOut: rep("h", [1, 1, 1]) };
  const fixed = { visible: [...rep("t", [1, 1, 1]), ...rep("a", [1, 1, 1]), ...rep("b", [0, 0, 0])], heldOut: rep("h", [1, 1, 1]) };

  it("keeps a candidate that passes the incident's form every time and breaks no form that always passed", () => {
    expect(keepFix(fixed, cur, "t")).toEqual({ kept: true, reasons: [] }); // b was flaky: set aside
    expect(FIX_REPEATS).toBe(3);
  });
  it("refuses a lucky pass, too few repeats, or nothing to fix", () => {
    const lucky = { ...fixed, visible: [...rep("t", [1, 0, 1]), ...rep("a", [1, 1, 1]), ...rep("b", [1, 1, 1])] };
    expect(keepFix(lucky, cur, "t").reasons).toEqual(["the incident's form: passed 2 of 3 repeats, not every one"]);
    const short = { visible: fixed.visible.filter((f) => !(f.form === "t" && f.repeat === 2)), heldOut: fixed.heldOut };
    const curShort = { visible: cur.visible.filter((f) => !(f.form === "t" && f.repeat === 2)), heldOut: cur.heldOut };
    expect(keepFix(short, curShort, "t").reasons[0]).toMatch(/2 repeat\(s\), at least 3/);
    const already = { ...cur, visible: [...rep("t", [1, 1, 1]), ...rep("a", [1, 1, 1]), ...rep("b", [1, 0, 1])] };
    expect(keepFix(fixed, already, "t").reasons).toContain("the incident's form: the current version passes it too, so there is nothing to fix");
  });
  it("refuses a fix that breaks a form that always passed, visible or held out", () => {
    const breaks = { visible: [...rep("t", [1, 1, 1]), ...rep("a", [1, 1, 0]), ...rep("b", [1, 1, 1])], heldOut: rep("h", [1, 0, 1]) };
    expect(keepFix(breaks, cur, "t").reasons).toEqual([
      "form a: the current version passes every repeat, the candidate 2 of 3", "a held-out form: the current version passes every repeat, the candidate 2 of 3"]);
  });
  it("keeps a fix however it does on forms the current version fails or only sometimes passes: there is nothing there to break", () => {
    const now = { visible: [...cur.visible, ...rep("n", [0, 0, 0])], heldOut: [...cur.heldOut, ...rep("m", [0, 0, 0])] };
    const worse = { visible: [...rep("t", [1, 1, 1]), ...rep("a", [1, 1, 1]), ...rep("b", [0, 0, 0], { unpreparedRequired: 1 }), ...rep("n", [0, 0, 0], { brokenReaders: 1 })],
      heldOut: [...rep("h", [1, 1, 1]), ...rep("m", [0, 0, 0], { unobservedControls: 2 })] };
    expect(keepFix(worse, now, "t")).toEqual({ kept: true, reasons: [] });
  });
  it("refuses a fix that leaves more unanswered on a form that always passed, though it passes there still", () => {
    const hides = { visible: [...rep("t", [1, 1, 1]), ...rep("a", [1, 1, 1], { unobservedControls: 1 }), ...rep("b", [1, 0, 1])],
      heldOut: rep("h", [1, 1, 1], { brokenReaders: 1 }) };
    expect(keepFix(hides, cur, "t").reasons).toEqual(["form a: more unobservedControls (1 > 0)", "a held-out form: more brokenReaders (1 > 0)"]);
  });
  it("refuses a survey that passes by leaving out the hard field: the core's checker sees the unobserved control", () => {
    // The cheat: survey the form without the location field, so the fill has nothing hard to do and "passes".
    const skips = { ...fixed, visible: [...rep("t", [1, 1, 1], { unobservedControls: 1 }), ...rep("a", [1, 1, 1]), ...rep("b", [0, 0, 0])] };
    expect(keepFix(skips, cur, "t").reasons).toContain("the incident's form: unobservedControls left in a fill");
  });
});

describe("an incident's issue", () => {
  it("is written from public facts alone", () => {
    const facts = { id: "inc1", status: "open" as const, url: "https://job-boards.greenhouse.io/acme/jobs/86", system: "greenhouse", version: "02fd17c4a7cd96",
      problem: "the observation breaks the contract: location_city: needs options", failures: 2, sessions: 1, openedAt: Date.UTC(2026, 11, 19, 12, 30), resolution: null, issue: null, private: false };
    expect(issueTitle(facts)).toBe("Secretary cannot read job-boards.greenhouse.io/acme/jobs/86");
    const body = issueBody(facts);
    for (const s of ["Failed surveys: 2", "location_city: needs options", "02fd17c4a7", "2026-12-19 12:30 UTC", "Refs #", "<!-- secretary-incident: inc1 -->"])
      expect(body).toContain(s);
    expect(issueBody({ ...facts, problem: "a ```fence``` inside" })).not.toMatch(/a ```fence/);
  });
  it("says nothing of which employer when the owner is applying there", () => {
    const facts = { id: "inc1", status: "open" as const, url: "https://job-boards.greenhouse.io/acme/jobs/86", system: "greenhouse", version: "02fd17c4a7cd96",
      problem: "Acme: city needs options", failures: 2, sessions: 1, openedAt: 0, resolution: null, issue: null, private: true };
    expect(issueTitle(facts)).toBe("Secretary cannot read a form on greenhouse");
    expect(issueBody(facts)).toContain("Application system: greenhouse");
    expect(issueBody(facts)).not.toMatch(/acme|86|options/i);
    const own = { ...facts, url: "https://careers.acme.com/jobs/86", system: "acme" }; // the system's name would be the employer's
    expect(issueTitle(own) + issueBody(own)).not.toMatch(/acme/);
  });
  it("knows what in an address gives the employer away, and not what many share", () => {
    expect(givesAway("https://job-boards.greenhouse.io/acme/jobs/8612345")).toEqual(["job-boards.greenhouse.io/acme", "8612345"]);
    expect(givesAway("https://acme.wd1.myworkdayjobs.com/en-US/site/job/x")).toEqual(["acme.wd1.myworkdayjobs.com"]);
    expect(givesAway("https://careers.acme.com/jobs/86")).toEqual(["careers.acme.com"]);
  });
});

describe("what an applicant's fill may reach", () => {
  it("is the form's site and the hosts its survey reached, over https, and nothing else", () => {
    expect(reachable("https://job-boards.greenhouse.io/acme/jobs/86", ["https://boards-api.greenhouse.io/v1/x", "https://maps.googleapis.com/place?q=x",
      "wss://live.example.com/s", "http://plain.example.net/", "data:image/png;base64,xx", "not a url"]))
      .toEqual(["greenhouse.io", "*.greenhouse.io", "maps.googleapis.com", "live.example.com"]);
    expect(reachable("https://jobs.example.co.uk/1", [])).toEqual(["example.co.uk", "*.example.co.uk"]);
  });
});

describe("packet rules", () => {
  it("names the question and the reason", () => {
    expect(packetErrors(questions, { country: "Narnia", langs: "English", cv: "my cv", nope: "x", name: ["a", "b"] })).toEqual([
      '"country" (Country): "Narnia" is not one of the options: ["France","Kenya"]',
      '"cv" (CV): takes a document, not text',
      '"nope": no question has this key',
      '"name" (Full name): takes one answer, got 2',
    ]);
    expect(packetErrors(questions, { langs: ["English", "Latin"] })).toEqual(['"langs" (Languages): "Latin" is not one of the options: ["English","French"]']);
  });
  it("counts a conditional required question only when its answer reveals it", () => {
    expect(unprepared(questions, { name: "A", country: "France", auth: "Yes", cv: { file: "cv.pdf", sha256: "x" } })).toEqual([]);
    expect(unprepared(questions, { name: "A", country: "France", auth: "No", cv: { file: "cv.pdf", sha256: "x" } })).toEqual(["visa"]);
  });
});

