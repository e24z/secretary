// Run with: node --import tsx --test workspace/lever.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium, type Page } from "playwright-core";
import { check, runReaders } from "../src/checker";
import { adaptLeverQuestions, fillLeverLocation, isLeverJobBoard, leverLocationForFill } from "./lever";
import type { Question } from "./readers";

const question: Question = { key: "where", label: "Current location", kind: "text", required: true,
  locator: "#location-input", reader: "return (await page.locator('#location-input').inputValue());" };
const label = "Seattle, WA, USA";

async function withPage(run: (page: Page) => Promise<void>, suggestions = [label]) {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    await page.route("https://jobs.lever.co/fixture/apply", route => route.fulfill({ contentType: "text/html", body: `
      <form>
        <label>Current location <input class="location-input" id="location-input" name="location" required>
          <input id="selected-location" type="hidden" name="selectedLocation">
          <div class="dropdown-container" style="display:none">
            <div class="dropdown-results"></div><div class="dropdown-no-results" hidden>No locations found</div>
          </div>
        </label>
        <input id="other" value="unchanged">
        <button>Submit</button>
      </form>
      <script>
        const field = document.querySelector('#location-input');
        const hidden = document.querySelector('#selected-location');
        const dropdown = document.querySelector('.dropdown-container');
        const results = document.querySelector('.dropdown-results');
        const empty = document.querySelector('.dropdown-no-results');
        window.submissions = 0;
        document.querySelector('form').addEventListener('submit', event => { event.preventDefault(); window.submissions++; });
        field.addEventListener('input', () => { dropdown.style.display = 'flex'; });
        field.addEventListener('keydown', async () => {
          results.replaceChildren();
          empty.hidden = true;
          const response = await fetch('/searchLocations?text=' + encodeURIComponent(field.value));
          const rows = await response.json();
          empty.hidden = !!rows.length;
          for (const row of rows) {
            const el = document.createElement('div');
            el.className = 'dropdown-location';
            el.textContent = row.name;
            el.addEventListener('mousedown', () => {
              field.value = row.name;
              hidden.value = JSON.stringify(row);
              dropdown.style.display = 'none';
            });
            results.append(el);
          }
        });
        field.addEventListener('blur', () => {
          if (dropdown.style.display !== 'none') {
            dropdown.style.display = 'none';
            field.value = hidden.value = '';
          }
          results.replaceChildren();
        });
      </script>` }));
    await page.route("**/searchLocations?*", route => route.fulfill({ json: suggestions.map((name, i) => ({ name, id: `place-${i}` })) }));
    await page.goto("https://jobs.lever.co/fixture/apply");
    await run(page);
  } finally { await browser.close(); }
}

test("the Lever reader only recognizes the site's committed location", () => withPage(async page => {
  const questions = await adaptLeverQuestions(page, [question]);
  assert.match(questions[0].label, /complete location suggestion.*three-letter country code/);
  assert.equal(questions[0].kind, "text");
  assert.equal(questions[0].key, question.key);
  assert.equal(leverLocationForFill(questions), questions[0]);
  const field = page.locator(question.locator);
  await field.fill(label);
  const before = await runReaders(page, questions);
  assert.deepEqual(before.where, { ok: true, value: "" });

  assert.equal(await fillLeverLocation(page, questions[0], label), undefined);
  const result = await check(page, questions, { where: label }, before);
  assert.equal(result.statuses.where, "match");
  assert.equal(await page.locator("#other").inputValue(), "unchanged");
  assert.equal(await page.evaluate("window.submissions"), 0);

  // Editing while the dropdown is open can leave the prior hidden selection behind.
  await field.fill("Seattle");
  assert.notEqual(await page.locator("#selected-location").inputValue(), "");
  assert.deepEqual((await runReaders(page, questions)).where, { ok: true, value: "" });
}));

test("a native résumé parse keeps its country even when the displayed name is only the city", () => withPage(async page => {
  const questions = await adaptLeverQuestions(page, [question]);
  await page.evaluate(() => {
    document.querySelector<HTMLInputElement>("#location-input")!.value = "Halifax";
    document.querySelector<HTMLInputElement>("#selected-location")!.value = JSON.stringify({
      name: "Halifax", address: { city: "Halifax", country: { description: "", code: "CA" } },
    });
  });
  assert.deepEqual((await runReaders(page, questions)).where, { ok: true, value: "Halifax, CA" });
  assert.equal(await fillLeverLocation(page, questions[0], "Halifax, CA"), undefined);
  assert.equal(await page.locator(question.locator).inputValue(), "Halifax");
}));

test("the location filler does not select a different or ambiguous location", async () => {
  for (const options of [[], ["Seattle, WA", "Seattle, TX, USA"], [label, label]]) {
    await withPage(async page => {
      const questions = await adaptLeverQuestions(page, [question]);
      assert.match(await fillLeverLocation(page, question, label) ?? "", /No unique location suggestion/);
      assert.deepEqual((await runReaders(page, questions)).where, { ok: true, value: "" });
      assert.equal(await page.evaluate("window.submissions"), 0);
    }, options);
  }
});

test("plain text lookalikes and framed questions are not taken over", () => withPage(async page => {
  assert.equal(isLeverJobBoard("https://jobs.eu.lever.co/fixture/apply"), true);
  assert.equal(isLeverJobBoard("https://jobs.lever.co.example.test/fixture/apply"), false);
  const legacy = { ...question, reader: "return JSON.parse(await page.locator('#selected-location').inputValue()).name;" };
  assert.equal(leverLocationForFill([legacy]), legacy);
  assert.equal(leverLocationForFill([{ ...legacy, frame: "child" }]), undefined);
  assert.equal(leverLocationForFill([question]), undefined);
  await page.locator("#selected-location").evaluate(el => el.remove());
  assert.deepEqual(await adaptLeverQuestions(page, [question]), [question]);
}));
