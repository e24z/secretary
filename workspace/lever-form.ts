import type { Locator, Page } from "playwright-core";
import { fillLeverLocation, leverLocationForFill } from "./lever";
import { readFiles, runReader, type Question } from "./readers";

const formSelector = "form#application-form";
const timeout = 4_000;
const n = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
const resume = "#resume-upload-input";

type Action = { question: Question; identity: string; apply: () => Promise<void> };
type Handover = { unfilled: { key: string; reason: string }[]; closed: string };

/** Navigate only to the Apply link for this very posting. */
async function application(page: Page) {
  const form = page.locator(formSelector);
  if (await form.count() === 1) return form;
  const listing = new URL(page.url());
  const path = `${listing.pathname.replace(/\/$/, "")}/apply`;
  const apply = await page.locator('a[href*="/apply"]').evaluateAll((links, { origin, path }) => {
    return links.map(link => new URL((link as HTMLAnchorElement).href)).find(url => url.origin === origin && url.pathname === path)?.href;
  }, { origin: listing.origin, path });
  if (!apply) return null;
  await page.goto(apply, { waitUntil: "domcontentloaded", timeout: 15_000 });
  return await form.count() === 1 ? form : null;
}

async function plan(form: Locator, question: Question, answer: unknown, file: string | undefined): Promise<Action | null> {
  if (question.frame || question.revealedBy?.key) return null;
  const field = form.locator(question.locator);
  const controls = await field.evaluateAll(els => els.map(raw => {
    if (!(raw instanceof HTMLInputElement || raw instanceof HTMLSelectElement || raw instanceof HTMLTextAreaElement) ||
        !raw.name || raw.matches(":disabled, [readonly]")) return null;
    const labels = raw.labels ? [...raw.labels].map(label => label.textContent?.trim() ?? "") : [];
    return { identity: raw.name, type: raw.type, id: raw.id, value: raw.value, visible: !!raw.getClientRects().length,
      labels, groupSize: Array.from(raw.form?.elements ?? []).filter(el => el.getAttribute("name") === raw.name).length,
      options: raw instanceof HTMLSelectElement ? [...raw.options].map(o => ({ label: o.label, index: o.index, disabled: o.matches(":disabled") })) : [] };
  }));
  const first = controls[0];
  if (!first || controls.some(el => !el || el.identity !== first.identity || el.type !== first.type) || first.groupSize !== controls.length) return null;
  const action = (apply: Action["apply"]) => ({ question, identity: first.identity, apply });
  if (question.kind === "file") {
    if (controls.length !== 1 || first.type !== "file" || first.id !== resume.slice(1) || !file ||
        !answer || typeof answer !== "object" || !("sha256" in answer)) return null;
    return action(async () => {
      await field.setInputFiles(file, { timeout });
      await form.locator(".resume-upload-working").waitFor({ state: "hidden", timeout: 15_000 });
      if (!(await readFiles(field)).some(stored => stored.sha256 === answer.sha256)) throw new Error("Attachment did not remain on the form.");
    });
  }
  if (controls.some(el => !el?.visible) || first.id === "location-input") return null;
  if (question.kind === "text" && controls.length === 1 && typeof answer === "string" &&
      ["text", "textarea", "email", "tel", "url"].includes(first.type)) {
    return action(() => field.fill(answer, { timeout }));
  }
  if (question.kind === "select" && controls.length === 1 && first.type === "select-one" && typeof answer === "string" &&
      question.options?.some(option => n(option) === n(answer))) {
    const matches = first.options.filter(o => !o.disabled && n(o.label) === n(answer));
    if (matches.length !== 1) return null;
    return action(async () => { await field.selectOption({ index: matches[0].index }, { timeout }); });
  }
  if (question.kind !== "choice" || !["radio", "checkbox"].includes(first.type)) return null;
  const values = question.multiple ? answer : answer === "" ? [] : [answer];
  if (!Array.isArray(values) || values.some(v => typeof v !== "string" || !question.options?.some(o => n(o) === n(v))) ||
      (first.type === "radio" && values.length !== 1) || (!question.multiple && first.type === "checkbox" && controls.length !== 1)) return null;
  const indices = new Set<number>();
  for (const value of values) {
    const matches = controls.flatMap((el, i) => el && [el.value, ...el.labels].some(label => n(label) === n(value)) ? [i] : []);
    if (matches.length !== 1) return null;
    indices.add(matches[0]);
  }
  return action(async () => {
    for (let i = 0; i < controls.length; i++) {
      if (first.type === "checkbox" || indices.has(i)) await field.nth(i).setChecked(indices.has(i), { timeout });
    }
  });
}

function matches(got: unknown, answer: unknown) {
  const list = (v: unknown) => (Array.isArray(v) ? v : [v]).filter(x => x !== "");
  const a = list(got), b = list(answer);
  return a.every(x => typeof x === "string") && b.every(x => typeof x === "string") &&
    JSON.stringify(a.map(n).sort()) === JSON.stringify(b.map(n).sort());
}

/** A no-agent path for the flat Lever layout when every supplied answer maps to a known control.
 * An unfamiliar layout or unsupported answer falls back before any answers are written. */
export async function fillLeverForm(page: Page, questions: Question[], packet: Record<string, unknown>,
  files: Record<string, string>): Promise<Handover | null> {
  const location = leverLocationForFill(questions);
  const answer = location && packet[location.key];
  if (!location || typeof answer !== "string") return null;
  const actions: Action[] = [];
  const names = new Set<string>(["location"]);
  try {
    const form = await application(page);
    if (!form || !await form.locator(location.locator).isVisible() || await form.locator("#selected-location").count() !== 1) return null;
    for (const [key, value] of Object.entries(packet)) {
      if (key === location.key) continue;
      const q = questions.find(q => q.key === key);
      const a = q && await plan(form, q, value, files[key]);
      if (!a || names.has(a.identity)) return null;
      names.add(a.identity);
      actions.push(a);
    }
    const deny = page.locator('[aria-label="cookieconsent"] .cc-deny:visible');
    if (await deny.count() === 1) await deny.click({ timeout });
  } catch { return null; }

  // Lever can populate contact details from the résumé. Apply supplied answers after that finishes.
  actions.sort((a, b) => Number(b.question.kind === "file") - Number(a.question.kind === "file"));
  const unfilled: Handover["unfilled"] = [];
  for (const { question, apply } of actions) {
    try {
      await apply();
    } catch {
      unfilled.push({ key: question.key, reason: "The application field could not be filled." });
    }
  }
  const reason = await fillLeverLocation(page, location, answer);
  if (reason) unfilled.push({ key: location.key, reason });
  for (const { question } of actions) {
    if (question.kind === "file" || unfilled.some(item => item.key === question.key)) continue;
    const read = await runReader(page, question);
    if (!read.ok || !matches(read.value, packet[question.key])) unfilled.push({ key: question.key, reason: "The application did not retain this answer." });
  }
  return { unfilled, closed: "" };
}
