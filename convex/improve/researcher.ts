// What a research session may see and do, over HTTP at <site>/research/<path>. Its box holds CORE_URL (that
// address) and CORE_TOKEN (its session's own; it stops working when the session ends), and nothing here ever shows it
// anything of an applicant's.
//   GET  incidents                  the board: every open incident, how urgent, whether it is free, and who is on it
//   POST claim {incident, why}      take a free one for this session, which works on that one alone; why goes on its issue
//   GET  status                     the time, the session (its incident, spend and limits), what the day's limit leaves, the current version
//   GET  events?since=<ms>          runs and evaluations that ended since, and what the core and other sessions posted
//   GET  data/<name>.json           forms, runs, observations, evaluations, sessions, thread
//   GET  data/runs/<id>/[<file>]    a run's files: log.jsonl, video.mp4, network.json, result.json, out/...
//   GET  data/sessions/<id>/[<file>]  a session's files: log.jsonl, video.mp4, network.json, conversation.jsonl
//   GET  issue                      the session's incident issue on GitHub, with the comments of those who can write to the
//                                   repository and its own app's: a stranger's are left out
//   GET  github-token               a fresh 1-hour token for its git and gh (the box uses it by itself)
//   POST issue/comment {text}       comment on it, signed with the session (refused if it holds applicant data)
//   POST issue/title {text}         say in its title what is wrong, once found (refused on the same grounds)
//   POST try {ref, kind, formId}    run a commit it pushed once, as a survey or a fill (with test data), on a
//                                   form; never scored
//   POST evaluate {pr, note}        test a pull request's head (improve/evaluations.ts). Refused if it changes anything outside
//                                   workspace/ or the researcher itself, adds applicant data, or does not contain the base. The
//                                   verdict goes on the pull request, and the core merges one that passed. Without pr, the current version is
//                                   tested on the incident's form alone, and the incident closes if it passes
//   POST spend {costUsd, tokens}    what pi says the session has spent so far
//   POST post {text}                tell the other sessions something; signed with this one
//   POST forms {url}  forms/close {formId, reason}  report {text}  stop {summary}
// A file is answered with its address in Convex's storage: curl needs -L.
import type { Id } from "../_generated/dataModel";
import { api, internal } from "../_generated/api";
import { httpAction } from "../shared/functions";
import { nameOf } from "../shared/lib";
import { BASE, comment, commit, github, leaks, refusal, REPO, researcherToken } from "../shared/repo";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value, null, 1), { status, headers: { "content-type": "application/json" } });
const no = (error: string, status = 400) => json({ error }, status);

/** A comment by someone who can write to the repository, or by the researcher's own app. Anyone may comment on a public one. */
const trusted = (c: any) => ["OWNER", "MEMBER", "COLLABORATOR"].includes(c.author_association)
  || String(c.performed_via_github_app?.id) === process.env.RESEARCHER_APP_ID;

export const handle = httpAction(async (ctx, req) => {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
  const session = await ctx.runQuery(internal.improve.research.byToken, { token });
  if (!session) return new Response("missing or ended CORE_TOKEN\n", { status: 401 });
  const url = new URL(req.url), path = decodeURIComponent(url.pathname).replace(/^\/research\/?/, "");
  const applicantValues = () => ctx.runQuery(internal.improve.lab.applicantStrings, {});
  try {
    if (req.method === "GET") {
      if (path === "status") return json({ ...(await ctx.runQuery(internal.improve.lab.view, {})).status, session });
      if (path === "events") return json({ now: Date.now(), ...(await ctx.runQuery(internal.improve.lab.events, { since: Number(url.searchParams.get("since") ?? 0), session: session.id })) });
      if (path === "incidents") return json(await ctx.runQuery(internal.improve.research.board, {}));
      if (path === "github-token") return new Response(await researcherToken());
      if (path === "issue") {
        if (!session.issue) return no("this session's incident has no issue yet", 404);
        const [i, comments] = await Promise.all([github<any>(`/repos/${REPO}/issues/${session.issue}`), github<any[]>(`/repos/${REPO}/issues/${session.issue}/comments?per_page=100`)]);
        return json({ number: i.number, title: i.title, state: i.state, body: i.body, comments: comments.filter(trusted).map((c) => ({ author: c.user?.login, at: c.created_at, body: c.body })) });
      }
      const [kind, id, ...rest] = path.replace(/^data\/?/, "").split("/"), name = rest.join("/");
      if (id !== undefined && (kind === "runs" || kind === "sessions")) {
        const files = kind === "runs" ? await ctx.runQuery(internal.improve.lab.runFiles, { runId: id as Id<"runs"> })
          : await ctx.runQuery(internal.improve.research.files, { id: id as Id<"research"> });
        if (!name) return json(files.map((f) => f.name));
        const file = files.findLast((f) => f.name === name); // a run done over has the files of each try, the last one last
        return file?.url ? Response.redirect(file.url, 302) : no("no such file", 404);
      }
      if (path.startsWith("data")) {
        const tables = (await ctx.runQuery(internal.improve.lab.view, {})) as Record<string, unknown>, table = kind.replace(/\.json$/, "");
        return table in tables ? json(tables[table]) : json({ tables: Object.keys(tables).map((k) => `${k}.json`) }, table ? 404 : 200);
      }
      return no("no such address", 404);
    }
    const args = await req.json();
    if (path === "claim") {
      const why = String(args.why ?? "").trim().slice(0, 1000);
      if (!why) return no("say why you chose it");
      if (leaks(why, await applicantValues()).length) return no("refused: the reason holds applicant data, or says where they are applying");
      await ctx.runMutation(internal.improve.research.claim, { id: session.id, incident: String(args.incident), why });
      const claimed = (await ctx.runQuery(internal.improve.research.byToken, { token }))!;
      if (claimed.issue) await comment(claimed.issue, `**${nameOf(session.id)}**, a research session, is working on this: ${why}`).catch((e) => console.error(`saying so on the issue: ${e}`)); // it has it all the same
      return json(claimed);
    }
    if (!session.incident && ["evaluate", "issue/comment", "issue/title"].includes(path)) return no("claim an incident first");
    if (path === "try") {
      const { sha: version } = await commit(String(args.ref));
      const why = await refusal(version, await applicantValues(), false);
      if (why) return no(`refused: ${why}`);
      let fill = {};
      if (args.kind === "fill") {
        const obs = await ctx.runQuery(internal.improve.lab.trialObservation, { version, formId: args.formId });
        if (!obs) return no("no observation of this form yet: try a survey first");
        fill = { observationId: obs.observationId, testPacketId: await ctx.runAction(internal.improve.testdata.forTrial, { formId: args.formId, questions: obs.questions }) };
      }
      return json({ version, runId: await ctx.runMutation(internal.improve.lab.trial, { version, kind: args.kind, formId: args.formId, ...fill }) });
    }
    if (path === "evaluate") {
      const incidentId = session.incident!;
      if (args.pr === undefined) return json({ evaluationId: await ctx.runMutation(internal.improve.evaluations.requestEvaluation, { note: "the current version, as it may work by now", incidentId }) });
      const pr = Number.isInteger(args.pr) && args.pr > 0 ? await github<any>(`/repos/${REPO}/pulls/${args.pr}`) : null;
      if (pr?.state !== "open" || pr.base.ref !== BASE)
        return no(`evaluate an open pull request into ${BASE}, by its number: open it with gh pr create, then send {pr, note}`);
      if (pr.head.repo?.id !== pr.base.repo.id) return no("refused: its branch is in someone else's copy; only branches of this repository are tested");
      const candidate: string = pr.head.sha, why = await refusal(candidate, await applicantValues(), true);
      if (why) { await comment(pr.number, `Secretary refused to test ${candidate.slice(0, 10)}: ${why}.`); return no(`refused: ${why}`); }
      const evaluationId = await ctx.runMutation(internal.improve.evaluations.requestEvaluation, { candidate, pr: pr.number, note: String(args.note ?? pr.title), incidentId });
      await comment(pr.number, `Secretary is testing ${candidate.slice(0, 10)} (test ${evaluationId}): on the form it is for, and on a few that work already. If it passes, it is merged. The verdict will be posted here.`);
      return json({ candidate, evaluationId, url: pr.html_url });
    }
    if (path === "issue/comment") {
      if (!session.issue) return no("this session's incident has no issue yet", 404);
      const text = String(args.text ?? "").slice(0, 20_000);
      if (leaks(text, await applicantValues()).length) return no("refused: the comment holds applicant data, or says where they are applying");
      await comment(session.issue, `**${nameOf(session.id)}:**\n\n${text}`);
      return json("commented");
    }
    if (path === "issue/title") {
      if (!session.issue) return no("this session's incident has no issue yet", 404);
      const title = String(args.text ?? "").replace(/\s+/g, " ").trim();
      if (title.length < 10 || title.length > 120) return no("a title is 10 to 120 characters");
      if (leaks(title, await applicantValues()).length) return no("refused: the title holds applicant data, or says where they are applying");
      await github(`/repos/${REPO}/issues/${session.issue}`, { method: "PATCH", body: { title } });
      return json("titled");
    }
    if (path === "forms") return json(await ctx.runMutation(internal.improve.lab.addForm, { url: args.url }));
    if (path === "forms/close") { await ctx.runMutation(internal.improve.lab.closeForm, { formId: args.formId, reason: String(args.reason) }); return json("closed"); }
    if (path === "spend") {
      const { costUsd, tokens: { input, cached, output } } = args;
      if (![costUsd, input, cached, output].every((n) => Number.isFinite(n) && n >= 0)) return no("spend needs costUsd and tokens {input, cached, output}");
      await ctx.runMutation(internal.improve.research.spent, { id: session.id, costUsd, tokens: { input, cached, output } });
      return json("noted");
    }
    if (path === "post") { await ctx.runMutation(internal.improve.lab.say, { text: String(args.text), session: session.id }); return json("posted"); }
    if (path === "report") { await ctx.runMutation(internal.improve.lab.reportProblem, { text: String(args.text), session: session.id }); return json("reported to the owner"); }
    // An evaluation it asked for carries on without it; its verdict goes on the pull request.
    if (path === "stop") { await ctx.runMutation(internal.improve.research.stop, { id: session.id, summary: String(args.summary ?? "") }); return json("stopped"); }
    return no("no such address", 404);
  } catch (e) {
    return no(String((e as { data?: string }).data ?? (e as Error).message));
  }
});
