// Run with: node --import tsx --test workspace/greenhouse.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium, type Page } from "playwright-core";
import { check, runReaders } from "../src/checker";
import { observationProblems } from "../convex/shared/types";
import { adaptGreenhouseQuestions, greenhouseEmbed, greenhousePhoneQuestions, observeGreenhouseAttachments } from "./greenhouse";
import { fillGreenhouseForm, fillGreenhousePhonePair, surveyGreenhouseForm } from "./greenhouse-form";
import type { Question } from "./readers";

async function withPage(run: (page: Page) => Promise<void>) {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try { await run(await browser.newPage()); } finally { await browser.close(); }
}

const city: Question = { key: "location_city", label: "Location (City)", kind: "select", required: true,
  options: [], locator: "#candidate-location", reader: "return '';" };
const resume: Question = { key: "resume", label: "Resume/CV", kind: "file", required: true,
  locator: "#resume", reader: "return readFiles(page.locator('#resume'));" };

test("Greenhouse location exposes open text and reads only the committed city", () => withPage(async page => {
  await page.setContent('<div class="select__control"><input id="candidate-location" role="combobox"></div>');
  const questions = await adaptGreenhouseQuestions(page, [city]);
  assert.deepEqual(observationProblems([city]), ["location_city: needs options"]);
  assert.deepEqual(observationProblems(questions), []);
  assert.equal(questions[0].kind, "text");
  assert.equal(questions[0].options, undefined);
  assert.equal(questions[0].required, true);

  await page.locator(city.locator).fill("Paris");
  const before = await runReaders(page, questions);
  assert.deepEqual(before.location_city, { ok: true, value: "" });
  await page.locator(".select__control").evaluate(el => {
    const value = document.createElement("div");
    value.className = "select__single-value";
    value.textContent = "Paris, Île-de-France, France";
    el.append(value);
  });
  const result = await check(page, questions, { location_city: "Paris, Île-de-France, France" }, before);
  assert.equal(result.pass, 1);
  assert.equal(result.unobservedControls, 0);
}));

test("Greenhouse file reads actual bytes only after the site confirms the attachment", () => withPage(async page => {
  await page.route("https://example.test/", route => route.fulfill({ contentType: "text/html", body: `
    <div id="upload-label-resume">Resume/CV</div>
    <div class="file-upload" aria-labelledby="upload-label-resume" style="min-height: 20px"><input type="file" id="resume"></div>
    <script>
      const group = document.querySelector('.file-upload');
      const input = group.querySelector('input');
      input.addEventListener('change', () => input.remove());
      window.confirmUpload = () => { group.innerHTML = '<div class="file-upload__filename"><p>test.pdf</p></div>'; };
    </script>` }));
  await page.goto("https://example.test/");
  const questions = await adaptGreenhouseQuestions(page, [resume]);
  const before = await runReaders(page, questions);
  assert.deepEqual(before.resume, { ok: true, value: [] });
  await observeGreenhouseAttachments(page);

  // A rendered filename on its own is not evidence that these bytes were uploaded.
  await page.evaluate("confirmUpload()");
  assert.deepEqual((await runReaders(page, questions)).resume, before.resume);
  await page.reload();
  await observeGreenhouseAttachments(page);

  const bytes = Buffer.from("fixture document contents");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await page.locator(resume.locator).setInputFiles({ name: "test.pdf", mimeType: "application/pdf", buffer: bytes });
  assert.equal(await page.locator(resume.locator).count(), 0);
  assert.deepEqual((await runReaders(page, questions)).resume, before.resume);
  await page.evaluate("confirmUpload()");
  assert.deepEqual((await runReaders(page, questions)).resume, { ok: true, value: [{ name: "test.pdf", sha256 }] });
  const result = await check(page, questions, { resume: { file: "test.pdf", sha256 } }, before);
  assert.equal(result.pass, 1);
  assert.equal(result.unobservedControls, 0);
  const wrong = await check(page, questions, { resume: { file: "test.pdf", sha256: "wrong" } }, before);
  assert.equal(wrong.statuses.resume, "mismatch");

  await page.evaluate("confirmUpload()"); // replace the node with another of the same name
  assert.deepEqual((await runReaders(page, questions)).resume, before.resume);
}));

const flatForm = `
<form id="application-form" class="application--form"><div class="application--questions">
  <label for="first_name">First Name*</label><input id="first_name" aria-required="true">
  <fieldset class="phone-input"><div class="phone-input__country">
    <label for="country">Country*</label><div class="select-shell"><div class="select__control">
      <input id="country" class="select__input" role="combobox" aria-expanded="false" aria-required="true">
    </div></div></div>
    <label for="phone">Phone*</label><input id="phone" type="tel" aria-required="true">
  </fieldset>
  <label for="candidate-location">Location (City)*</label><div class="select-shell"><div class="select__control">
    <input id="candidate-location" class="select__input" role="combobox" aria-expanded="false" aria-required="true">
  </div></div>
  <label for="optional">Optional</label><textarea id="optional"></textarea>
  <button type="submit">Submit</button>
</div></form>
<div hidden role="listbox"><div role="option">Montréal, Québec, Canada</div></div>
<script>
(() => {
  window.submitted = false;
  document.querySelector('form').addEventListener('submit', event => { window.submitted = true; event.preventDefault(); });
  const city = document.querySelector('#candidate-location');
  const phone = document.querySelector('#phone');
  const country = document.querySelector('#country');
  const menu = box => document.getElementById('react-select-' + box.id + '-listbox');
  function close(box) { menu(box)?.remove(); box.setAttribute('aria-expanded', 'false'); }
  function commit(box, value) {
    const control = box.closest('.select__control');
    control.querySelector('.select__single-value')?.remove();
    const text = document.createElement('span');
    text.className = 'select__single-value';
    text.innerHTML = value;
    control.prepend(text);
    box.value = '';
    close(box);
  }
  function open(box, rows) {
    close(box);
    const list = document.createElement('div');
    list.id = 'react-select-' + box.id + '-listbox';
    list.setAttribute('role','listbox');
    for (const [label, result] of rows) {
      const option = document.createElement('div');
      option.setAttribute('role','option');
      option.innerHTML = label;
      option.addEventListener('click', () => commit(box, result));
      list.append(option);
    }
    box.closest('.select-shell').append(list);
    box.setAttribute('aria-expanded', 'true');
  }
  country.addEventListener('click', () => open(country, [
    ['<i class="iti__flag iti__ca"></i>Canada +1', '<i class="iti__flag iti__ca"></i>+1'],
    ['<i class="iti__flag iti__us"></i>United States +1', '<i class="iti__flag iti__us"></i>+1']
  ]));
  country.addEventListener('keyup', e => { if (e.key === 'Escape') close(country); });
  phone.addEventListener('input', () => {
    phone.value = phone.value.replace(/^([0-9]{3})([0-9]{4})$/, '$1-$2');
    commit(country, '<i class="iti__flag iti__us"></i>+1');
  });
  city?.addEventListener('keyup', () => {
    const query = city.value;
    if (!query) return;
    setTimeout(() => {
      if (query !== city.value) return;
      const label = query.startsWith('Montréal') ? 'Montréal, Québec, Canada' : 'Reykjavík, Iceland';
      open(city, [[label, label]]);
    }, 60);
  });
})();
</script>`;

test('Greenhouse surveys a flat form and fills the scoped city and country after phone auto-detection', () => withPage(async page => {
  await page.setContent(flatForm);
  const questions = await surveyGreenhouseForm(page);
  assert.ok(questions);
  assert.deepEqual(observationProblems(questions), []);
  assert.deepEqual(questions.map(q => q.key), ['first_name', 'phone_country', 'phone', 'location_city', 'optional']);
  assert.deepEqual(questions.find(q => q.key === 'phone_country')?.options, ['Canada +1', 'United States +1']);
  await page.setContent(flatForm);
  const before = await runReaders(page, questions);
  assert.deepEqual(before.phone_country, { ok: true, value: '' });
  const packet = { first_name: 'Sample', phone: '5550100', phone_country: 'Canada +1', location_city: 'Montréal, Québec, Canada' };
  assert.deepEqual(await fillGreenhouseForm(page, questions, packet, {}), { unfilled: [] });
  const result = await check(page, questions, packet, before);
  assert.equal(result.pass, 1);
  assert.equal(result.unobservedControls, 0);
  assert.equal(result.unpreparedRequired, 0);
  assert.equal(await page.locator('#phone').inputValue(), '555-0100');
  assert.equal(await page.evaluate('window.submitted'), false);
}));

test('Greenhouse can hand off just the phone pair on a form with checkboxes and no city', () => withPage(async page => {
  await page.setContent(flatForm);
  const surveyed = await surveyGreenhouseForm(page);
  assert.ok(surveyed);
  const checkbox: Question = { key: 'other', kind: 'choice', label: 'Other', required: false,
    locator: '#other', options: ['Other'], reader: `return await page.locator('#other').isChecked() ? 'Other' : '';` };
  const questions = surveyed.filter(q => q.key.startsWith('phone')).map(q => ({
    ...q, frame: '', multiple: false, revealedBy: { key: '', values: [] },
    ...(q.key === 'phone' ? { label: 'Phone', reader: `return page.locator('#phone').inputValue();` } : {}),
  })).concat([{ ...checkbox, frame: '', multiple: false, revealedBy: { key: '', values: [] } }]);
  await page.setContent(flatForm
    .replace(/<label for="candidate-location">.*?<\/div><\/div>/s, '')
    .replace('<textarea id="optional"></textarea>', '<label><input id="other" type="checkbox">Other</label>'));
  const adapted = await adaptGreenhouseQuestions(page, questions);
  assert.match(adapted.find(q => q.key === 'phone')!.label, /national number as digits only/);
  assert.deepEqual(await adaptGreenhouseQuestions(page, adapted), adapted);
  const pair = await greenhousePhoneQuestions(page, adapted);
  assert.ok(pair);
  const packet = { phone: '0550100', phone_country: 'Canada +1' };
  const before = await runReaders(page, adapted);
  assert.equal(await fillGreenhouseForm(page, adapted, packet, {}), null);
  assert.deepEqual(await fillGreenhousePhonePair(page, pair, packet), []);
  assert.equal(await page.locator('#phone').inputValue(), '055-0100');
  assert.deepEqual((await check(page, adapted, packet, before)).statuses,
    { phone_country: 'match', phone: 'match', other: 'unchanged' });
  assert.equal((await check(page, questions, packet, before)).statuses.phone, 'mismatch');
  assert.equal(await page.evaluate('window.submitted'), false);
}));

test('Greenhouse leaves an unfamiliar form to the agent before touching its controls', () => withPage(async page => {
  await page.setContent(flatForm.replace('<textarea id="optional"></textarea>', '<select id="optional"></select>'));
  assert.equal(await surveyGreenhouseForm(page), null);
  assert.equal(await fillGreenhouseForm(page, [city], { location_city: 'Montréal, Québec, Canada' }, {}), null);
  assert.equal(await page.locator('#candidate-location').inputValue(), '');
}));

const noCityBoard = `
<form id="application-form" class="application--form">
  <div class="application--questions">
    ${['first', 'second'].map(id => `<label for="${id}">${id}</label>
    <div class="select-shell"><div class="select__control">
      <input id="${id}" class="select__input" role="combobox" aria-expanded="false">
    </div><input required tabindex="-1" aria-hidden="true"></div>`).join('')}
    <label for="later">Later answer</label><textarea id="later"></textarea>
    <div class="file-upload" aria-labelledby="upload-label-resume">
      <span id="upload-label-resume">Résumé</span><input id="resume" type="file">
    </div>
  </div>
  <div class="eeoc__container">
    <label for="optional">Optional</label><div class="select-shell"><div class="select__control">
      <input id="optional" class="select__input" role="combobox" aria-expanded="false">
      <span class="select__single-value">No answer</span>
    </div></div>
  </div>
  <button type="submit">Submit</button>
</form>
<script>
window.submitted = false;
document.querySelector('form').onsubmit = event => { window.submitted = true; event.preventDefault(); };
for (const box of document.querySelectorAll('.application--questions [role=combobox]')) {
  const shell = box.closest('.select-shell');
  box.onclick = () => {
    const list = document.createElement('div');
    list.id = 'react-select-' + box.id + '-listbox';
    list.setAttribute('role', 'listbox');
    const row = document.createElement('div');
    row.setAttribute('role', 'option');
    row.textContent = 'No';
    row.onclick = () => {
      const value = document.createElement('div');
      value.className = 'select__single-value';
      value.textContent = row.textContent;
      box.before(value);
      list.remove();
      box.setAttribute('aria-expanded', 'false');
    };
    list.append(row);
    shell.append(list);
    box.setAttribute('aria-expanded', 'true');
  };
}
const upload = document.querySelector('#resume');
upload.onchange = () => {
  const name = upload.files[0].name;
  const widget = upload.closest('.file-upload');
  upload.remove();
  const attached = document.createElement('div');
  attached.className = 'file-upload__filename';
  attached.appendChild(document.createElement('p')).textContent = name;
  widget.append(attached);
};
</script>`;

async function surveyOfNoCityBoard(page: Page) {
  await page.route('https://example.test/', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: noCityBoard }));
  await page.goto('https://example.test/');
  assert.equal(await surveyGreenhouseForm(page), null); // still use the agent to discover conditional questions
  const select = (id: string, locator = `#${id}`): Question => ({ key: id, label: id, kind: 'select', required: false,
    options: ['No'], locator, reader: `const box = page.locator('#${id}');
return await box.isVisible() ? await box.evaluate(e => e.closest('.select__control').querySelector('.select__single-value')?.textContent ?? '') : null;` });
  const questions = await adaptGreenhouseQuestions(page, [select('first', '.select-shell:has(#first)'),
    select('second', '.select-shell:has(#second)'), select('optional'),
    { ...select('conditional'), revealedBy: { key: 'optional', values: ['No'] } },
    { key: 'later', label: 'Later answer', kind: 'text', required: false, locator: '#later',
      reader: `return page.locator('#later').inputValue();` }, resume]);
  return questions;
}

test('Greenhouse fills surveyed dropdowns on a direct board without a city lookup', () => withPage(async page => {
  const questions = await surveyOfNoCityBoard(page);
  const before = await runReaders(page, questions);
  const dir = await mkdtemp(join(tmpdir(), 'secretary-greenhouse-'));
  try {
    const file = 'fixture.txt';
    const path = join(dir, file);
    const body = 'Synthetic résumé fixture';
    await writeFile(path, body);
    const packet = { first: 'No', second: 'No', later: 'Later text',
      resume: { file, sha256: createHash('sha256').update(body).digest('hex') } };
    assert.deepEqual(await fillGreenhouseForm(page, questions, packet, { resume: path }), { unfilled: [] });
    const result = await check(page, questions, packet, before);
    assert.equal(result.pass, 1);
    assert.equal(result.unobservedControls, 0);
    assert.equal(result.statuses.optional, 'unchanged');
    assert.equal(result.statuses.conditional, 'not_shown');
    assert.equal(await page.evaluate('window.submitted'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}));

test('Greenhouse leaves a fill that needs to reveal a conditional question to the agent', () => withPage(async page => {
  const questions = await surveyOfNoCityBoard(page);
  assert.equal(await fillGreenhouseForm(page, questions, { first: 'No', optional: 'No', conditional: 'No' }, {}), null);
  assert.equal(await page.locator('.application--questions .select__single-value').count(), 0);
}));

const embeddedControls = `
<label for="topic">Topic*</label>
<div class="select-shell"><div class="select__control">
  <input id="topic" class="select__input" role="combobox" aria-expanded="false" aria-required="true">
</div><input required tabindex="-1" aria-hidden="true" style="width:1px;position:absolute"></div>
<label for="colors[]">Colors*</label>
<div class="select-shell"><div class="select__control"><div class="select__value-container--is-multi">
  <input id="colors[]" class="select__input" role="combobox" aria-expanded="false" aria-required="true">
</div></div></div>
<fieldset id="places[]" class="checkbox">
  <legend>Places</legend>
  <label><input id="places[]_1" type="checkbox">North</label>
  <label><input id="places[]_2" type="checkbox">South</label>
</fieldset>
<fieldset id="confirm[]" class="checkbox" aria-required="true">
  <legend>Confirmation*</legend>
  <label><input id="confirm[]_1" type="checkbox">I confirm</label>
</fieldset>`;
const embeddedForm = flatForm.replace('<button type="submit">Submit</button>', `${embeddedControls}<button type="submit">Submit</button>`) + `
<script>
for (const [id, rows, multi] of [['topic', ['Alpha', 'Alpha and Beta'], false], ['colors[]', ['Red', 'Blue', 'Green'], true]]) {
  const box = document.getElementById(id);
  const shell = box.closest('.select-shell');
  const listId = 'react-select-' + box.id + '-listbox';
  const close = () => { document.getElementById(listId)?.remove(); box.setAttribute('aria-expanded','false'); };
  let initializing = id === 'topic';
  box.addEventListener('click', () => {
    if (initializing) { initializing = false; return; }
    close();
    const list = document.createElement('div');
    list.id = listId;
    list.setAttribute('role','listbox');
    for (const label of rows) {
      const option = document.createElement('div');
      option.setAttribute('role','option');
      option.textContent = label;
      option.onclick = () => {
        const value = document.createElement('div');
        value.className = multi ? 'select__multi-value__label' : 'select__single-value';
        value.textContent = label;
        if (multi) {
          const chip = document.createElement('div');
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.textContent = 'Remove ' + label;
          remove.className = 'select__multi-value__remove';
          remove.onclick = () => chip.remove();
          chip.append(value, remove);
          box.before(chip);
        } else {
          shell.querySelector('.select__single-value')?.remove();
          box.before(value);
        }
        box.value = '';
        close();
      };
      list.append(option);
    }
    shell.append(list);
    box.setAttribute('aria-expanded', 'true');
  });
  box.addEventListener('keydown', e => {
    if (e.key === 'Escape') close();
    if (e.key === 'Enter') { e.preventDefault(); box.value = ''; }
  });
}
</script>`;

const exampleEmbed = 'https://job-boards.greenhouse.io/embed/job_app';
async function hostEmbed(page: Page, body: string, includeSecond = false) {
  await page.route(`${exampleEmbed}**`, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body }));
  await page.route('https://example.test/', route => route.fulfill({ contentType: 'text/html', body: `
    <input id="first_name" value="outside" hidden>
    <iframe src="${exampleEmbed}?token=fixture" style="width:700px;height:1000px"></iframe>
    ${includeSecond ? `<iframe src="${exampleEmbed}?token=another"></iframe>` : ''}
  ` }));
  await page.goto('https://example.test/');
}

test('Greenhouse embed surveys and commits exact single and multiple options, within the frame only', () => withPage(async page => {
  await hostEmbed(page, embeddedForm);
  const frame = await greenhouseEmbed(page);
  assert.ok(frame);
  const questions = await surveyGreenhouseForm(frame);
  assert.ok(questions);
  assert.deepEqual(observationProblems(questions), []);
  assert.ok(questions.every(q => q.frame === 'job-boards.greenhouse.io/embed/job_app'));
  assert.deepEqual(questions.find(q => q.key === 'topic')?.options, ['Alpha', 'Alpha and Beta']);
  assert.deepEqual(questions.find(q => q.key === 'colors')?.options, ['Red', 'Blue', 'Green']);
  assert.equal(questions.find(q => q.key === 'places')?.multiple, true);
  assert.equal(questions.find(q => q.key === 'confirm')?.multiple, false);

  await page.reload();
  const fresh = await greenhouseEmbed(page);
  assert.ok(fresh);
  await fresh.locator('#topic').fill('Alpha');
  await fresh.locator('#topic').press('Enter');
  await fresh.locator('[id="colors[]"]').click();
  await fresh.getByRole('option', { name: 'Red', exact: true }).click();
  const before = await runReaders(page, questions);
  assert.deepEqual(before.topic, { ok: true, value: '' });
  assert.deepEqual(before.colors, { ok: true, value: ['Red'] });
  const packet = { first_name: 'Sample', phone: '5550100', phone_country: 'Canada +1', topic: 'Alpha',
    colors: ['Blue', 'Green'], places: ['South'], confirm: 'I confirm', location_city: 'Montréal, Québec, Canada' };
  assert.deepEqual(await fillGreenhouseForm(page, questions, packet, {}, fresh), { unfilled: [] });
  const { after, ...result } = await check(page, questions, packet, before);
  assert.equal(result.pass, 1);
  assert.equal(result.matched, 1);
  assert.equal(result.unpreparedRequired, 0);
  assert.equal(result.unobservedControls, 0);
  assert.deepEqual(after.colors, { ok: true, value: ['Blue', 'Green'] });
  assert.equal(await page.locator('#first_name').inputValue(), 'outside');
  assert.equal(await fresh.evaluate('window.submitted'), false);
}));

test('Greenhouse embed detection waits for a declared iframe to navigate', () => withPage(async page => {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  await page.route(`${exampleEmbed}**`, async route => {
    await ready;
    await route.fulfill({ contentType: 'text/html; charset=utf-8', body: embeddedForm });
  });
  await page.route('https://example.test/', route => route.fulfill({ contentType: 'text/html',
    body: `<iframe src="${exampleEmbed}?token=fixture"></iframe>` }));
  await page.goto('https://example.test/', { waitUntil: 'domcontentloaded' });
  const embed = greenhouseEmbed(page);
  release();
  assert.equal(await embed.then(frame => frame && new URL(frame.url()).pathname), '/embed/job_app');
}));

test('Greenhouse embed detection refuses to choose between two application frames', () => withPage(async page => {
  await hostEmbed(page, embeddedForm, true);
  assert.equal(await greenhouseEmbed(page), undefined);
}));
