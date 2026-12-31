// The survey: finds out what a form asks, and writes a reader for each question.
// Its output is the observation: the form's schema, and the checker's eyes.

import { runReader, type Question } from "./readers";
import { emit, finishTool, frontPage, runAgent } from "./agent";
import { adaptGreenhouseQuestions, greenhouseEmbed, greenhouseSurveyBrief, isGreenhouseJobBoard } from "./greenhouse";
import { surveyGreenhouseForm } from "./greenhouse-form";
import { adaptLeverQuestions, isLeverJobBoard, leverSurveyBrief } from "./lever";
import { adaptWorkablePhone, isWorkableJobBoard, surveyWorkableProfile } from "./workable";

export const brief = `You are the surveyor. You find out everything a job application form asks.
The form is open in the browser. Explore the whole form: every question, its options, which answers reveal more
questions, which are required, which take a file. You may type and click to explore, including filling the form to
reveal hidden questions. Never submit, never sign in.

For each question, record:
- key: stable snake_case name; label: the wording; kind: text, select, choice or file; required; multiple;
- options: the complete, nonempty list of labels the applicant sees (select and choice). Use text for a
  lookup with no fixed list; its reader must return the committed answer, not the uncommitted search query;
- revealedBy: { key, values } when the question only shows after another answer;
- frame: a substring of the iframe's URL, if the question is inside one;
- locator: a Playwright selector covering the question's controls;
- reader: the body of an async function, with \`page\` (the frame, if given) and \`readFiles(locator)\` in scope,
  that returns the question's current answer: a string, a list of strings, or readFiles(...) for a file;
  "" or [] when empty; null when the question is not shown.

The checker runs your readers to score every fill, so a wrong reader means a wrong score.
finish runs each reader on the page and tells you which to fix. If the posting is closed or there is no form,
call finish with closed set to what the page says.
If you learn something your skills do not say, write it to ./out/notes.md: it is kept with the run.`;

/** Every question's reader works on the page as it is now. */
export async function checkQuestions(questions: Question[] | undefined): Promise<string[]> {
  if (!questions?.length) return ["no questions"];
  const problems: string[] = [];
  const keys = new Set<string>();
  for (const q of questions) {
    if (keys.has(q.key)) problems.push(`${q.key}: duplicate key`);
    keys.add(q.key);
    if ((q.kind === "select" || q.kind === "choice") && !q.options?.length) problems.push(`${q.key}: needs options`);
    if (!q.locator || !q.reader) { problems.push(`${q.key}: needs a locator and a reader`); continue; }
    const read = await runReader(await frontPage(), q);
    if (!read.ok) problems.push(`${q.key}: reader failed: ${read.error}`);
    else if (read.value === null && !q.revealedBy) problems.push(`${q.key}: reader found nothing, and the question is not conditional`);
  }
  return problems;
}

export async function survey(job: { url: string }, config: { model: string; reasoning: string }, cwd: string) {
  const page = await frontPage();
  const board = isGreenhouseJobBoard(job.url);
  let greenhouse = board ? page : await greenhouseEmbed(page);
  if (greenhouse) {
    let questions: Question[] | null = null;
    try {
      questions = await surveyGreenhouseForm(greenhouse);
    } catch {
      // A visible embed can still have inactive controls on its first load. Retry once on a clean document.
      if (!board) {
        emit({ greenhouse: "embedded survey interaction failed; retrying after reload" });
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
        greenhouse = await greenhouseEmbed(page, true);
        if (greenhouse) questions = await surveyGreenhouseForm(greenhouse).catch(() => null);
      }
    }
    if (questions && !(await checkQuestions(questions)).length) return { questions };
    if (!board) emit({ greenhouse: "embedded form needs the generic survey" });
  }
  const workable = isWorkableJobBoard(job.url);
  const lever = isLeverJobBoard(job.url);
  const profile = workable ? await surveyWorkableProfile(await frontPage()).catch(() => []) : [];
  const profileKeys = new Set(profile.map(q => q.key));
  const experience = profileKeys.has("experience_title");
  const education = profileKeys.has("education_school");
  const knownSections = [education && "Education", experience && "Experience"].filter(Boolean).join(" and ");
  let result: { questions?: Question[]; closed?: string } = {};
  const string = { type: "string" };
  const strings = { type: "array", items: string };
  const finish = finishTool("Finish the survey with every question of the form, or with closed if there is no form to survey.",
    { type: "object", properties: { questions: { type: "array", items: { type: "object", properties: {
      key: string, label: string, kind: { ...string, enum: ["text", "select", "choice", "file"] },
      required: { type: "boolean" }, multiple: { type: "boolean" }, options: strings, frame: string,
      revealedBy: { type: "object", properties: { key: string, values: strings }, required: ["key", "values"] },
      locator: string, reader: string,
    }, required: ["key", "label", "kind", "required", "locator", "reader"] } }, closed: string } },
    async ({ questions, closed }) => {
      if (closed) { result = { closed }; return null; }
      for (const q of questions ?? []) if (!q.revealedBy?.key) delete q.revealedBy; // left blank: the question is always shown
      const current = await frontPage();
      const scope = board ? current : await greenhouseEmbed(current);
      let adapted = scope && questions?.length ? await adaptGreenhouseQuestions(scope, questions) : questions;
      if (workable && adapted) {
        const other = adapted.filter((q: Question) => !profileKeys.has(q.key) && !(experience && q.key === "experience_current"));
        adapted = [...await adaptWorkablePhone(await frontPage(), other), ...profile];
      }
      if (lever && adapted) adapted = await adaptLeverQuestions(current, adapted);
      const problems = await checkQuestions(adapted);
      if (problems.length) return `Not finished. Fix these, then call finish again with the full question list:\n${problems.join("\n")}`;
      result = { questions: adapted };
      return null;
    });
  await runAgent({ ...config, cwd, skills: `${import.meta.dirname}/skills`, browser: true, tools: [finish.tool],
    prompt: `${brief}${greenhouse ? greenhouseSurveyBrief : lever ? leverSurveyBrief : ""}${knownSections ? `\nThe standard Workable ${knownSections} editors have already been surveyed by code. Do not open or record those specific editors; survey every other question as usual.` : ""}\n\nTask: survey the form at ${job.url}, open in the browser.` }, finish.done);
  if (!finish.done()) throw new Error("the surveyor stopped without finishing");
  return result;
}
