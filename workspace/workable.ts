import type { Locator, Page } from "playwright-core";
import { runReader, type Question } from "./readers";

const TIMEOUT = 4_000;
const PHONE = ".iti input#input_phone[type=tel]";
const ADD = 'button[type=button][data-ui="add-section"]';
const SAVE = 'button[type=button][data-ui="save-section"]';
const CANCEL = 'button[type=button][data-ui="cancel-section"]';
const EDITOR = '[data-ui="editor"]';
const CURRENT = 'input[type=checkbox][name="current"]';
const MONTH_YEAR = /^(0[1-9]|1[0-2])\/\d{4}$/;
const INTERNATIONAL = /^\+[1-9]\d{6,14}$/;

export const isWorkableJobBoard = (url: string) => new URL(url).hostname === "apply.workable.com";

/** Workable opens on the overview. Navigate only to the same posting's application tab. */
export async function openWorkableApplication(page: Page): Promise<boolean> {
  const url = new URL(page.url());
  if (!isWorkableJobBoard(url.href) || !/^\/[\w-]+\/j\/[\w-]+(?:\/apply)?\/?$/.test(url.pathname)) return false;
  if (!/\/apply\/?$/.test(url.pathname)) {
    const path = `${url.pathname.replace(/\/$/, "")}/apply`;
    const link = page.getByRole("link", { name: "Application", exact: true });
    const href = await link.getAttribute("href", { timeout: TIMEOUT });
    if (!href) return false;
    const target = new URL(href, url);
    if (target.origin !== url.origin || target.pathname.replace(/\/$/, "") !== path) return false;
    const decline = page.getByRole("button", { name: "Decline all", exact: true });
    if (await decline.isVisible()) await decline.click({ timeout: TIMEOUT });
    await link.click({ timeout: TIMEOUT });
    await page.waitForURL(u => u.origin === url.origin && u.pathname.replace(/\/$/, "") === path, { timeout: TIMEOUT });
  }
  // This is a client-side navigation; the URL can change before the form is mounted.
  await page.locator("main form").first().waitFor({ state: "visible", timeout: TIMEOUT });
  return true;
}

const regions = {
  education: [["school", "School"], ["field_of_study", "Field of study"], ["degree", "Degree"],
    ["start_date", "Start date"], ["end_date", "End date"]],
  experience: [["title", "Title"], ["company", "Company"], ["industry", "Industry"], ["summary", "Summary"],
    ["start_date", "Start date"], ["end_date", "End date"]],
} as const;
type Region = keyof typeof regions;
const regionNames = Object.keys(regions) as Region[];
const regionSelector = (region: Region) => `[data-ui="${region}"]`;
const fieldSelector = (name: string) => `${name === "summary" ? "textarea" : "input"}[name="${name}"]`;
const isDate = (name: string) => name === "start_date" || name === "end_date";

/** Inspect the actual editor with no personal data. Do not claim a section with a different shape. */
async function inspectRegion(section: Locator, region: Region) {
  const add = section.locator(ADD);
  if (!await add.isVisible() || !await add.isEnabled() || await section.locator(EDITOR).count()) return null;
  await add.click({ timeout: TIMEOUT });
  const editor = section.locator(EDITOR);
  try {
    const controls = await editor.locator("input:not([type=hidden]),textarea,select,[contenteditable=true]").evaluateAll(els =>
      els.map(e => [(e as HTMLInputElement).name, (e as HTMLInputElement).placeholder, (e as HTMLInputElement).type]));
    const expected = [...regions[region].map(([name]) => name), ...(region === "experience" ? ["current"] : [])];
    if (controls.length !== expected.length || expected.some(name => !controls.some(([n, placeholder, type]) =>
      n === name && (!isDate(name) || placeholder === "MM/YYYY") && (name !== "current" || type === "checkbox")))) return null;
    const heading = section.locator(`#${region}_label`);
    if (await heading.count() !== 1) return null;
    return { optional: /\(Optional\)/i.test(await heading.innerText({ timeout: TIMEOUT })) };
  } finally {
    await editor.locator(CANCEL).click({ timeout: TIMEOUT });
  }
}

/** Workable puts the most recently added row first. Read the fields in entry order, keeping
 * blank slots before a later answer so optional fields stay aligned with the title or school. */
export function profileQuestion(region: Region, name: string, label: string, required = false): Question {
  const selector = regionSelector(region);
  const current = region === "experience" && name === "end_date";
  const field = fieldSelector(name);
  const locator = `${selector} ${field}` + (current ? `, ${selector} [role="checkbox"]` : "");
  const fmt = isDate(name) ? `; use MM/YYYY with the actual month${current ? ' or Present for “I currently work here”' : ""}` : "";
  const primary = regions[region][0][0] === name;
  return { key: `${region}_${name}`, kind: "text", required, multiple: true, locator,
    label: `${region === "education" ? "Education" : "Experience"}: ${label} (${primary
      ? "one item per entry in the order to enter them" : "same entry order as " + regions[region][0][1] + "; use an empty item for a blank before a later entry"}${fmt})`,
    reader: `const section = page.locator(${JSON.stringify(selector)});
if (!(await section.isVisible())) return null;
return section.locator(':scope > ul > li:visible').evaluateAll((rows, {name, field, current}) => {
  const months = 'January February March April May June July August September October November December'.split(' ');
  const convert = (text) => {
    const match = /^([a-z]+) (\\d{4})$/i.exec(text);
    const month = match ? months.indexOf(match[1]) + 1 : 0;
    return month ? String(month).padStart(2, '0') + '/' + match[2] : '';
  };
  const values = rows.reverse().map(row => {
    const input = row.querySelector(field);
    if (input) {
      if (current && row.querySelector('input[name=current]')?.checked) return 'Present';
      return input.disabled ? '' : input.value;
    }
    if (name !== 'start_date' && name !== 'end_date') return row.querySelector('dd[data-ui="' + name + '"] > span')?.textContent?.trim() || '';
    const period = row.querySelector('[data-ui=period] > span')?.textContent?.trim() || '';
    const [start, end] = period.split(/\\s+[-–]\\s+/);
    if (name === 'start_date') return convert(start);
    if (current && (period === 'Current' || end === 'Present')) return 'Present';
    return convert(period.startsWith('Until ') ? period.slice(6) : (end || ''));
  });
  while (values.length && !values.at(-1)?.trim()) values.pop();
  return values;
}, ${JSON.stringify({ name, field, current })});` };
}

export function workablePhoneQuestion(q: Question): Question {
  return { ...q, label: `${q.label} — use international format: + followed by the country calling code and phone digits, with no spaces or punctuation`,
    reader: `const input = page.locator(${JSON.stringify(PHONE)});
if (!(await input.isVisible())) return null;
return input.evaluate(el => {
  const raw = el.value.trim();
  if (!raw) return '';
  const code = el.closest('.iti')?.querySelector('.iti__selected-dial-code')?.textContent?.trim() || '';
  return (raw.startsWith('+') ? '+' : code) + raw.replace(/\\D/g, '');
});` };
}

export async function surveyWorkableProfile(page: Page): Promise<Question[]> {
  if (!await openWorkableApplication(page)) return [];
  const questions: Question[] = [];
  for (const region of regionNames) {
    const section = page.locator(regionSelector(region));
    const inspection = await inspectRegion(section, region).catch(() => null);
    if (!inspection) continue;
    for (const [i, [name, label]] of regions[region].entries())
      questions.push(profileQuestion(region, name, label, i === 0 && !inspection.optional));
  }
  return questions;
}

/** A survey can describe the input, its wrapper, or both the textbox and the country button.
 * Do not reinterpret a locator that also covers a different question. */
async function isPhoneQuestion(page: Page, q: Question): Promise<boolean> {
  if (q.kind !== "text" || q.multiple || q.frame) return false;
  return page.locator(q.locator).evaluateAll((matches, selector) => {
    const inputs = document.querySelectorAll(selector);
    if (inputs.length !== 1) return false;
    const input = inputs[0];
    const widget = input.closest('[data-ui="phone"]') ?? input.closest('.iti');
    return !!widget && matches.some(el => el.contains(input)) && matches.every(el => widget.contains(el));
  }, PHONE).catch(() => false);
}

export async function adaptWorkablePhone(page: Page, questions: Question[]): Promise<Question[]> {
  if (!await page.locator(PHONE).count()) return questions;
  return Promise.all(questions.map(async q => await isPhoneQuestion(page, q) ? workablePhoneQuestion(q) : q));
}

const values = (value: unknown) => typeof value === "string" ? [value] :
  Array.isArray(value) && value.every(v => typeof v === "string") ? value as string[] : [];

async function checkCurrent(editor: Locator) {
  const input = editor.locator(CURRENT);
  try { await input.check({ timeout: TIMEOUT }); }
  catch {
    // The custom checkbox can miss a click when focus comes from the adjacent date picker.
    if (!await input.isChecked()) await input.press("Space", { timeout: TIMEOUT });
    if (!await input.isChecked()) throw new Error("Workable did not check the current-role field");
  }
}

/** Fill from the supplied columns, never infer a missing month or overwrite existing rows. */
async function fillRegion(section: Locator, region: Region, packet: Record<string, unknown>, questions: Question[]) {
  const fields = regions[region];
  const hasQuestion = (name: string) => questions.some(q => q.key === `${region}_${name}` && !q.frame);
  const columns = fields.map(([name]) => [name, hasQuestion(name) ? values(packet[`${region}_${name}`]) : []] as const);
  const primary = columns[0][1];
  const current = region === "experience" && hasQuestion("current") && values(packet.experience_current).length > 0;
  if (!primary.length || primary.some(value => !value.trim()) || columns.some(([, col]) => col.length > primary.length)) return [];
  if (!await section.locator(ADD).isVisible() || await section.locator(":scope > ul > li").count()) return [];
  const answered = columns.filter(([, col]) => col.length).map(([name]) => `${region}_${name}`);
  if (current) answered.push("experience_current");
  const missing = new Map<string, string>();
  for (let i = 0; i < primary.length; i++) {
    await section.locator(ADD).click({ timeout: TIMEOUT });
    const editor = section.locator(EDITOR);
    for (const [name, col] of columns) {
      const val = col[i]?.trim();
      if (!val) continue;
      if (region === "experience" && name === "end_date" && /^present$/i.test(val)) continue;
      const input = editor.locator(fieldSelector(name));
      if (isDate(name)) {
        if (!MONTH_YEAR.test(val)) {
          missing.set(`${region}_${name}`, "The date picker needs an actual month and year.");
          continue;
        }
        // The date widget masks the input and can discard a single fill() on blur.
        await input.pressSequentially(val.replace("/", ""), { timeout: TIMEOUT });
        await input.press("Tab", { timeout: TIMEOUT });
        if (await input.inputValue({ timeout: TIMEOUT }) !== val) missing.set(`${region}_${name}`, "The date picker did not retain the supplied date.");
      } else {
        await input.fill(col[i], { timeout: TIMEOUT });
      }
    }
    if (region === "experience" && (/^present$/i.test(columns.find(([name]) => name === "end_date")?.[1][i]?.trim() ?? "") ||
        (current && primary.length === 1 && !columns.find(([name]) => name === "end_date")?.[1][i]?.trim()))) {
      await checkCurrent(editor);
    }
    await editor.locator(SAVE).click({ timeout: TIMEOUT });
    await editor.waitFor({ state: "hidden", timeout: TIMEOUT });
  }
  return answered.map(key => ({ key, reason: missing.get(key) }));
}

async function fillRadios(page: Page, questions: Question[], packet: Record<string, unknown>) {
  const handled: { key: string }[] = [];
  for (const q of questions) {
    const answer = packet[q.key];
    if (q.kind !== "choice" || q.frame || typeof answer !== "string" || !q.options?.includes(answer)) continue;
    try {
      const group = page.locator(q.locator).and(page.locator('main fieldset[role="radiogroup"]'));
      if (await group.count() !== 1 || !await group.isVisible()) continue;
      const options = group.locator('[data-ui="option"][role="radio"]');
      const index = (await options.allTextContents()).map(text => text.trim()).indexOf(answer);
      if (index < 0 || !await options.nth(index).locator('input[type="radio"]').count()) continue;
      const option = options.nth(index);
      if (await option.getAttribute("aria-checked") !== "true") await option.click({ timeout: TIMEOUT });
      const after = await runReader(page, q);
      if (after.ok && after.value === answer) handled.push({ key: q.key });
    } catch { /* leave other choice layouts to the generic filler */ }
  }
  return handled;
}

const standardText = 'main form :is(input#firstname, input#lastname, input#email, input#headline, input#address, textarea[data-ui="summary"], textarea#cover_letter)';
const standardFile = 'main form [data-role="dropzone"] input[type="file"]:is([data-ui="resume"], [data-ui="avatar"])';

async function fillNativeFields(page: Page, questions: Question[], packet: Record<string, unknown>, files: Record<string, string>) {
  const handled: { key: string }[] = [];
  for (const q of questions) {
    if (q.frame || q.multiple) continue;
    try {
      const answer = packet[q.key];
      if (q.kind === "text" && typeof answer === "string") {
        const field = page.locator(q.locator).and(page.locator(standardText));
        if (await field.count() !== 1 || !await field.isEditable({ timeout: TIMEOUT }) || !await field.isVisible()) continue;
        await field.fill(answer, { timeout: TIMEOUT });
        await field.press("Tab", { timeout: TIMEOUT });
        const after = await runReader(page, q);
        if (after.ok && after.value === answer) handled.push({ key: q.key });
      } else if (q.kind === "file" && files[q.key] && answer && typeof answer === "object" && "sha256" in answer) {
        const input = page.locator(q.locator).and(page.locator(standardFile));
        if (await input.count() !== 1 || !await input.locator('xpath=ancestor::*[@data-role="dropzone"][1]').isVisible()) continue;
        const matches = async () => {
          const observed = await runReader(page, q);
          return observed.ok && Array.isArray(observed.value) && observed.value.some(f => f?.sha256 === answer.sha256);
        };
        if (!await matches()) await input.setInputFiles(files[q.key], { timeout: TIMEOUT });
        if (await matches()) handled.push({ key: q.key });
      }
    } catch { /* leave other fields to the generic filler */ }
  }
  return handled;
}

/** Apply the Workable-specific widgets; the regular filler still handles unsupported fields. */
export async function fillWorkableWidgets(page: Page, questions: Question[], packet: Record<string, unknown>, files: Record<string, string> = {}) {
  const handled: { key: string; reason?: string }[] = [];
  if (!await openWorkableApplication(page).catch(() => false)) return handled;
  for (const region of regionNames) {
    const section = page.locator(regionSelector(region));
    handled.push(...await fillRegion(section, region, packet, questions).catch(() => []));
  }
  const input = page.locator(PHONE);
  if (await input.count() === 1 && await input.isVisible()) for (const q of questions) {
    const phone = packet[q.key];
    if (typeof phone !== "string" || !await isPhoneQuestion(page, q)) continue;
    if (!INTERNATIONAL.test(phone.trim())) {
      handled.push({ key: q.key, reason: "The phone number needs an explicit country calling code in international format (+ followed by digits)." });
      continue;
    }
    try {
      await input.fill(phone.trim(), { timeout: TIMEOUT });
      await input.press("Tab", { timeout: TIMEOUT });
      const after = await runReader(page, q);
      if (after.ok && after.value === phone.trim()) handled.push({ key: q.key });
    } catch { /* the filler can inspect the live widget */ }
  }
  handled.push(...await fillRadios(page, questions, packet), ...await fillNativeFields(page, questions, packet, files));
  return handled;
}

export const workableFillBrief = `
On Workable:
- Work on the Application tab. Decline the cookie dialog if it blocks access.
- Education and Experience each allow one editor at a time. Use + Add, fill a single row, click that editor's
  Update button, confirm the row is saved, then use + Add for the next row. Do not duplicate saved rows.
- Start and end date controls are masked. Type the six month/year digits with pressSequentially (no slash),
  or use the picker, and confirm the value after blur. Never invent a month from a year-only answer. For Present,
  check the native input[name=current] in the experience editor instead of typing in the end-date field.
- Enter a phone answer in #input_phone only if it includes an explicit +country calling code; the widget splits
  the prefix and formats the national part. Confirm both pieces. For a national-only answer, leave both controls
  untouched and report that the country calling code is missing. The default country does not identify the applicant.
- For choice groups with custom radio options, click the option wrapper rather than using check(); verify aria-checked.
- Choose native attachments in the question's file input, not Import resume from (which can overwrite other fields).
`;
