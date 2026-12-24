// The entry the sealed core runs for every survey and fill (the contract):
//   env ROLE (survey | fill), JOB (job.json: url, and for a fill questions, packet, files), OUT (write the result here),
//   FILES_OUT (a folder: anything written there is kept with the run), CDP_URL (Chrome, at the form),
//   INFERENCE_BASE_URL (the model endpoint).
//   It holds no secrets, and for an applicant's fill the box reaches only the form's own hosts and the model
//   (convex/shared/reach.ts). A crash, a non-zero exit or running past 30 minutes is a failed run, counted against the version.
//   Print a line {"spent": {"model", "input", "cached", "output", "usd"}} for each model call (input counts cached tokens too):
//   that is how the run's cost is known (agent.ts does it).
//   survey -> { questions } or { closed };  fill -> { unfilled } (and leave the filled form open), or { closed }.
// Everything in this folder is the researcher's to change.

import { readFile, writeFile } from "node:fs/promises";
import { survey } from "./survey";
import { fill } from "./fill";

const job = JSON.parse(await readFile(process.env.JOB!, "utf8"));
const config = JSON.parse(await readFile(new URL("./config.json", import.meta.url), "utf8"));
const role = process.env.ROLE as "survey" | "fill";
const result = role === "survey" ? await survey(job, config.survey, process.cwd()) : await fill(job, config.fill, process.cwd());
await writeFile(process.env.OUT!, JSON.stringify(result));
process.exit(0);
