// Run with: node --import tsx --test workspace/workable.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium, type Page } from "playwright-core";
import { check, runReaders } from "../src/checker";
import { adaptWorkablePhone, fillWorkableWidgets, openWorkableApplication, surveyWorkableProfile } from "./workable";

const origin = "https://apply.workable.com";
const posting = `${origin}/example/j/EXAMPLE`;
const phone = { key: "phone", label: "Phone", kind: "text" as const, required: true, locator: "#input_phone",
  reader: "return await page.locator('#input_phone').inputValue();" };
const form = `
<main><form>
  <input id="firstname"><input id="lastname">
  <div data-role="dropzone"><input type="file" data-ui="resume"></div>
  <div data-ui="phone"><div class="iti">
    <button type="button" class="iti__selected-country"><span class="iti__selected-dial-code">+1</span></button>
    <input id="input_phone" type="tel">
  </div></div>
  <fieldset id="availability" role="radiogroup">
    <div data-ui="option" role="radio" aria-checked="false"><input type="radio" name="available">Yes</div>
    <div data-ui="option" role="radio" aria-checked="false"><input type="radio" name="available">No</div>
  </fieldset>
  <div data-ui="education"><p id="education_label">Education <small>(Optional)</small></p><button type="button" data-ui="add-section">+ Add</button><ul></ul></div>
  <div data-ui="experience"><p id="experience_label">Experience <small>(Optional)</small></p><button type="button" data-ui="add-section">+ Add</button><ul></ul></div>
  <button type="submit">Submit application</button>
</form></main>
<script>
  window.submitted = false;
  const main = document.querySelector('main');
  main.hidden = true;
  setTimeout(() => { main.hidden = false; }, 120);
  document.querySelector('form').addEventListener('submit', event => { window.submitted = true; event.preventDefault(); });
  document.querySelector('#input_phone').addEventListener('input', ({target}) => {
    if (!target.value.startsWith('+44')) return;
    document.querySelector('.iti__selected-dial-code').textContent = '+44';
    const national = target.value.slice(3);
    target.value = national.slice(0, 4) + ' ' + national.slice(4);
  });
  for (const option of document.querySelectorAll('[role=radio]')) option.addEventListener('click', () => {
    for (const other of option.parentElement.children) other.setAttribute('aria-checked', String(other === option));
  });
  const months = 'January February March April May June July August September October November December'.split(' ');
  const display = text => text && months[Number(text.slice(0, 2)) - 1] + ' ' + text.slice(3);
  for (const section of document.querySelectorAll('[data-ui=education],[data-ui=experience]')) {
    const experience = section.dataset.ui === 'experience';
    const add = section.querySelector('button');
    const plain = experience ? ['title','company','industry'] : ['school','field_of_study','degree'];
    add.onclick = () => {
      add.disabled = true;
      const row = document.createElement('li');
      row.innerHTML = '<div data-ui="editor">' + plain.map(name => '<input name="' + name + '">').join('') +
        (experience ? '<textarea name="summary"></textarea>' : '') + '<input name="start_date" placeholder="MM/YYYY">' +
        '<input name="end_date" placeholder="MM/YYYY">' + (experience ? '<label role="checkbox"><input name="current" type="checkbox">Current</label>' : '') +
        '<button type="button" data-ui="save-section">Update</button><button type="button" data-ui="cancel-section">Cancel</button></div>';
      for (const input of row.querySelectorAll('[placeholder="MM/YYYY"]')) {
        let digits = '';
        input.addEventListener('keydown', event => {
          if (!/^[0-9]$/.test(event.key)) return;
          event.preventDefault(); digits += event.key;
          input.value = digits.length < 3 ? digits : digits.slice(0, 2) + '/' + digits.slice(2);
        });
        input.addEventListener('blur', () => { if (digits.length !== 6) input.value = ''; });
      }
      // Simulate the custom current control missing its first pointer click after a date.
      row.querySelector('[name=current]')?.addEventListener('click', event => event.preventDefault(), { once: true });
      section.querySelector('ul').prepend(row);
      row.querySelector('[data-ui=cancel-section]').onclick = () => { row.remove(); add.disabled = false; };
      row.querySelector('[data-ui=save-section]').onclick = () => {
        const value = name => row.querySelector('[name=' + name + ']')?.value || '';
        if (!value(plain[0])) return;
        const start = display(value('start_date'));
        const end = row.querySelector('[name=current]')?.checked ? 'Present' : display(value('end_date'));
        const period = start ? (end ? start + ' - ' + end : start) : (end === 'Present' ? 'Current' : (end ? 'Until ' + end : ''));
        const summary = document.createElement('dl');
        for (const [name, text] of [...plain.map(name => [name, value(name)]), ['summary', value('summary')], ['period', period]]) {
          if (!text) continue;
          const dd = document.createElement('dd');
          dd.dataset.ui = name; const span = document.createElement('span'); span.textContent = text;
          dd.append(span); summary.append(dd);
        }
        row.replaceChildren(summary); add.disabled = false;
      };
    };
  }
</script>`;

async function withPage(run: (page: Page) => Promise<void>, overview = '<a href="/example/j/EXAMPLE/apply/">Application</a>') {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    await page.route(`${origin}/**`, route => route.fulfill({ contentType: "text/html", body: route.request().url().endsWith("/apply/") ? form : overview }));
    await page.goto(posting);
    await run(page);
  } finally { await browser.close(); }
}

test("Workable opens the editor only to inspect it, then saves aligned repeat rows and reads the committed values", () => withPage(async page => {
  const profile = await surveyWorkableProfile(page);
  assert.equal(profile.length, 11);
  assert.equal(profile.every(q => q.multiple && !q.required), true);
  const questions = [...await adaptWorkablePhone(page, [phone]), ...profile];
  const before = await runReaders(page, questions);
  assert.deepEqual(before.phone, { ok: true, value: "" });
  assert.deepEqual(before.experience_title, { ok: true, value: [] });
  assert.equal(await page.locator('[data-ui="editor"]').count(), 0);
  const packet = {
    experience_title: ["Engineer", "Assistant"], experience_company: ["", "Example Works"],
    experience_start_date: ["05/2021", "11/2018"], experience_end_date: ["Present", "04/2021"],
    education_school: ["Example School"], education_end_date: ["06/2018"], phone: "+447700900999",
  };
  const handled = await fillWorkableWidgets(page, questions, packet);
  assert.deepEqual(handled.map(h => h.key).sort(), Object.keys(packet).sort());
  const result = await check(page, questions, packet, before);
  assert.equal(result.pass, 1, JSON.stringify(result.statuses));
  assert.equal(result.unobservedControls, 0);
  assert.equal(await page.evaluate("window.submitted"), false);
  // The reader reflects the dial prefix actually selected, not the supplied number.
  await page.locator('.iti__selected-dial-code').evaluate(el => el.textContent = '+1');
  assert.equal((await check(page, questions, packet, before)).statuses.phone, "mismatch");
}));

test("the split phone widget is surveyed and filled when the locator covers both controls", () => withPage(async page => {
  await openWorkableApplication(page);
  const split = { ...phone, locator: '#input_phone, [data-ui=phone] button.iti__selected-country' };
  assert.equal(await page.locator(split.locator).count(), 2);
  const [question] = await adaptWorkablePhone(page, [split]);
  assert.match(question.label, /international format/);
  assert.equal(question.locator, split.locator);
  assert.notEqual(question.reader, split.reader);
  const before = await runReaders(page, [question]);
  const packet = { phone: "+447700900123" };
  assert.deepEqual(await fillWorkableWidgets(page, [question], packet), [{ key: "phone" }]);
  assert.equal(await page.locator('#input_phone').inputValue(), "7700 900123");
  const result = await check(page, [question], packet, before);
  assert.equal(result.statuses.phone, "match");
  assert.equal(result.pass, 1);
  assert.equal(await page.evaluate("window.submitted"), false);
}));

test("only locators scoped to the phone can become an international phone question", () => withPage(async page => {
  await openWorkableApplication(page);
  const wrapper = { ...phone, locator: '[data-ui=phone]' };
  const countryOnly = { ...phone, locator: '.iti__selected-country' };
  const unrelated = { ...phone, locator: '#input_phone, #firstname' };
  const [adapted, country, broad] = await adaptWorkablePhone(page, [wrapper, countryOnly, unrelated]);
  assert.match(adapted.label, /international format/);
  assert.equal(country, countryOnly);
  assert.equal(broad, unrelated);
}));

test("a national-only phone answer leaves the number and default country untouched", () => withPage(async page => {
  const split = { ...phone, locator: '#input_phone, [data-ui=phone] button.iti__selected-country' };
  const handled = await fillWorkableWidgets(page, [split], { phone: "07700 900123" });
  assert.equal(handled.length, 1);
  assert.equal(handled[0].key, "phone");
  assert.match(handled[0].reason ?? "", /country calling code/);
  assert.equal(await page.locator('#input_phone').inputValue(), "");
  assert.equal(await page.locator('.iti__selected-dial-code').textContent(), "+1");
}));

test("Workable clicks a custom radio wrapper and verifies the reader", () => withPage(async page => {
  const question = {
    key: "available", label: "Available?", kind: "choice" as const, required: true, options: ["Yes", "No"], locator: "#availability",
    reader: `return await page.locator('#availability [aria-checked="true"]').textContent();`,
  };
  assert.deepEqual(await fillWorkableWidgets(page, [question], { available: "Yes" }), [{ key: "available" }]);
  assert.deepEqual((await runReaders(page, [question])).available, { ok: true, value: "Yes" });
  assert.equal(await page.evaluate("window.submitted"), false);
}));

test("Workable fills only answered native fields and verifies attachment bytes", () => withPage(async page => {
  const questions = [
    { key: "given", label: "First name", kind: "text" as const, required: true, locator: "#firstname", reader: `return page.locator('#firstname').inputValue();` },
    { key: "family", label: "Last name", kind: "text" as const, required: true, locator: "#lastname", reader: `return page.locator('#lastname').inputValue();` },
    { key: "document", label: "Resume", kind: "file" as const, required: true, locator: '[data-ui="resume"]', reader: `return readFiles(page.locator('[data-ui="resume"]'));` },
  ];
  await openWorkableApplication(page);
  const before = await runReaders(page, questions);
  const dir = await mkdtemp(join(tmpdir(), "workable-fixture-"));
  try {
    const path = join(dir, "fixture.txt");
    const content = "Attachment fixture";
    await writeFile(path, content);
    const packet = { given: "Fixture", document: { file: "fixture.txt", sha256: createHash("sha256").update(content).digest("hex") } };
    assert.deepEqual(await fillWorkableWidgets(page, questions, packet, { document: path }), [{ key: "given" }, { key: "document" }]);
    const result = await check(page, questions, packet, before);
    assert.equal(result.pass, 1, JSON.stringify(result.statuses));
    assert.equal(result.statuses.family, "unchanged");
    assert.equal(await page.evaluate("window.submitted"), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
}));

test("Workable leaves a year-only date empty rather than inventing a month", () => withPage(async page => {
  const questions = await surveyWorkableProfile(page);
  const handled = await fillWorkableWidgets(page, questions, { education_school: ["Example School"], education_end_date: ["2018"] });
  assert.ok(handled.find(h => h.key === "education_end_date")?.reason);
  const after = await runReaders(page, questions);
  assert.deepEqual(after.education_end_date, { ok: true, value: [] });
  assert.deepEqual(after.education_school, { ok: true, value: ["Example School"] });
}));

test("Workable does not follow an Application link to another posting", () => withPage(async page => {
  assert.equal(await openWorkableApplication(page), false);
  assert.equal(page.url(), posting);
}, '<a href="/other/j/OTHER/apply/">Application</a>'));
