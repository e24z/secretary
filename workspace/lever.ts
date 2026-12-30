import type { Page } from "playwright-core";
import { runReader, type Question } from "./readers";

const input = 'input#location-input.location-input[name="location"]';
const selected = 'input#selected-location[type="hidden"][name="selectedLocation"]';
const options = ".dropdown-results .dropdown-location";
const working = ".resume-upload-working";
const fullLabel = " — copy the complete location suggestion as shown, including all regions and the three-letter country code (e.g. Seattle, WA, USA)";

export function isLeverJobBoard(url: string): boolean {
  return /^jobs(\.eu)?\.lever\.co$/.test(new URL(url).hostname);
}

/** A lookup, not a free-text answer or a finite select. The dropdown can hold a stale selection while editing. */
const locationReader = `const field = page.locator(${JSON.stringify(input)});
if (!(await field.isVisible())) return null;
return field.evaluate(el => {
  const hidden = el.parentElement?.querySelector(${JSON.stringify(selected)});
  const dropdown = el.parentElement?.querySelector('.dropdown-container');
  if (!hidden?.value || (dropdown && getComputedStyle(dropdown).display !== 'none')) return '';
  try {
    const value = JSON.parse(hidden.value);
    if (typeof value?.name !== 'string' || value.name !== el.value) return '';
    // Suggestions have a full name. Résumé parsing can store a bare city and a separate country.
    const address = value.address;
    if (!value.id && address?.city === value.name) {
      const country = address.country?.description || address.country?.code || address.CountryCode;
      if (typeof country === 'string' && country.trim()) return value.name + ', ' + country.trim();
    }
    return value.name;
  } catch { return ''; }
});`;

export const leverSurveyBrief = `
On a Lever job board, if #location-input is paired with #selected-location, record it as one text question
with locator #location-input, not as a select. The survey tool will supply its committed-value reader and
applicant-facing label. If probing the lookup, type real keystrokes to trigger suggestions, then choose one.
For native selects, read all available options from the DOM (including long lists), not a screenshot sample.
`;

function leverLocationQuestion(questions: Question[]): Question | undefined {
  const matches = questions.filter(q => !q.frame && !q.revealedBy?.key && !q.multiple && q.locator === "#location-input");
  return matches.length === 1 ? matches[0] : undefined;
}

/** Recognize both adapted surveys and older surveys that already identified the hidden selection. */
export function leverLocationForFill(questions: Question[]): Question | undefined {
  const q = leverLocationQuestion(questions);
  return q?.kind === "text" && q.reader.includes("#selected-location") ? q : undefined;
}

async function locationWidget(page: Page) {
  const field = page.locator(input);
  const group = field.locator("..");
  if (await field.count() !== 1 || !await field.isVisible() || await group.locator(selected).count() !== 1 ||
      await group.locator(".dropdown-results").count() !== 1) return null;
  return { field, group };
}

export async function adaptLeverQuestions(page: Page, questions: Question[]): Promise<Question[]> {
  const location = leverLocationQuestion(questions);
  if (!location || !await locationWidget(page)) return questions;
  return questions.map(q => q === location ? { ...q, kind: "text", multiple: false, options: [],
    label: q.label.endsWith(fullLabel) ? q.label : q.label + fullLabel, reader: locationReader } : q);
}

const normalize = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

/** Commit an exact suggestion with the site's own UI, and verify it after blur. Never submit or write hidden state. */
export async function fillLeverLocation(page: Page, question: Question, answer: string): Promise<string | undefined> {
  const widget = await locationWidget(page);
  if (!widget) return "The location lookup is not available.";
  const { field, group } = widget;
  const want = answer.trim();
  const alreadySet = async () => {
    const read = await runReader(page, { ...question, reader: locationReader });
    return read.ok && typeof read.value === "string" && normalize(read.value) === normalize(want);
  };
  try {
    if (!want) {
      await field.fill("");
      await field.blur();
      return await alreadySet() ? undefined : "The location could not be cleared.";
    }
    // The résumé parser can update the hidden selection independently of the visible field.
    await page.locator(working).waitFor({ state: "hidden", timeout: 10_000 });
    if (await alreadySet()) return;
    if (want.length > 100) return "The location exceeds the lookup's 100-character limit.";

    const visible = group.locator(`${options}:visible`);
    const fetch = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === new URL(page.url()).origin && url.pathname === "/searchLocations" && url.searchParams.get("text") === want;
    }, { timeout: 6_000 }).catch(() => null);
    await field.fill(want, { timeout: 2_000 });
    // fill() opens the dropdown; Lever searches on keydown, not on input. Trigger one search for the whole label.
    await field.press("Shift", { timeout: 2_000 });
    const response = await fetch;
    if (!response?.ok()) return "The location lookup did not return results.";
    await visible.first().or(group.locator(".dropdown-no-results:visible")).waitFor({ timeout: 2_000 });
    const labels = await visible.allTextContents();
    const matches = labels.filter(label => normalize(label) === normalize(want));
    if (matches.length !== 1) return "No unique location suggestion matched the full answer. Use the complete label as shown, including the three-letter country code.";
    const choice = visible.and(group.getByText(matches[0], { exact: true }));
    await choice.click({ timeout: 2_000 });
    await field.blur();
    return await alreadySet() ? undefined : "The location suggestion was not saved.";
  } catch {
    return "The location lookup could not be completed.";
  } finally {
    await field.blur({ timeout: 1_000 }).catch(() => {});
  }
}
