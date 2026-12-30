import type { Frame, Page } from "playwright-core";
import type { Question } from "./readers";

export function isGreenhouseJobBoard(url: string): boolean {
  return /^(boards|job-boards)(\.eu)?\.greenhouse\.io$/.test(new URL(url).hostname);
}

export type GreenhouseScope = Page | Frame;

const embedPath = "/embed/job_app";
const embedHosts = ["boards.greenhouse.io", "job-boards.greenhouse.io", "boards.eu.greenhouse.io", "job-boards.eu.greenhouse.io"];
const embedSelector = embedHosts.flatMap(host => {
  const src = `https://${host}${embedPath}`;
  return [`iframe[src="${src}"]`, `iframe[src^="${src}?"]`];
}).join(",");

function embeddedFrames(page: Page): Frame[] {
  return page.frames().filter(frame => {
    if (frame === page.mainFrame() || !frame.url().startsWith("https://")) return false;
    const url = new URL(frame.url());
    return embedHosts.includes(url.host) && url.pathname === embedPath;
  });
}

/** The enclosing page can finish loading while its application frame is still navigating. */
export async function greenhouseEmbed(page: Page, waitForEmbed = false): Promise<Frame | undefined> {
  const declared = page.locator(embedSelector);
  const count = await declared.count();
  let frames = embeddedFrames(page);
  if (frames.length > 1 || count > 1) return undefined;
  if (frames.length === 1) return frames[0];
  if (!waitForEmbed && !count) return undefined;
  await page.waitForEvent("framenavigated", { predicate: frame => embeddedFrames(page).includes(frame), timeout: 8_000 })
    .catch(() => {});
  frames = embeddedFrames(page);
  return frames.length === 1 && await declared.count() <= 1 ? frames[0] : undefined;
}

export function greenhouseFrameKey(scope: GreenhouseScope): string | undefined {
  if ("mainFrame" in scope) return undefined;
  const url = new URL(scope.url());
  return `${url.host}${url.pathname}`;
}

const CITY = "#candidate-location";
const uploadGroup = (id: string) => `.file-upload[aria-labelledby="upload-label-${id}"]`;

/** Find the site's built-in phone pair, not a custom question about phone or country. */
export async function greenhousePhoneQuestions(page: GreenhouseScope, questions: Question[]) {
  const frame = greenhouseFrameKey(page);
  const questionAt = (locator: string, kind: Question["kind"]) => questions.find(q =>
    q.locator === locator && q.kind === kind && (q.frame || undefined) === frame && !q.multiple && !q.revealedBy?.key);
  const phone = questionAt("#phone", "text");
  const country = questionAt("#country", "select");
  if (!phone || !country) return null;
  const widget = page.locator("form#application-form.application--form fieldset.phone-input").filter({
    has: page.locator(".phone-input__country input#country.select__input[role=combobox]"),
  });
  if (await widget.count() !== 1 || !await widget.locator("input#phone").isVisible() ||
      !await widget.locator("#country").isVisible()) return null;
  return { phone, country };
}

// Reselecting the country can insert spaces or punctuation. Preserve every national digit, including leading zeroes.
const nationalPhoneReader = `const field = page.locator('#phone');
return await field.isVisible() ? (await field.inputValue()).replace(/[\\s().-]/g, '') : null;`;
export function nationalPhoneQuestion(q: Question): Question {
  if (q.reader === nationalPhoneReader) return q;
  return { ...q, label: `${q.label} — enter the national number as digits only (no + or country calling code; include the domestic prefix if used)`,
    reader: nationalPhoneReader };
}

export const greenhouseSurveyBrief = `
On a Greenhouse job board (including inside an embedded application iframe):
- For an embed, give each question its frame URL substring without any query parameters.
- If #candidate-location is shown, it is a city autocomplete, not a finite select. Record it with key
  location_city, locator #candidate-location and kind text (no options). Probe with a sample city and commit a
  result to learn its full label and to exercise the page's lookup requests. Don't use typed search text as a read.
  Keep the original question label; the survey tool will add applicant-facing instructions.
- For the built-in phone widget, record the country select (locator #country) and national number
  (locator #phone) separately. The survey tool will add applicant-facing instructions for the number.
- For a .file-upload group, record a single file question (not a separate one for the alternative manual entry).
  Use the exact native input ID as locator (e.g. #resume or #cover_letter). When the page uploads attachments,
  exercise the native attachment path with a harmless test file, wait for the UI to confirm it, then remove it.
  This lets the core see the upload host needed by a guarded fill. Do not use any cloud picker or submit.
`;

export const greenhouseFillBrief = `
On a Greenhouse job board (including inside an embedded application iframe):
- For searchable dropdowns, open the specific control and click the exact option in its listbox. Filling the
  input and pressing Enter without an open menu does not select it. Verify the committed label or selected chip.
- For #candidate-location, search by city name (the part before the first comma). Wait for the results scoped to
  its own listbox and click the option matching the packet's full location label. If needed, refine the search
  with the supplied region or country. Do not guess if the location is ambiguous. Verify the committed label in
  the enclosing .select__control .select__single-value, not the query in the input.
- If you are handling both country and phone, select the country, enter the number, then verify both.
  The number can automatically change the country. If it does, reselect the exact country and check the digits again.
- Attach documents via setInputFiles on the native input within the question's .file-upload group. Wait for the
  upload progress to finish and the group to show the attached filename before handing over. Do not use the
  manual text box or cloud pickers for a packet document.
`;

/** Adapt widgets whose UI state isn't captured by a plain input reader. Other questions stay agent-defined. */
export async function adaptGreenhouseQuestions(page: GreenhouseScope, questions: Question[]): Promise<Question[]> {
  const phonePair = await greenhousePhoneQuestions(page, questions);
  const frame = greenhouseFrameKey(page);
  return Promise.all(questions.map(async (q) => {
    if ((q.frame || undefined) !== frame) return q;
    if (q === phonePair?.phone) return nationalPhoneQuestion(q);
    if (q.locator === CITY && await page.locator(`input${CITY}[role=combobox]`).count() === 1) {
      const { options: _, ...text } = q;
      return { ...text, kind: "text", multiple: false,
        label: `${q.label} — enter the full autocomplete label (city, region, country)`,
        reader: `const city = page.locator(${JSON.stringify(CITY)});
if (!(await city.isVisible())) return null;
return city.evaluate(e => e.closest('.select__control')?.querySelector('.select__single-value')?.textContent?.trim() ?? '');` };
    }
    const id = ["resume", "cover_letter"].find(id => q.locator === `#${id}` || q.locator === uploadGroup(id));
    if (!id || q.kind !== "file") return q;
    const group = uploadGroup(id);
    if (await page.locator(group).count() !== 1) return q;
    return { ...q, locator: group, reader: `const group = page.locator(${JSON.stringify(group)});
if (!(await group.isVisible())) return null;
return group.evaluate(async el => {
  const name = el.querySelector('.file-upload__filename p');
  const file = name && window.__secretaryGreenhouseAttachments?.get(name);
  if (!file || name.textContent.trim() !== file.name) return [];
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  const sha256 = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  return [{ name: file.name, sha256 }];
});` };
  }));
}

/** Greenhouse removes the native file input while uploading. Retain the actual user-selected File in the
 * page, keyed by the filename node that the site renders on success. A pending/failed upload, a removed
 * attachment, or a filename without a corresponding input change cannot match the packet. */
export async function observeGreenhouseAttachments(page: GreenhouseScope): Promise<void> {
  await page.evaluate(() => {
    const w = window as Window & { __secretaryGreenhouseAttachments?: WeakMap<Element, File> };
    if (w.__secretaryGreenhouseAttachments) return;
    const attached = w.__secretaryGreenhouseAttachments = new WeakMap<Element, File>();
    const pending = new WeakMap<Element, MutationObserver>();
    document.addEventListener("change", (event) => {
      const input = event.target;
      if (!(input instanceof HTMLInputElement) || input.type !== "file") return;
      const group = input.closest(".file-upload");
      if (!group || !["resume", "cover_letter"].includes(input.id) ||
          group.getAttribute("aria-labelledby") !== `upload-label-${input.id}`) return;
      pending.get(group)?.disconnect();
      pending.delete(group);
      const file = input.files?.[0];
      if (!file) return;
      const prior = group.querySelector(".file-upload__filename p");
      const observer = new MutationObserver(() => {
        const name = group.querySelector(".file-upload__filename p");
        if (!name || name === prior || name.textContent?.trim() !== file.name) return;
        attached.set(name, file);
        observer.disconnect();
        pending.delete(group);
      });
      pending.set(group, observer);
      observer.observe(group, { childList: true, subtree: true, characterData: true });
    }, { capture: true });
  });
}
