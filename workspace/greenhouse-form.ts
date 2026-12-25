import { basename } from "node:path";
import type { Locator, Page } from "playwright-core";
import { adaptGreenhouseQuestions, observeGreenhouseAttachments } from "./greenhouse";
import { runReader, type Question } from "./readers";

const SHORT = 5_000;
const LOOKUP = 8_000;
const FORM = "form#application-form.application--form";
const CITY = "candidate-location";
const COUNTRY = "country";
const PHONE = "phone";
const norm = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
const keys: Record<string, string> = { [CITY]: "location_city", [COUNTRY]: "phone_country" };
const group = (id: string) => `.file-upload[aria-labelledby="upload-label-${id}"]`;

type Field = { id: string; label: string; kind: Question["kind"]; required: boolean };
const selector = (field: Field) => field.kind === "file" ? group(field.id) : `#${field.id}`;

/** Only take over the modern, flat layout with supported widgets. An unfamiliar control, hidden question
 * or alternate layout goes to the agent rather than silently dropping a question. */
async function discover(page: Page): Promise<Field[] | null> {
  const form = page.locator(FORM);
  if (await form.count() !== 1) return null;
  const hasCity = await form.locator(`#${CITY}[role=combobox]`).count() === 1;
  const hasPhoneCountry = await form.locator(`.phone-input .phone-input__country #${COUNTRY}[role=combobox]`).count() === 1;
  if (!hasCity && !hasPhoneCountry) return null;
  return form.evaluate(form => {
    const fields: Field[] = [];
    const seen = new Set<string>();
    const controls = 'input:not([type=hidden]):not([type=submit]):not([type=button]),textarea,select,' +
      '[contenteditable=true],[role=combobox],[role=listbox],[role=radio],[role=checkbox],[role=textbox],[role=switch]';
    for (const raw of form.querySelectorAll(controls)) {
      const el = raw as HTMLInputElement | HTMLTextAreaElement;
      if (el.matches('.select-shell input[aria-hidden=true][tabindex="-1"][required]') ||
          el.closest('.phone-input .iti__dropdown-content.iti__hide')) continue;
      if (!el.closest('.application--questions') || !/^[a-z][a-z0-9_-]*$/.test(el.id) ||
          seen.has(el.id) || el.disabled || el.readOnly || !el.getClientRects().length) return null;
      let label: string | null | undefined;
      let required = el.required || el.getAttribute('aria-required') === 'true';
      let kind: Field['kind'] = 'text';
      if (el.matches('input[type=file]')) {
        if (!['resume', 'cover_letter'].includes(el.id)) return null;
        const group = el.closest(`.file-upload[aria-labelledby="upload-label-${el.id}"]`);
        if (!group || group.querySelectorAll('input[type=file]').length !== 1) return null;
        label = group.querySelector(`#upload-label-${el.id}`)?.textContent;
        required = group.getAttribute('aria-required') === 'true';
        kind = 'file';
      } else {
        label = el.labels?.[0]?.textContent;
        if (el.matches('input.select__input[role=combobox]') && el.closest('.select-shell')) {
          if (el.id !== 'candidate-location') kind = 'select';
          if (el.closest('.select__value-container--is-multi')) return null;
        } else if (el.id === 'candidate-location' || el.id === 'country') return null;
        else if (!(el instanceof HTMLTextAreaElement)) {
          if (!(el instanceof HTMLInputElement) || el.hasAttribute('role') || !['text', 'email', 'tel', 'url'].includes(el.type)) return null;
        }
      }
      label = label?.replace(/\s+/g, ' ').trim().replace(/\*$/, '').trim();
      if (!label) return null;
      seen.add(el.id);
      fields.push({ id: el.id, label, kind, required });
    }
    if (form.querySelectorAll('.file-upload').length !== fields.filter(f => f.kind === 'file').length) return null;
    if (seen.has('country') && (!seen.has('phone') || !form.querySelector('.phone-input .phone-input__country #country'))) return null;
    return fields;
  });
}

const input = (page: Page, id: string) => page.locator(`#${id}`);
const options = (page: Page, id: string) => page.locator(`#react-select-${id}-listbox`).getByRole('option');
const committed = (page: Page, id: string) => page.locator(`.select__control:has(#${id}) .select__single-value`);
const exact = (value: string) => new RegExp(`^${value.trim().split(/\s+/)
  .map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+")}$`, "i");

async function openCombo(box: Locator) {
  if (await box.getAttribute('aria-expanded') !== 'true') await box.click({ timeout: SHORT });
}

async function cityOptions(page: Page, query: string, label?: string) {
  const box = input(page, CITY);
  await openCombo(box);
  await box.fill(query, { timeout: SHORT });
  // Greenhouse's controlled menu opens on mouseup/keyup. Playwright fill fires no keyup.
  await box.press('End', { timeout: SHORT });
  const opts = options(page, CITY);
  return label ? opts.and(page.getByRole('option', { name: exact(label) })) : opts.first();
}

export async function fillGreenhouseCity(page: Page, label: string): Promise<void> {
  if (!label.trim() || norm(await committed(page, CITY).textContent({ timeout: 500 }).catch(() => '') ?? '') === norm(label)) return;
  const parts = label.split(',').map(p => p.trim()).filter(Boolean);
  const queries = [...new Set([parts[0], parts.slice(0, 2).join(', '), label.trim()])];
  for (const query of queries) {
    const option = await cityOptions(page, query, label);
    if (!await option.waitFor({ timeout: LOOKUP }).then(() => true, () => false)) continue;
    await option.click({ timeout: SHORT });
    await committed(page, CITY).filter({ hasText: exact(label) }).waitFor({ timeout: SHORT });
    return;
  }
  await input(page, CITY).press('Escape', { timeout: SHORT });
  throw new Error('No exact match in the city autocomplete.');
}

async function choose(page: Page, id: string, value: string) {
  await openCombo(input(page, id));
  await options(page, id).and(page.getByRole('option', { name: exact(value) })).click({ timeout: SHORT });
}

const textReader = (locator: string) => `const field = page.locator(${JSON.stringify(locator)});
return await field.isVisible() ? await field.inputValue() : null;`;
// Greenhouse's phone widget can insert spaces or punctuation after the number or country changes.
// Compare the national digits, not the widget's choice of display format.
const phoneReader = `const field = page.locator('#phone');
return await field.isVisible() ? (await field.inputValue()).replace(/[^0-9]/g, '') : null;`;
const selectReader = (id: string) => `const field = page.locator('#${id}');
if (!(await field.isVisible())) return null;
return field.evaluate(e => e.closest('.select__control')?.querySelector('.select__single-value')?.textContent?.trim() ?? '');`;
const countryReader = (labels: Record<string, string>) => `const field = page.locator('#country');
if (!(await field.isVisible())) return null;
return field.evaluate((e, labels) => {
  const flag = e.closest('.select__control')?.querySelector('.select__single-value .iti__flag');
  const code = Array.from(flag?.classList ?? []).find(c => /^iti__[a-z]{2}$/.test(c))?.slice(5);
  return code ? labels[code] ?? '' : '';
}, ${JSON.stringify(labels)});`;

async function selectQuestion(page: Page, field: Field): Promise<Pick<Question, "reader" | "options">> {
  await openCombo(input(page, field.id));
  const opts = options(page, field.id);
  await opts.first().waitFor({ timeout: SHORT });
  const rows = await opts.evaluateAll(els => els.map(el => ({ label: el.textContent?.trim() ?? '',
    code: Array.from(el.querySelector('.iti__flag')?.classList ?? []).find(c => /^iti__[a-z]{2}$/.test(c))?.slice(5) })));
  await input(page, field.id).press('Escape', { timeout: SHORT });
  if (rows.some(row => !row.label || (field.id === COUNTRY && !row.code))) throw new Error('Unrecognized select options.');
  const reader = field.id === COUNTRY ? countryReader(Object.fromEntries(rows.map(row => [row.code!, row.label]))) : selectReader(field.id);
  return { reader, options: rows.map(row => row.label) };
}

async function attach(page: Page, id: string, file: string | { name: string; mimeType: string; buffer: Buffer }) {
  const name = typeof file === 'string' ? basename(file) : file.name;
  const widget = page.locator(group(id));
  await widget.locator(`#${id}[type=file]`).setInputFiles(file, { timeout: SHORT });
  const attached = widget.locator('.file-upload__filename p').and(widget.getByText(name, { exact: true }));
  await attached.waitFor({ timeout: 15_000 });
}

/** Read the rendered questions and exercise the live services before publishing their observation. */
export async function surveyGreenhouseForm(page: Page): Promise<Question[] | null> {
  const fields = await discover(page);
  if (!fields?.some(field => field.id === CITY)) return null;
  const questions: Question[] = [];
  for (const field of fields) {
    const locator = selector(field);
    const { id, label, kind, required } = field;
    const read = kind === 'select' ? await selectQuestion(page, field) :
      { reader: kind === 'file' ? `return readFiles(page.locator('#${id}'));` : id === PHONE ? phoneReader : textReader(locator) };
    const wording = id === PHONE ? `${label} — enter the national number as digits only (no + or country calling code; include the domestic prefix if used)` : label;
    questions.push({ key: keys[id] ?? id, label: wording, kind, required, locator, ...read });
  }
  const sample = await cityOptions(page, 'Reykjavík');
  await sample.click({ timeout: LOOKUP });
  await committed(page, CITY).waitFor({ timeout: SHORT });
  for (const field of fields.filter(f => f.kind === 'file')) {
    await attach(page, field.id, { name: 'secretary-survey.txt', mimeType: 'text/plain', buffer: Buffer.from('Sample survey attachment.') });
    await page.locator(group(field.id)).locator('.file-upload__filename').getByRole('button').click({ timeout: SHORT });
    await input(page, field.id).waitFor({ state: 'attached', timeout: SHORT });
  }
  return adaptGreenhouseQuestions(page, questions);
}

const matches = async (page: Page, q: Question, want: unknown) => {
  const got = await runReader(page, q);
  if (!got.ok) return false;
  if (q.kind === 'file') {
    const sha = (want as { sha256?: string } | null)?.sha256;
    return !!sha && Array.isArray(got.value) && got.value.some(file => file?.sha256 === sha);
  }
  return typeof want === 'string' && typeof got.value === 'string' && norm(got.value) === norm(want);
};

/** On this layout entering a number may change the selected country, including between countries sharing
 * a dial code. Apply the requested country last and verify both rendered values. */
async function fillPhone(page: Page, phone: Question | undefined, country: Question | undefined, packet: Record<string, unknown>) {
  const number = phone && packet[phone.key];
  const label = country && packet[country.key];
  if (typeof label === 'string') await choose(page, COUNTRY, label);
  if (typeof number === 'string') await input(page, PHONE).fill(number, { timeout: SHORT });
  if (country && typeof label === 'string' && !await matches(page, country, label)) await choose(page, COUNTRY, label);
}

export async function fillGreenhouseForm(page: Page, questions: Question[], packet: Record<string, unknown>, files: Record<string, string>) {
  const fields = await discover(page);
  if (!fields || questions.length !== fields.length) return null;
  // Agent surveys can encode a non-conditional field as revealedBy: { key: '', values: [] }.
  const plan = fields.map(field => ({ field, q: questions.find(q => q.locator === selector(field) &&
    q.kind === field.kind && !q.multiple && !q.frame && !q.revealedBy?.key) }));
  if (plan.some(({ q }) => !q)) return null;
  if (Object.keys(files).length) await observeGreenhouseAttachments(page);
  const problems = new Map<string, string>();
  for (const { field, q } of plan) {
    if (!q || !Object.hasOwn(packet, q.key) || [PHONE, COUNTRY].includes(field.id)) continue;
    const value = packet[q.key];
    try {
      if (field.kind === 'file' && files[q.key]) await attach(page, field.id, files[q.key]);
      else if (typeof value !== 'string') throw new Error('No supported answer for the control.');
      else if (field.id === CITY) await fillGreenhouseCity(page, value);
      else if (field.kind === 'select') await choose(page, field.id, value);
      else await input(page, field.id).fill(value, { timeout: SHORT });
    } catch (error) {
      problems.set(q.key, error instanceof Error && error.message === 'No exact match in the city autocomplete.'
        ? error.message : 'The site did not accept the requested value.');
    }
  }
  const phone = plan.find(({ field }) => field.id === PHONE)?.q;
  const country = plan.find(({ field }) => field.id === COUNTRY)?.q;
  await fillPhone(page, phone, country, packet).catch(() => {});
  const unfilled: { key: string; reason: string }[] = [];
  for (const q of questions) {
    if (!Object.hasOwn(packet, q.key)) continue;
    if (!await matches(page, q, packet[q.key])) unfilled.push({ key: q.key,
      reason: problems.get(q.key) ?? 'The committed value did not match the packet.' });
  }
  return { unfilled };
}
