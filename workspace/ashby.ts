import type { Locator, Page } from "playwright-core";
import { runReader, type Question } from "./readers";

const TIMEOUT = 4_000;
const TEXT = 'textarea,input:is([type=text],[type=email],[type=tel],[type=url],:not([type]))';
const FILE = '.ashby-application-form-input-file input[type=file][id]:not([multiple])';
const YES_NO = '.ashby-application-form-input-yesno';
const norm = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();

export const isAshbyJobBoard = (url: string) => new URL(url).hostname === 'jobs.ashbyhq.com';

type Action = { run: () => Promise<void>; matches: () => Promise<boolean> };

async function action(page: Page, q: Question, value: unknown, path?: string): Promise<Action | null> {
  if (q.frame || q.revealedBy?.key || q.multiple) return null;
  const field = page.locator(q.locator);
  let control: Locator;
  let run: Action['run'];
  if (q.kind === 'text' && typeof value === 'string') {
    control = field.and(page.locator(TEXT));
    run = () => control.fill(value, { timeout: TIMEOUT });
  } else if (q.kind === 'file' && path && typeof (value as { sha256?: unknown } | null)?.sha256 === 'string') {
    // Use the question's native attachment, never the resume-autofill widget.
    control = field.and(page.locator(FILE));
    run = () => control.setInputFiles(path, { timeout: TIMEOUT });
  } else if (q.kind === 'choice' && typeof value === 'string' && ['yes', 'no'].includes(norm(value))) {
    const group = await field.evaluateAll((els, group) => {
      const parent = els[0]?.closest(group);
      return els.length === 2 && !!parent && els.every(el => el.closest(group) === parent &&
        el instanceof HTMLButtonElement && (!el.form || el.type === 'button') && el.matches('[data-option][aria-pressed]'));
    }, YES_NO);
    if (!group || !q.options?.some(option => norm(option) === norm(value))) return null;
    control = field.filter({ hasText: norm(value) === 'yes' ? /^\s*yes\s*$/i : /^\s*no\s*$/i });
    run = async () => {
      if (await control.getAttribute('aria-pressed', { timeout: TIMEOUT }) !== 'true') await control.click({ timeout: TIMEOUT });
    };
  } else return null;
  if (await control.count() !== 1 || (q.kind !== 'file' && !await control.isVisible())) return null;

  return { run, matches: async () => {
    const after = await runReader(page, q);
    if (!after.ok) return false;
    if (q.kind === 'file') {
      const sha = (value as { sha256: string }).sha256;
      return Array.isArray(after.value) && after.value.some(file => file?.sha256 === sha);
    }
    return typeof after.value === 'string' && typeof value === 'string' && norm(after.value) === norm(value);
  } };
}

/** Pass the survey's actual selectors and packet values to Playwright without rewriting them. For an
 * unsupported control or a failed interaction, let the agent finish with the same packet. */
export async function fillAshbyForm(page: Page, questions: Question[], packet: Record<string, unknown>, files: Record<string, string>) {
  try {
    const plan: Action[] = [];
    for (const [key, value] of Object.entries(packet)) {
      const q = questions.find(q => q.key === key);
      const step = q && await action(page, q, value, files[key]);
      if (!step) return null;
      plan.push(step);
    }
    for (const step of plan) {
      if (!await step.matches()) await step.run();
    }
    for (const step of plan) {
      if (!await step.matches()) return null;
    }
    return { unfilled: [] };
  } catch { return null; }
}
