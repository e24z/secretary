// Each incident (incidents.ts) as an issue on GitHub, kept in step once a minute;
// and, on the same beat, what the base branch is now. Verdicts on pull requests are said here too.
//
// The repository may be public. A form nobody is applying on is named, with its address and what the survey reported. A form the
// owner is applying on is not: its issue says which application system, and nothing that says which employer. The title given here is only the first one:
// a researcher who finds the cause says it there instead. The core closes a survey incident after a successful reading, and
// a fill incident after a kept synthetic fix becomes current. Researchers do not receive private fill records.

import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, type ActionCtx } from "../shared/functions";
import { sharedSystem } from "../shared/forms";
import { BASE, changesResearcher, comment, commit, github, onGitHub, REPO, setExam } from "../shared/repo";

export interface IssueFacts {
  id: string; kind?: "survey" | "fill"; status: "open" | "rereading" | "closed"; url: string; system: string; version: string; problem: string;
  failures: number; sessions: number; openedAt: number; resolution: string | null; issue: number | null; private: boolean;
}

export function issueTitle(i: IssueFacts) {
  const u = new URL(i.url), system = sharedSystem(i.url);
  const form = i.private ? `a form${system ? ` on ${system}` : ""}` : `${u.host}${u.pathname}`;
  return `Secretary cannot ${i.kind === "fill" ? "complete a fill on" : "read"} ${form}`.slice(0, 200);
}

export function issueBody(i: IssueFacts) {
  return [
    i.kind === "fill" ? "Secretary encountered a filling failure. Reproduce using synthetic data only."
      : "Secretary's current version cannot read this application form.",
    "",
    `- Form: ${i.private ? "left out, because the owner is applying there" : i.url}`,
    `- Application system: ${i.private ? sharedSystem(i.url) ?? "the employer's own" : i.system}`,
    `- Failing version: ${i.version.slice(0, 10)}`,
    `- Failed ${i.kind === "fill" ? "fills" : "surveys"}: ${i.failures}`,
    `- Research sessions so far: ${i.sessions}`,
    `- Opened: ${new Date(i.openedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`,
    "",
    ...(i.private ? [] : [i.kind === "fill" ? "What the core reported:" : "What the last survey reported:", "",
      "```", i.problem.replace(/```/g, "'''").slice(0, 1500), "```", ""]),
    i.kind === "fill"
      ? "Pull requests should say `Refs #<this issue>`. The core closes a fill incident when a synthetic fix passes the keep rule and its exact tree is current, or the listing closes."
      : "Pull requests that work on this say `Refs #<this issue>`, not `Fixes`. Only Secretary's core closes this issue: once the form reads in production, or its listing closes.",
    "",
    `<!-- secretary-incident: ${i.id} -->`,
  ].join("\n");
}

/** On the pull request: what the evaluation says and, once it is decided (`kept`), the status that lets GitHub merge it or not, and
 * the label `kept`. A kept change to the researcher itself waits for the owner: the exam says nothing about it. */
export const verdict = internalAction({
  args: { pr: v.number(), sha: v.string(), text: v.string(), kept: v.optional(v.boolean()) },
  handler: async (_, { pr, sha, text, kept }) => {
    if (kept !== undefined) try {
      const owners = kept && await changesResearcher(sha);
      await setExam(sha, owners ? "pending" : kept ? "success" : "failure", owners ? "Passed. It changes the researcher itself, so the owner merges it"
        : kept ? "Passed: fixes its form and breaks no other" : "Not kept: the reasons are on the pull request");
      if (owners) text += "\n\nIt changes the researcher itself, which the exam does not test, so the owner decides whether to merge it.";
    } catch (e) { text += `\n\nSetting its status failed, so GitHub will not merge it: ${(e as Error).message}`; }
    if (kept) await github(`/repos/${REPO}/issues/${pr}/labels`, { body: { labels: ["kept"] } }).catch((e) => { text += `\n\nLabelling it failed: ${e.message}`; });
    await comment(pr, text);
  },
});

export const sync = internalAction({
  args: {},
  handler: async (ctx) => {
    if (!onGitHub() || !process.env.SECRETARY_IMAGE) return; // off (shared/lib.ts): a copy that is not in use leaves GitHub alone
    await readBase(ctx);
    await syncIssues(ctx);
  },
});

/** The base branch as GitHub has it now, and the fill fixes that are part of it since they were merged. */
async function readBase(ctx: ActionCtx) {
  const base = await commit(BASE);
  await ctx.runMutation(internal.improve.lab.setBase, { sha: base.sha }); // does nothing when it has not moved
  for (const fix of await ctx.runQuery(internal.improve.incidents.keptFillFixes, {}))
    if ((await commit(fix.candidate)).tree === base.tree) await ctx.runMutation(internal.improve.incidents.confirmFillFix, { evaluationId: fix.evaluationId, base: base.sha });
}

/** Create, update, close and reopen issues so each matches its incident. */
async function syncIssues(ctx: ActionCtx) {
  const incidents = await ctx.runQuery(internal.improve.incidents.forIssues, {});
  if (!incidents.length) return;
  const issues = new Map<number, { state: string; body: string | null }>();
  for (let page = 1, more = true; more; page++) {
    const got = await github<{ number: number; state: string; body: string | null }[]>(`/repos/${REPO}/issues?labels=incident&state=all&per_page=100&page=${page}`);
    for (const i of got) issues.set(i.number, i);
    more = got.length === 100;
  }
  for (const i of incidents) {
    const body = issueBody(i);
    if (!i.issue) {
      if (i.status === "closed") continue;
      const { number } = await github<{ number: number }>(`/repos/${REPO}/issues`, { body: { title: issueTitle(i), body, labels: ["incident"] } });
      await ctx.runMutation(internal.improve.incidents.setIssue, { id: i.id, issue: number, private: i.private });
      continue;
    }
    const now = issues.get(i.issue), open = i.status !== "closed";
    if (!now) continue; // someone took its label off: left alone
    const wrong = (now.state === "open") !== open;
    if (wrong) await comment(i.issue, open ? "Reopened by Secretary: only the core closes an incident's issue, when the incident is resolved under its recovery rule."
      : `Closed by Secretary: ${i.private ? "resolved" : i.resolution ?? "resolved"}.`);
    if (wrong || now.body?.trim() !== body.trim()) await github(`/repos/${REPO}/issues/${i.issue}`, { method: "PATCH", body: { body, state: open ? "open" : "closed" } });
  }
}
