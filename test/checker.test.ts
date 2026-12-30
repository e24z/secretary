import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { check, runReaders } from "../src/checker";
import { questions } from "./fixtures/form";
import type { Packet } from "../convex/shared/types";

const html = readFileSync(new URL("./fixtures/form.html", import.meta.url), "utf8");
const cv = Buffer.from("%PDF-1.4 pretend CV of Ada Example");
const sha = createHash("sha256").update(cv).digest("hex");
const packet: Packet = { name: "Ada Example", country: "Kenya", auth: "No", visa: "Tier 2", langs: ["French", "English"], cv: { file: "cv.pdf", sha256: sha } };

let browser: Browser;
let page: Page;
beforeAll(async () => { browser = await chromium.launch({ channel: "chrome", headless: true }); });
afterAll(async () => { await browser?.close(); });

async function fresh() {
  page = await browser.newPage();
  await page.setContent(html);
  return runReaders(page, questions);
}
async function fillAll() {
  await page.fill("#name", "Ada Example");
  await page.selectOption("#country", "Kenya");
  await page.check("#auth input[value=no]");
  await page.fill("#visa", "Tier 2");
  await page.check("#langs input[value=en]");
  await page.check("#langs input[value=fr]");
  await page.setInputFiles("#cv", { name: "cv.pdf", mimeType: "application/pdf", buffer: cv });
}

describe("checker on a local page", () => {
  it("sees the untouched form: conditional not shown, nothing broken", async () => {
    const before = await fresh();
    expect(before.visa).toEqual({ ok: true, value: null });
    expect(before.name).toEqual({ ok: true, value: "" });
    expect(before.cv).toEqual({ ok: true, value: [] });
  });

  it("passes a correct fill, and counts the uncovered newsletter box", async () => {
    const before = await fresh();
    await fillAll();
    const r = await check(page, questions, packet, before);
    expect(r.statuses).toMatchObject({ name: "match", country: "match", auth: "match", visa: "match", langs: "match", cv: "match" });
    expect(r).toMatchObject({ pass: 1, matched: 1, outsideEdits: 0, brokenReaders: 0, unpreparedRequired: 0, unobservedControls: 1 });
  });

  it("flags mismatches, wrong file bytes, outside edits and broken readers", async () => {
    const before = await fresh();
    await fillAll();
    await page.fill("#name", "Ada Exampel");
    await page.setInputFiles("#cv", { name: "cv.pdf", mimeType: "application/pdf", buffer: Buffer.from("other bytes") });
    const small: Packet = { name: "Ada Example", cv: packet.cv };
    const broken = questions.map((q) => (q.key === "country" ? { ...q, reader: "return page.locator('#nope').inputValue({ timeout: 200 });" } : q));
    const r = await check(page, broken, small, before);
    expect(r.statuses).toMatchObject({ name: "mismatch", cv: "mismatch", country: "broken", auth: "changed", visa: "unchanged", langs: "changed" });
    expect(r).toMatchObject({ pass: 0, matched: 0, outsideEdits: 2, brokenReaders: 1, unpreparedRequired: 2 });
  });

  it("reports a packet answer to a hidden conditional question as not shown", async () => {
    const before = await fresh();
    await page.fill("#name", "Ada Example");
    const r = await check(page, questions, { name: "Ada Example", visa: "Tier 2" }, before);
    expect(r.statuses.visa).toBe("not_shown");
    expect(r.statuses.cv).toBe("unchanged"); // an untouched file input outside the packet is not an edit
    expect(r.outsideEdits).toBe(0);
    expect(r.matched).toBe(0.5);
  });

  it("counts a reader that returns the packet's value without reading the page as broken", async () => {
    const cheat = questions.map((q) => (q.key === "name" ? { ...q, reader: "return 'Ada Example';" } : q));
    await fresh();
    const before = await runReaders(page, cheat);
    await fillAll();
    const r = await check(page, cheat, packet, before);
    expect(r.statuses.name).toBe("broken");
    expect(r).toMatchObject({ pass: 0, brokenReaders: 1 });
  });

  it("counts a reader that finds nothing as broken when its condition was left blank", async () => {
    const blind = questions.map((q) => (q.key === "name" ? { ...q, revealedBy: { key: "", values: [] }, reader: "return null;" } : q));
    await fresh();
    const before = await runReaders(page, blind);
    await fillAll();
    expect((await check(page, blind, packet, before)).statuses.name).toBe("broken");
  });

  it("scores an honest reader whose untouched form already shows the packet's value (a default) like any other", async () => {
    await fresh();
    await page.selectOption("#country", "Kenya"); // as if the form preselected it
    const before = await runReaders(page, questions);
    expect(before.country).toEqual({ ok: true, value: "Kenya" });
    await fillAll();
    const contexts = browser.contexts();
    const tabs = page.context().pages();
    const r = await check(page, questions, packet, before);
    expect(browser.contexts()).toEqual(contexts);
    expect(page.context().pages()).toEqual(tabs);
    expect(await page.locator("#country").inputValue()).toBe("Kenya");
    expect(r.statuses.country).toBe("match");
    expect(r).toMatchObject({ pass: 1, brokenReaders: 0 });
    // The default left as it was, but the filler picked something else: a mismatch, not a broken reader.
    await page.selectOption("#country", { index: 0 });
    expect((await check(page, questions, packet, before)).statuses.country).toBe("mismatch");
  });

  it("still flags a literal answer in a reader scoped to an iframe", async () => {
    await fresh();
    await page.evaluate(() => {
      const frame = document.createElement("iframe");
      frame.srcdoc = '<input id="city" value="Glasgow">';
      document.body.append(frame);
    });
    await page.frameLocator("iframe").locator("#city").waitFor();
    const framed = { key: "city", label: "City", kind: "text" as const, required: true,
      frame: "about:srcdoc", locator: "#city", reader: "page.page(); return 'Glasgow';" };
    const before = await runReaders(page, [framed]);
    const r = await check(page, [framed], { city: "Glasgow" }, before);
    expect(r.statuses.city).toBe("broken");
    expect(await page.frameLocator("iframe").locator("#city").inputValue()).toBe("Glasgow");
  });
});
