// The fill: fills a form from a packet and stops before submit. The sealed core checks it at handover.

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { finishTool, frontPage, runAgent } from "./agent";
import { fillAshbyForm, isAshbyJobBoard } from "./ashby";
import { greenhouseEmbed, greenhouseFillBrief, greenhousePhoneQuestions, isGreenhouseJobBoard, observeGreenhouseAttachments } from "./greenhouse";
import { fillGreenhouseForm, fillGreenhousePhonePair } from "./greenhouse-form";
import type { Question } from "./readers";
import { fillWorkableWidgets, isWorkableJobBoard, workableFillBrief } from "./workable";

export const brief = `You are the filler. You fill a job application form from the applicant's packet.
The form is open in the browser. The packet is ./packet.json: answers keyed by question key; each document answer
gives the file's path. ./questions.json is the form's survey: each question's label, kind, options and locator.
Fill every question the packet answers and attach the documents. Change nothing the packet does not answer.
Never submit, never sign in. Stop before submit, then call finish, listing anything you could not fill and why.
The applicant checks the form and submits it.
If you learn something your skills do not say, write it to ./out/notes.md, never the applicant's answers.`;

export async function fill(job: { url: string; questions: Question[]; packet: Record<string, unknown>; files: Record<string, string> },
  config: { model: string; reasoning: string }, cwd: string) {
  const page = await frontPage();
  const greenhouse = isGreenhouseJobBoard(job.url) ? page : await greenhouseEmbed(page,
    job.questions.some(q => q.frame?.includes("greenhouse.io/embed/job_app")));
  type Unfilled = { key: string; reason: string };
  const phoneKeys = new Set<string>();
  let completePhone: (() => Promise<Unfilled[]>) | undefined;
  const workable = isWorkableJobBoard(job.url);
  let workableHandled: { key: string; reason?: string }[] = [];
  if (greenhouse) {
    const handover = await fillGreenhouseForm(page, job.questions, job.packet, job.files, greenhouse);
    if (handover) return handover;
    if (Object.keys(job.files).length) await observeGreenhouseAttachments(greenhouse);
    const pair = await greenhousePhoneQuestions(greenhouse, job.questions);
    if (pair && typeof job.packet[pair.phone.key] === "string" && typeof job.packet[pair.country.key] === "string") {
      phoneKeys.add(pair.phone.key);
      phoneKeys.add(pair.country.key);
      completePhone = () => fillGreenhousePhonePair(page, pair, job.packet, greenhouse);
    }
  } else if (isAshbyJobBoard(job.url)) {
    const handover = await fillAshbyForm(page, job.questions, job.packet, job.files);
    if (handover) return handover;
  } else if (workable) {
    workableHandled = await fillWorkableWidgets(page, job.questions, job.packet, job.files).catch(() => []);
    const handledKeys = new Set(workableHandled.map(item => item.key));
    if (handledKeys.size && Object.keys(job.packet).every(key => handledKeys.has(key))) {
      return { unfilled: workableHandled.filter(item => item.reason), closed: "" };
    }
  }

  const packet: Record<string, unknown> = { ...job.packet };
  for (const [key, path] of Object.entries(job.files)) packet[key] = { ...(packet[key] as object), path };
  for (const key of phoneKeys) delete packet[key];
  await writeFile(join(cwd, "packet.json"), JSON.stringify(packet, null, 1));
  await writeFile(join(cwd, "questions.json"), JSON.stringify(job.questions, null, 1));

  let phoneUnfilled: Unfilled[] = [];
  const finish = finishTool("Hand over: the form is filled and you stopped before submit.", { type: "object", properties: {
    unfilled: { type: "array", items: { type: "object", properties: { key: { type: "string" }, reason: { type: "string" } } } },
    closed: { type: "string", description: "only if the posting is closed: what the page says" } } }, async ({ closed }) => {
    // Run before the agent disconnects from Chrome, and only on a form it is handing over.
    if (completePhone && !closed) phoneUnfilled = await completePhone();
    return null;
  });
  const phoneNote = completePhone ? "\nLeave #phone and #country alone; Secretary fills and verifies that pair when you hand over." : "";
  await runAgent({ ...config, cwd, skills: `${import.meta.dirname}/skills`, browser: true, tools: [finish.tool],
    prompt: `${brief}${greenhouse ? greenhouseFillBrief : workable ? workableFillBrief : ""}${workableHandled.length
      ? `\nWorkable fields already processed (do not re-enter them): ${JSON.stringify(workableHandled)}. Only entries here with a reason belong in unfilled. Do not list keys absent from the packet.` : ""}${phoneNote}\n\nTask: fill the form at ${job.url}, open in the browser, from ./packet.json.` }, finish.done);
  if (!finish.done()) throw new Error("the filler stopped without handing over");
  const handover = finish.value() as { unfilled?: Unfilled[]; closed?: string };
  if (!completePhone || handover.closed) return handover;
  return { ...handover, unfilled: [...(handover.unfilled ?? []).filter(({ key }) => !phoneKeys.has(key)), ...phoneUnfilled] };
}
