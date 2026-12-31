import { basename } from "node:path";
import type { Locator, Page } from "playwright-core";
import { adaptGreenhouseQuestions, greenhouseFrameKey, nationalPhoneQuestion, observeGreenhouseAttachments, type GreenhouseScope } from "./greenhouse";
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

type Choice = { id: string; label: string };
type Field = { id: string; label: string; kind: Question["kind"]; required: boolean; multiple?: boolean; choices?: Choice[] };
const byId = (id: string) => /^[a-z][a-z0-9_-]*$/.test(id) ? `#${id}` : `[id=${JSON.stringify(id)}]`;
const selector = (field: Field) => field.kind === "file" ? group(field.id) : byId(field.id);
// The checker also counts the combobox's native required-validation input, which is a sibling.
const selectShell = (field: Field) => `.select-shell:has(${byId(field.id)})`;
const coveredSelector = (field: Field, embedded: boolean) => embedded && (field.kind === 'select' || field.id === CITY)
  ? selectShell(field) : selector(field);

/** A survey must recognize the layout outright. A fill can also use the agent's survey to cross-check
 * the visible controls on a direct board without a city lookup or with a separate self-identification section. */
async function discover(page: GreenhouseScope, filling = false): Promise<Field[] | null> {
  const form = page.locator(FORM);
  const embedded = !!greenhouseFrameKey(page);
  if (embedded && !await form.waitFor({ state: 'visible', timeout: SHORT }).then(() => true, () => false)) return null;
  const directFill = filling && !embedded;
  if (await form.count() !== 1 || (!embedded && !directFill && await form.locator(`#${CITY}[role=combobox]`).count() !== 1)) return null;
  return form.evaluate((form, { embedded, directFill }) => {
    const fields: Field[] = [];
    const seen = new Set<string>();
    const grouped = new Set<Element>();
    const text = { label(s?: string | null) { return s?.replace(/\s+/g, ' ').trim().replace(/\*$/, '').trim() ?? ''; } };
    const controls = 'input:not([type=hidden]):not([type=submit]):not([type=button]),textarea,select,' +
      '[contenteditable=true],[role=combobox],[role=listbox],[role=radio],[role=checkbox],[role=textbox],[role=switch]' +
      (embedded ? ',fieldset.checkbox[id]' : '');
    for (const raw of form.querySelectorAll(controls)) {
      if (grouped.has(raw)) continue;
      if (embedded && raw.matches('fieldset.checkbox[id]')) {
        const inputs = Array.from(raw.querySelectorAll<HTMLInputElement>(controls));
        if (!raw.closest('.application--questions') || !/^[a-z][a-z0-9_-]*(?:\[\])?$/.test(raw.id) || seen.has(raw.id) ||
            !raw.getClientRects().length || !inputs.length || inputs.some(el => !el.matches('input[type=checkbox]') ||
              !el.id || el.matches(':disabled') || !el.getClientRects().length)) return null;
        const label = text.label(raw.querySelector('legend')?.textContent);
        const choices = inputs.map(el => ({ id: el.id, label: text.label(el.labels?.[0]?.textContent) }));
        if (!label || choices.some(c => !c.label) || new Set(choices.map(c => c.label)).size !== choices.length) return null;
        inputs.forEach(el => grouped.add(el));
        seen.add(raw.id);
        fields.push({ id: raw.id, label, kind: 'choice', required: raw.getAttribute('aria-required') === 'true' ||
          inputs.some(el => el.required), multiple: inputs.length > 1, choices });
        continue;
      }
      const el = raw as HTMLInputElement | HTMLTextAreaElement;
      if (el.matches('.select-shell input[aria-hidden=true][tabindex="-1"][required]') ||
          el.closest('.phone-input .iti__dropdown-content.iti__hide')) continue;
      const idPattern = embedded ? /^[a-z][a-z0-9_-]*(?:\[\])?$/ : /^[a-z][a-z0-9_-]*$/;
      if (!(el.closest('.application--questions') || (directFill && el.closest('.eeoc__container'))) || !idPattern.test(el.id) ||
          seen.has(el.id) || el.disabled || el.readOnly || !el.getClientRects().length) return null;
      let label: string | null | undefined;
      let required = el.required || el.getAttribute('aria-required') === 'true';
      let kind: Field['kind'] = 'text';
      let multiple: boolean | undefined;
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
          if (el.closest('.select__value-container--is-multi')) {
            if (!embedded || kind !== 'select' || el.id === 'country') return null;
            multiple = true;
          }
        } else if (!(el instanceof HTMLTextAreaElement)) {
          if (!(el instanceof HTMLInputElement) || el.hasAttribute('role') || !['text', 'email', 'tel', 'url'].includes(el.type)) return null;
        }
      }
      label = text.label(label);
      if (!label) return null;
      seen.add(el.id);
      fields.push({ id: el.id, label, kind, required, multiple });
    }
    if (form.querySelectorAll('.file-upload').length !== fields.filter(f => f.kind === 'file').length) return null;
    if (seen.has('country') && (!seen.has('phone') || !form.querySelector('.phone-input .phone-input__country #country'))) return null;
    return fields;
  }, { embedded, directFill });
}

const input = (page: GreenhouseScope, id: string) => page.locator(byId(id));
const options = (page: GreenhouseScope, id: string) => input(page, id)
  .locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," select-shell ")][1]')
  .locator(byId(`react-select-${id}-listbox`)).getByRole('option');
const control = (page: GreenhouseScope, id: string) => page.locator(`.select__control:has(${byId(id)})`);
const committed = (page: GreenhouseScope, id: string) => control(page, id).locator('.select__single-value');
const exact = (value: string) => new RegExp(`^${value.trim().split(/\s+/)
  .map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+")}$`, "i");

async function openCombo(box: Locator) {
  const opened = box.locator('xpath=self::*[@aria-expanded="true"]');
  if (await opened.count()) return;
  await box.click({ timeout: SHORT });
  if (await opened.waitFor({ state: 'attached', timeout: 1_200 }).then(() => true, () => false)) return;
  // The first click can land before the React handler is ready or merely focus the control.
  if (!await opened.count()) await box.click({ timeout: SHORT });
}

async function cityOptions(page: GreenhouseScope, query: string, label?: string) {
  const box = input(page, CITY);
  await openCombo(box);
  await box.fill(query, { timeout: SHORT });
  // Greenhouse's controlled menu opens on mouseup/keyup. Playwright fill fires no keyup.
  await box.press('End', { timeout: SHORT });
  const opts = options(page, CITY);
  return label ? opts.and(page.getByRole('option', { name: exact(label) })) : opts.first();
}

export async function fillGreenhouseCity(page: GreenhouseScope, label: string): Promise<void> {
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

async function choose(page: GreenhouseScope, id: string, value: string) {
  const box = input(page, id);
  await openCombo(box);
  try {
    await options(page, id).and(page.getByRole('option', { name: exact(value) })).click({ timeout: SHORT });
  } finally {
    if (await box.getAttribute('aria-expanded') === 'true') await box.press('Escape', { timeout: SHORT });
  }
}

function requestedOptions(question: Question, value: unknown): Set<string> {
  const expected = question.multiple ? value : [value];
  if (!Array.isArray(expected) || !expected.every(v => typeof v === 'string' &&
      (question.options ?? []).some(label => norm(label) === norm(v)))) throw new Error('Unknown option.');
  return new Set(expected.map(norm));
}

async function fillMultiple(page: GreenhouseScope, field: Field, question: Question, value: unknown) {
  const want = requestedOptions(question, value);
  const widget = control(page, field.id);
  const labels = await widget.locator('.select__multi-value__label').allTextContents();
  for (const label of labels) {
    if (want.delete(norm(label))) continue;
    await widget.locator('.select__multi-value__remove')
      .and(widget.getByRole('button', { name: `Remove ${label.trim()}`, exact: true })).click({ timeout: SHORT });
  }
  for (const label of want) await choose(page, field.id, label);
}

async function fillChoice(page: GreenhouseScope, field: Field, question: Question, value: unknown) {
  const want = requestedOptions(question, value);
  const widget = page.locator(selector(field));
  for (const choice of field.choices!) {
    await widget.locator(byId(choice.id)).setChecked(want.has(norm(choice.label)), { timeout: SHORT });
  }
}

const textReader = (locator: string) => `const field = page.locator(${JSON.stringify(locator)});
return await field.isVisible() ? await field.inputValue() : null;`;
const selectReader = (field: Field) => `const field = page.locator(${JSON.stringify(selector(field))});
if (!(await field.isVisible())) return null;
return field.evaluate(e => ${field.multiple
  ? `Array.from(e.closest('.select__control')?.querySelectorAll('.select__multi-value__label') ?? [], v => v.textContent.trim())`
  : `e.closest('.select__control')?.querySelector('.select__single-value')?.textContent?.trim() ?? ''`});`;
const choiceReader = (field: Field) => `const group = page.locator(${JSON.stringify(selector(field))});
if (!(await group.isVisible())) return null;
return group.evaluate(group => {
  const labels = Array.from(group.querySelectorAll('input[type=checkbox]:checked'), el => el.labels[0].textContent.trim());
  return ${field.multiple ? 'labels' : `labels[0] ?? ''`};
});`;
const countryReader = (labels: Record<string, string>) => `const field = page.locator('#country');
if (!(await field.isVisible())) return null;
return field.evaluate((e, labels) => {
  const flag = e.closest('.select__control')?.querySelector('.select__single-value .iti__flag');
  const code = Array.from(flag?.classList ?? []).find(c => /^iti__[a-z]{2}$/.test(c))?.slice(5);
  return code ? labels[code] ?? '' : '';
}, ${JSON.stringify(labels)});`;

async function selectQuestion(page: GreenhouseScope, field: Field): Promise<Pick<Question, "reader" | "options">> {
  await openCombo(input(page, field.id));
  const opts = options(page, field.id);
  await opts.first().waitFor({ timeout: SHORT });
  const rows = await opts.evaluateAll(els => els.map(el => ({ label: el.textContent?.trim() ?? '',
    code: Array.from(el.querySelector('.iti__flag')?.classList ?? []).find(c => /^iti__[a-z]{2}$/.test(c))?.slice(5) })));
  await input(page, field.id).press('Escape', { timeout: SHORT });
  if (rows.some(row => !row.label || (field.id === COUNTRY && !row.code))) throw new Error('Unrecognized select options.');
  const reader = field.id === COUNTRY ? countryReader(Object.fromEntries(rows.map(row => [row.code!, row.label]))) : selectReader(field);
  return { reader, options: [...new Set(rows.map(row => row.label))] };
}

async function attach(page: GreenhouseScope, id: string, file: string | { name: string; mimeType: string; buffer: Buffer }) {
  const name = typeof file === 'string' ? basename(file) : file.name;
  const widget = page.locator(group(id));
  await widget.locator(`#${id}[type=file]`).setInputFiles(file, { timeout: SHORT });
  const attached = widget.locator('.file-upload__filename p').and(widget.getByText(name, { exact: true }));
  await attached.waitFor({ timeout: 15_000 });
}

/** Read the rendered questions and exercise the live services before publishing their observation. */
export async function surveyGreenhouseForm(page: GreenhouseScope): Promise<Question[] | null> {
  const fields = await discover(page);
  if (!fields) return null;
  const frame = greenhouseFrameKey(page);
  const questions: Question[] = [];
  for (const field of fields) {
    const locator = selector(field);
    const { id, label, kind, required, multiple } = field;
    const read = kind === 'select' ? await selectQuestion(page, field) :
      field.choices ? { reader: choiceReader(field), options: field.choices.map(c => c.label) } :
      { reader: kind === 'file' ? `return readFiles(page.locator('#${id}'));` : textReader(locator) };
    const key = keys[id] ?? (frame && id === 'preferred_name' ? 'preferred_first_name' : id.replace(/\[\]$/, ''));
    const question = { key, label, kind, required, multiple, frame, locator, ...read };
    questions.push(id === PHONE ? nationalPhoneQuestion(question) : question);
  }
  if (fields.some(f => f.id === CITY)) {
    const sample = await cityOptions(page, 'Reykjavík');
    await sample.click({ timeout: LOOKUP });
    await committed(page, CITY).waitFor({ timeout: SHORT });
  }
  for (const field of fields.filter(f => f.kind === 'file')) {
    await attach(page, field.id, { name: 'secretary-survey.txt', mimeType: 'text/plain', buffer: Buffer.from('Sample survey attachment.') });
    await page.locator(group(field.id)).locator('.file-upload__filename').getByRole('button').click({ timeout: SHORT });
    await input(page, field.id).waitFor({ state: 'attached', timeout: SHORT });
  }
  const adapted = await adaptGreenhouseQuestions(page, questions);
  return adapted.map((q, i) => ({ ...q, locator: coveredSelector(fields[i], !!frame) }));
}

const matches = async (page: Page, q: Question, want: unknown) => {
  const got = await runReader(page, q);
  if (!got.ok) return false;
  if (q.kind === 'file') {
    const sha = (want as { sha256?: string } | null)?.sha256;
    return !!sha && Array.isArray(got.value) && got.value.some(file => file?.sha256 === sha);
  }
  if (q.multiple) {
    const list = (values: unknown) => Array.isArray(values) && values.every(v => typeof v === 'string')
      ? JSON.stringify(values.map(norm).sort()) : null;
    const expected = list(want);
    return expected !== null && expected === list(got.value);
  }
  return typeof want === 'string' && typeof got.value === 'string' && norm(got.value) === norm(want);
};

/** On this layout entering a number may change the selected country, including between countries sharing
 * a dial code. Apply the requested country last and verify both rendered values. */
async function fillPhone(page: Page, scope: GreenhouseScope, phone: Question | undefined, country: Question | undefined,
    packet: Record<string, unknown>) {
  const number = phone && packet[phone.key];
  const label = country && packet[country.key];
  if (country && typeof label === 'string' && !await matches(page, country, label)) await choose(scope, COUNTRY, label);
  if (phone && typeof number === 'string' && !await matches(page, phone, number)) await input(scope, PHONE).fill(number, { timeout: SHORT });
  if (country && typeof label === 'string' && !await matches(page, country, label)) await choose(scope, COUNTRY, label);
}

/** Finish just the phone widget when the agent handles the rest of the form. */
export async function fillGreenhousePhonePair(page: Page, { phone, country }: { phone: Question; country: Question },
    packet: Record<string, unknown>, scope: GreenhouseScope = page) {
  await fillPhone(page, scope, phone, country, packet).catch(() => {});
  const unfilled: { key: string; reason: string }[] = [];
  for (const q of [phone, country]) {
    if (!await matches(page, q, packet[q.key]))
      unfilled.push({ key: q.key, reason: 'The phone widget did not keep the requested value.' });
  }
  return unfilled;
}

export async function fillGreenhouseForm(page: Page, questions: Question[], packet: Record<string, unknown>,
    files: Record<string, string>, scope: GreenhouseScope = page) {
  const fields = await discover(scope, true);
  if (!fields?.length) return null;
  const frame = greenhouseFrameKey(scope);
  const plan = fields.map(field => ({ field, q: questions.find(q => (q.locator === selector(field) ||
    ((field.kind === 'select' || field.id === CITY) && q.locator === selectShell(field))) &&
    q.kind === field.kind && !!q.multiple === !!field.multiple && (q.frame || undefined) === frame && !q.revealedBy?.key) }));
  const planned = new Set(plan.map(({ q }) => q));
  if (planned.has(undefined) || planned.size !== plan.length) return null;
  const plannedKeys = new Set(plan.map(({ q }) => q?.key));
  if (plannedKeys.size !== plan.length || Object.keys(packet).some(key => !plannedKeys.has(key))) return null;
  // A survey can describe a conditional control absent from the page. Leave it alone if it has
  // no supplied answer; if an answer needs that control revealed, use the agent instead.
  for (const q of questions) {
    if (planned.has(q)) continue;
    if (frame || !q.revealedBy?.key || q.frame || await scope.locator(q.locator).count().catch(() => 1)) return null;
  }
  if (Object.keys(files).length) await observeGreenhouseAttachments(scope);
  const problems = new Map<string, string>();
  for (const { field, q } of plan) {
    if (!q || !Object.hasOwn(packet, q.key) || [PHONE, COUNTRY].includes(field.id)) continue;
    const value = packet[q.key];
    try {
      if (field.kind === 'file' && files[q.key]) await attach(scope, field.id, files[q.key]);
      else if (field.choices) await fillChoice(scope, field, q, value);
      else if (field.multiple) await fillMultiple(scope, field, q, value);
      else if (typeof value !== 'string') throw new Error('No supported answer for the control.');
      else if (field.id === CITY) await fillGreenhouseCity(scope, value);
      else if (field.kind === 'select') await choose(scope, field.id, value);
      else await input(scope, field.id).fill(value, { timeout: SHORT });
    } catch (error) {
      problems.set(q.key, error instanceof Error && error.message === 'No exact match in the city autocomplete.'
        ? error.message : 'The site did not accept the requested value.');
    }
  }
  const phone = plan.find(({ field }) => field.id === PHONE)?.q;
  const country = plan.find(({ field }) => field.id === COUNTRY)?.q;
  await fillPhone(page, scope, phone, country, packet).catch(() => {});
  const unfilled: { key: string; reason: string }[] = [];
  for (const q of questions) {
    if (!Object.hasOwn(packet, q.key)) continue;
    if (!await matches(page, q, packet[q.key])) unfilled.push({ key: q.key,
      reason: problems.get(q.key) ?? 'The committed value did not match the packet.' });
  }
  return { unfilled };
}
