// All of Secretary's data: one table per kind of thing. How the code around it is arranged is in README.md ("Reading the code").
//
//   The applicant          applicant, projects, documents, subscriptions
//   Applying               forms, observations, applications, runs
//   Getting better         incidents, research, evaluations, testPackets, base, thread, reports
//   What it all cost       costs
//   The model's account    codex, quota, pause
//   Setting up             setup, codes
//
// Convex adds _id and _creationTime to every row. v.optional means a row may be without it; v.id("runs") points at a row of runs.
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/** An application's states, each with only its own data. What moves it between them: apply/application.ts. */
export const applicationState = v.union(
  v.object({ kind: v.literal("observing") }), // its form is being read
  v.object({ kind: v.literal("answering") }), // waiting for the applicant's answers
  v.object({ kind: v.literal("ready") }), // every answer is there
  v.object({ kind: v.literal("filling") }),
  v.object({
    kind: v.literal("review"),
    token: v.string(), // the review page's address
    until: v.number(), // when it closes
  }),
  v.object({ kind: v.literal("applied") }),
  v.object({ kind: v.literal("closed") }),
);

/** What anything that costs money was for: something the applicant asked for, or Secretary's own getting better. */
export const why = v.union(
  v.literal("asked"),
  v.literal("research"),
);

/** Which version a run of an evaluation is trying. */
export const side = v.union(v.literal("current"), v.literal("candidate"));

/** What a run does: read a form's questions, or fill them in. */
const runKind = v.union(v.literal("survey"), v.literal("fill"));

/** What is used of each window of a ChatGPT plan (shared/limit.ts). */
const windows = v.array(v.object({ used: v.number(), minutes: v.number(), resetsAt: v.number() }));

const files = v.array(v.object({ name: v.string(), storageId: v.id("_storage") }));

export default defineSchema({
  // ---- The applicant ----

  // Whose Secretary this is. One row, made when something is first saved about them.
  applicant: defineTable({
    profile: v.record(v.string(), v.string()),
    settings: v.optional(v.object({
      // true: write a CV (and cover letter) for each role, and get to know them for it (LinkedIn, GitHub, projects).
      // false: use their own CV as it is. Unset until they choose.
      tailor: v.optional(v.boolean()),
      agents: v.optional(v.number()), // how many research sessions may run at once; 0 for none (shared/costs.ts)
      keep: v.optional(v.number()), // of a ChatGPT plan's 5-hour window, how many points in reserve research leaves them (shared/quota.ts)
      keepWeek: v.optional(v.number()), // the same for its week; below 0, how far ahead of an even pace research may run
    })),
  }),

  // What the applicant has made, and how Secretary may tell employers about it.
  projects: defineTable({
    name: v.string(),
    repo: v.optional(v.string()),
    summary: v.string(),
    // By name; described without its name (a private or stealth project); or not at all.
    disclosure: v.union(v.literal("name"), v.literal("describe"), v.literal("omit")),
    described: v.optional(v.string()),
  }),

  // A document the applicant uploaded, or one Secretary made for an application, so each application's CV can be told
  // apart and made again.
  documents: defineTable({
    name: v.string(),
    uploadToken: v.optional(v.string()),
    storageId: v.optional(v.id("_storage")),
    sha256: v.optional(v.string()),
    // Only for one Secretary made:
    source: v.optional(v.string()), // its Markdown
    style: v.optional(v.string()), // the look it starts from, in apply/pdf.ts
    css: v.optional(v.string()), // the agent's own, over that (apply/css.ts)
    applicationId: v.optional(v.id("applications")),
  })
    .index("by_upload", ["uploadToken"]),

  // An agent of the owner's that asked to be told what happens (apply/events.ts).
  subscriptions: defineTable({
    id: v.string(),
    url: v.string(), // where to post it
    secret: v.string(), // what each post is signed with
    previous: v.optional(v.string()), // the secret before, while both count
    until: v.number(), // when this lapses, unless the agent asks again
  })
    .index("by_name", ["id"]),

  // ---- Applying ----

  // Every application form Secretary knows: those the applicant applied on, and any a researcher added to test on.
  forms: defineTable({
    url: v.string(),
    system: v.string(), // the application system: Greenhouse, Ashby...
    holdout: v.optional(v.boolean()), // no longer used
    closed: v.optional(v.string()),
  })
    .index("by_url", ["url"])
    .index("by_system", ["system"]),

  // What a survey found on a form: its questions.
  observations: defineTable({
    formId: v.id("forms"),
    version: v.string(),
    runId: v.id("runs"),
    questions: v.any(),
  })
    .index("by_form_version", ["formId", "version"])
    .index("by_run", ["runId"]),

  // The applicant applying to one job.
  applications: defineTable({
    url: v.string(),
    formId: v.id("forms"),
    state: applicationState,
    observationId: v.optional(v.id("observations")),
    answers: v.optional(v.any()), // a Packet (shared/types.ts): answers by question
    docs: v.optional(v.record(v.string(), v.id("documents"))), // which document goes in which file question
    runId: v.optional(v.id("runs")), // its latest fill
  })
    .index("by_form", ["formId"])
    .index("by_review", ["state.token"])
    .index("by_state_until", ["state.kind", "state.until"]),

  // One survey or fill, in a box of its own on Modal or E2B (shared/boxes.ts).
  runs: defineTable({
    kind: runKind,
    status: v.union(v.literal("queued"), v.literal("running"), v.literal("done"), v.literal("failed")),
    version: v.string(),
    secret: v.string(),
    formId: v.id("forms"),
    holdout: v.optional(v.boolean()), // no longer used
    observationId: v.optional(v.id("observations")),
    applicationId: v.optional(v.id("applications")),

    why: v.optional(why), // what set it off: where its cost goes
    retry: v.optional(v.boolean()), // the core's one retry, after the core itself failed, of an applicant's survey or a run of an evaluation

    waits: v.optional(v.boolean()), // it needed the model, whose account was at a limit: queued again until that is over, or, an applicant's fill, ended

    // Only when it tests Secretary. A test packet with neither a trial nor an evaluation is a test fill (improve/testfill.ts).
    trial: v.optional(v.boolean()), // the researcher ran it once, to look: kept and visible, never scored
    testPacketId: v.optional(v.id("testPackets")),
    evaluationId: v.optional(v.id("evaluations")),
    side: v.optional(side),
    stage: v.optional(v.string()), // no longer used, nor is the next
    repeat: v.optional(v.number()),

    // While it runs, and how it ended:
    claimedAt: v.optional(v.number()),
    liveUrl: v.optional(v.string()),
    endedAt: v.optional(v.number()),
    files,
    result: v.optional(v.any()),
    handover: v.optional(v.any()),
    closed: v.optional(v.string()), // a survey found the listing closed
    error: v.optional(v.string()), // the researcher's side failed: a failed survey or fill
    coreError: v.optional(v.string()), // the sealed core failed: goes to the owner
  })
    .index("by_status", ["status"])
    .index("by_evaluation", ["evaluationId"])
    .index("by_observation", ["observationId"])
    .index("by_ended_at", ["endedAt"]),

  // ---- Getting better ----

  // A form Secretary could not read or fill (improve/incidents.ts).
  incidents: defineTable({
    formId: v.id("forms"),
    kind: v.optional(runKind), // missing on old ones, which are surveys
    status: v.union(v.literal("open"), v.literal("rereading"), v.literal("closed")),
    version: v.string(),
    problem: v.string(),
    failures: v.number(),
    lastFailureAt: v.optional(v.number()),
    issue: v.optional(v.number()), // its issue on GitHub (improve/issues.ts)
    private: v.optional(v.boolean()), // the applicant was applying there when the issue was opened, so it does not say where
    sessions: v.optional(v.number()), // research sessions so far
    restUntil: v.optional(v.number()), // no session starts before this
    stuck: v.optional(v.string()), // why its agents are getting nowhere, as the applicant was told
    resolution: v.optional(v.string()),
    closedAt: v.optional(v.number()),
  })
    .index("by_form", ["formId", "status"])
    .index("by_status", ["status"]),

  // A research session: one short-lived researcher (improve/research.ts), in a box of its own (src/session.ts).
  research: defineTable({
    incidentId: v.optional(v.id("incidents")), // the one it claimed; missing until it does
    status: v.union(v.literal("running"), v.literal("ended")),
    heartbeat: v.number(),
    endedAt: v.optional(v.number()),
    outcome: v.optional(v.string()),
    costUsd: v.number(),
    tokens: v.object({ input: v.number(), cached: v.number(), output: v.number() }),
    files: v.optional(files),
    // What it ran on, as its box found it in the clone: the commit it started from, and that commit's workspace/config.json.
    version: v.optional(v.string()),
    model: v.optional(v.string()),
    reasoning: v.optional(v.string()),
    // On a ChatGPT plan that says: what was used as it started, and what it took, in points (shared/quota.ts).
    quota: v.optional(v.object({ from: windows, took: v.optional(v.array(v.object({ minutes: v.number(), points: v.number() }))) })),
    // Sessions before 22 December have none of these:
    secret: v.optional(v.string()),
    limitUsd: v.optional(v.number()),
    until: v.optional(v.number()),
  })
    .index("by_status", ["status"])
    .index("by_incident", ["incidentId"]),

  // The test of a researcher's fix (improve/evaluations.ts).
  evaluations: defineTable({
    candidate: v.string(),
    current: v.string(), // the current version as it started
    pr: v.optional(v.number()),
    note: v.string(),
    incidentId: v.optional(v.id("incidents")), // what it fixes
    status: v.union(v.literal("queued"), v.literal("running"), v.literal("done"), v.literal("void")),
    forms: v.array(v.id("forms")), // the incident's first, then some that work already
    results: v.optional(v.record(v.id("forms"), v.object({ ok: v.boolean(), said: v.string() }))), // of the forms done with
    verdict: v.optional(v.object({ kept: v.boolean(), reasons: v.array(v.string()) })),
    endedAt: v.optional(v.number()),
    // Only on old ones, which compared two versions on many forms:
    stage: v.optional(v.string()),
    repeats: v.optional(v.number()),
    steps: v.optional(v.any()),
    scores: v.optional(v.any()),
  })
    .index("by_incident", ["incidentId"])
    .index("by_ended_at", ["endedAt"]),

  // An invented applicant's answers, sealed: made by the core for one form's questions.
  testPackets: defineTable({
    formId: v.id("forms"),
    schema: v.string(), // which questions (shared/types.ts: schemaKey)
    evaluationId: v.optional(v.id("evaluations")),
    answers: v.any(),
    files: v.record(v.string(), v.id("_storage")),
  })
    .index("by_schema", ["formId", "schema"]),

  // The current version: main on GitHub, as the core last read it (shared/repo.ts). One row.
  base: defineTable({
    sha: v.string(),
  }),

  // What has happened in research, in words.
  thread: defineTable({
    author: v.string(),
    text: v.string(),
  }),

  // Problems in the sealed core, for the owner: reported by the researcher, or a core crash.
  reports: defineTable({
    from: v.string(),
    text: v.string(),
  }),

  // ---- What it all cost ----

  // One row per model call or box (shared/costs.ts).
  costs: defineTable({
    trigger: why,
    what: v.union(v.literal("model"), v.literal("box")),
    usd: v.number(),
    runId: v.optional(v.id("runs")),
    // A model call:
    model: v.optional(v.string()),
    input: v.optional(v.number()),
    cached: v.optional(v.number()),
    output: v.optional(v.number()),
    plan: v.optional(v.boolean()), // paid by a ChatGPT plan: usd is the list price, which nobody paid
    // A box:
    seconds: v.optional(v.number()),
  })
    .index("by_run", ["runId"]),

  // ---- The model's account ----

  // The Codex login in use, as the machine it was made on last sent it (shared/codex.ts). One row, there once they choose it.
  codex: defineTable({
    access: v.optional(v.string()),
    account: v.optional(v.string()),
    until: v.optional(v.number()), // when it ends
    told: v.optional(v.boolean()), // that it ended
  }),

  // What is used of a ChatGPT plan, as the model last said (shared/quota.ts). One row.
  quota: defineTable({
    at: v.number(),
    looked: v.optional(v.number()), // when it was last asked
    windows,
  }),

  // There while the model's account is at a limit (shared/quota.ts). One row.
  pause: defineTable({
    why: v.string(),
    until: v.number(), // when to look again
    tries: v.number(),
  }),

  // ---- Setting up ----

  // What a new copy still needs from its owner, while they are giving it (shared/setup.ts). One row.
  setup: defineTable({
    links: v.array(v.string()), // the hashes of what opens the page
    until: v.number(),
    wants: v.array(v.string()),
    done: v.array(v.string()),
    notes: v.record(v.string(), v.string()), // what the page says of one, such as ChatGPT's code
    request: v.optional(v.string()), // the agent waiting for a yes
    got: v.record(v.string(), v.string()), // only until src/setup.ts has put them where they belong
    state: v.string(), // for GitHub to give back
  }),

  // One-time codes that let one agent in, in place of MCP_KEY (apply/signin.ts).
  codes: defineTable({ hash: v.string(), until: v.number() }),
});
