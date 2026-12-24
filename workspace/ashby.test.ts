// Run with: node --import tsx --test workspace/ashby.test.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { check, runReaders } from '../src/checker';
import { fillAshbyForm } from './ashby';
import type { Question } from './readers';

// Similar IDs expose any rewriting or guessing of the surveyed locators.
const id = '1c2a0000-0000-4000-8000-000000000001';
const text = `[id="${id}"]`;
const extra = `[id="${id.slice(0, -1)}2"]`;
const file = '#_systemfield_resume';
const buttons = '.ashby-application-form-input-yesno button[data-option]';
const inputReader = (locator: string) => `return page.locator(${JSON.stringify(locator)}).inputValue();`;
const questions: Question[] = [
  { key: 'story', label: 'Story', kind: 'text', required: true, locator: text, reader: inputReader(text) },
  { key: 'extra', label: 'Extra', kind: 'text', required: false, locator: extra, reader: inputReader(extra) },
  { key: 'available', label: 'Available?', kind: 'choice', required: true, locator: buttons, options: ['Yes', 'No'],
    reader: `return (await page.locator('${buttons}[aria-pressed=true]').allTextContents())[0] ?? '';` },
  { key: 'resume', label: 'Resume', kind: 'file', required: true, locator: file, reader: `return readFiles(page.locator('${file}'));` },
];

async function withPage(run: (page: Page) => Promise<void>) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<form>
      <div class="ashby-application-form-autofill-input-root"><input id="autofill" type="file"/></div>
      <textarea id="${id}"></textarea><input id="${id.slice(0, -1)}2" value="Leave this alone">
      <div class="ashby-application-form-input-yesno">
        <button data-option="true" type="button" aria-pressed="false">Yes</button>
        <button data-option="false" type="button" aria-pressed="false">No</button>
      </div>
      <div class="ashby-application-form-input-file"><input id="_systemfield_resume" type="file" hidden></div>
      <button type="submit">Submit</button>
    </form><script>
      window.submitted = false;
      document.querySelector('form').addEventListener('submit', event => { event.preventDefault(); window.submitted = true; });
      document.querySelectorAll('button[data-option]').forEach(button => button.onclick = () => {
        document.querySelectorAll('button[data-option]').forEach(el => el.setAttribute('aria-pressed', String(el === button)));
      });
    </script>`);
    await run(page);
  } finally { await browser.close(); }
}

test('Ashby fills recorded controls directly, preserving untouched questions and avoiding autofill', () => withPage(async page => {
  const dir = await mkdtemp(join(tmpdir(), 'ashby-test-'));
  try {
    const contents = 'synthetic resume';
    const path = join(dir, 'sample.txt');
    await writeFile(path, contents);
    const packet = { story: 'Sample answer\nWith another line', available: 'Yes',
      resume: { file: 'sample.txt', sha256: createHash('sha256').update(contents).digest('hex') } };
    const before = await runReaders(page, questions);
    assert.deepEqual(await fillAshbyForm(page, questions, packet, { resume: path }), { unfilled: [] });
    const result = await check(page, questions, packet, before);
    assert.equal(result.pass, 1);
    assert.equal(result.statuses.extra, 'unchanged');
    assert.equal(await page.locator('#autofill').inputValue(), '');
    assert.equal(await page.evaluate('window.submitted'), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
}));

test('Ashby defers to the agent before touching an unsupported plan', () => withPage(async page => {
  for (const q of [
    { ...questions[2], locator: 'form button' },
    { ...questions[2], revealedBy: { key: 'story', values: ['a'] } },
    { ...questions[2], locator: '#missing' },
  ]) {
    assert.equal(await fillAshbyForm(page, [questions[0], q], { story: 'Sample', available: 'Yes' }, {}), null);
    assert.equal(await page.locator(text).inputValue(), '');
    assert.equal(await page.evaluate('window.submitted'), false);
  }
}));
