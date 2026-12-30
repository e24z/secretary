# Secretary

Secretary fills in job applications for you. You use it through an agent you already have, such as ChatGPT, Claude Code, Codex
or OpenClaw. Give it a job: Secretary reads the application form, your agent asks you only what Secretary doesn't already know,
and Secretary fills the form in a real browser in the cloud. You check the filled form and press submit yourself. Secretary
never submits.

What makes it different is what happens when a form defeats it. **Secretary works on its own code.** A failure opens an
incident, a research agent investigates it in its own sandbox and opens a pull request, and the change is tested on
the form that failed and on real forms that worked before. If it passes, it goes live by itself. If Secretary gets nowhere, it tells you.

> **Status:** a personal project in active development. There is no hosted version: you run your own copy, for yourself.
> It is early. Its parts have been tested, but no whole application has yet gone through someone's own agent, from picking a job to
> submitting it, and nobody has followed the setup below from start to finish. If you try it, an issue saying where you got stuck helps.

## How an application goes

```mermaid
flowchart LR
  A[You pick a job] --> B[Survey<br/>reads every question]
  B --> T[Test fill<br/>with an invented person's answers]
  T -->|it breaks| R[A research agent<br/>starts on it]
  B --> C[Your agent<br/>asks what is missing]
  C --> D[Fill<br/>in Chrome, in the cloud]
  D --> E[Check<br/>plain code re-reads the form]
  E --> F[You review the live<br/>browser and submit]
```

The survey and the fill are separate agents. The survey produces a record of the form: each question, its options, and a small
piece of Playwright code that reads that question's current value back from the page. After the fill, ordinary code runs those
readers and compares what the form holds with what you answered. The model that filled the form doesn't mark its own work.

While your agent talks to you, Secretary tries the form with an invented person's answers, and never submits. A form it can't fill yet is
found then, and an agent starts on it, before your own answers are at stake. This is on once you have set up the research agent.

An application is always in one of these states, and the rules in
[`convex/apply/application.ts`](convex/apply/application.ts) are the only thing that can move it:

```mermaid
stateDiagram-v2
  direction LR
  [*] --> observing: you track a job
  observing --> answering: the form was read
  answering --> ready: every required answer is there
  ready --> answering: one is missing
  ready --> filling: you ask for the fill
  filling --> review: filled
  filling --> ready: it failed
  review --> ready: closed, or ten minutes passed
  review --> applied: you submitted it
  closed: closed (the listing is gone)
  observing --> closed
  answering --> closed
  ready --> closed
```

You can also say you applied, or have the form read again, at almost any point.

## How it gets better

```mermaid
flowchart LR
  A[A form can't be<br/>read or filled] --> B[Incident<br/>and GitHub issue]
  B --> C[A research agent claims it<br/>one sandbox, a spending limit]
  C --> D[Pull request]
  D --> E[Test<br/>the broken form, and a few that work]
  E -->|passed| F[It goes live]
  E -->|did not pass| C
  C -->|getting nowhere| G[You are told]
```

- **Agents choose their own work.** Several can run at once. Each sees every open incident and who is on what, claims one, and tells
  the others what it finds.
- **The agent can change only `workspace/`**: the prompts, skills and code that read and fill forms, and its own program. It
  can read the core, which runs, checks and scores it, but not change it.
- **The test is short, and plain code decides it** ([`convex/improve/evaluations.ts`](convex/improve/evaluations.ts)). The fix must fill the form that failed right three times
  out of three, with an invented person's answers, and up to three forms that worked before must still work. Whatever else changes in the code meanwhile doesn't void it.
- **What passes is merged by the core.** GitHub refuses anything of the agent's that did not pass. A change to the research agent itself waits for a person.
- **A bad fix can still slip through**, as four forms are not all forms. You check every application before you submit it, and a fix is one pull request, which can be reverted.
- **It says when it is stuck**: after three sessions on a form without a fix that passed, or as soon as an agent finds the cause in the part it may not change.

What it has learned so far is in `workspace/`: the Greenhouse and Ashby code there was written by the agent.

The first fix to go all the way through was for Greenhouse's city field and file uploads. The evaluation rejected two of the
agent's attempts. The third passed, and a person merged it. Fixes going live by themselves is new and untried.

## Design choices

- **Convex and Modal are the only places it runs**, or E2B in place of Modal. Convex holds the data and starts the work. Each survey, fill or
  research session gets a fresh sandbox with its own Chrome.
- **The repository is nearly the sandbox image.** `src/` is the fixed part, and `workspace/` is added at the version being run.
- **No model key is inside a sandbox.** It is added to requests on their way out.
- **A fill with a real person's answers has a restricted network.** It can reach the form's own site, the hosts that the form
  used when it was surveyed with nobody's data, and Secretary's records. A host the page itself uses could still receive data.
- **Everything has a cost attached**: each model call and sandbox is recorded with what set it off. Getting better stops at $10 in any
  24 hours unless you change it, and pauses when the model's account is at a limit. Ask your agent what Secretary has spent, what is
  left of that, what is being fixed, or to run fewer research agents.

## Reading the code

| Folder | What is there |
|---|---|
| `convex/apply/` | Applying: what your agent can do, your data, documents, telling your agent what happened |
| `convex/improve/` | Getting better: incidents, research sessions, the test a fix has to pass |
| `convex/shared/` | What both need: runs, the sandboxes they happen in, forms, costs, GitHub |
| `src/` | What runs inside a sandbox: the runner, the checker, a research session |
| `workspace/` | What the research agent may change: surveyor, filler, researcher, skills, models |
| `test/` | Tests, against a local Chrome and a fake model |

Everything starts in one of three files, all in `convex/`: your agent calls a tool (`apply/mcp.ts`, let in by `apply/signin.ts`), something arrives over the web
(`http.ts`), or the clock ticks (`crons.ts`). All the data is in `schema.ts`. Each file starts with what it does.

To follow one application, read in this order:

1. `convex/apply/tools.ts`: the tools your agent sees. `track_application` is the first it uses.
2. `convex/apply/applicant.ts`: what each tool does to your data. Tracking a job queues a survey.
3. `convex/shared/runs.ts`: the queue of surveys and fills, and what happens when one ends.
4. `convex/shared/boxes.ts`: starts the sandbox.
5. `src/runner.ts`: inside it, runs the survey or fill, then `src/checker.ts` checks a fill.
6. `workspace/survey.ts` and `workspace/fill.ts`: the agents themselves.

To follow a failure instead: `convex/improve/incidents.ts`, `research.ts`, then `evaluations.ts`.

## Run your own

Each copy works for one person, on their own accounts: your CV and answers stay in your Convex deployment. You need Node 22.19 or later,
a GitHub account, which also signs you in to [Convex](https://convex.dev) and [Modal](https://modal.com), a card for Modal to keep on file, a ChatGPT plan (or a key for another model), and an agent
that can use MCP servers.

**The easiest way is to let a coding agent do it.** Open Claude Code or Codex on your computer and say: "Clone
github.com/e24z/secretary, read AGENTS.md and set up my own copy." The steps are in [`AGENTS.md`](AGENTS.md), and you can follow them yourself too. An agent with a machine of its own can do it too, and your
part works from a phone: you open Convex's sign-in, then one page of your own copy that holds the rest. Modal gives you $30 of use free every month, about 125 hours of sandboxes. Set its Workspace budget to $30, as the page asks, and Secretary stops until the next month instead of charging your card. The model uses your ChatGPT plan, or charges for what you use.

It starts with a repository of your own, because Secretary runs `workspace/` from your `main`, and each form that fails becomes an
issue there. Keep it private unless you want people to see it working. If it is public, the issue for a form you are applying
on leaves out the employer. Issue titles, comments, and code to be evaluated are refused if they give its address, but nothing checks
everything the research agent writes, so a name can still slip through.

The model can be your ChatGPT plan (Plus or Pro), through a Codex login, or any endpoint that speaks OpenAI's Responses API, with a key.
The names of the models that read, fill
and research are in `workspace/config.json`.

The research agent is off until you turn it on. It opens pull requests through a GitHub App of your own. It is never given your
answers or files; it works on public forms with invented applicants.

**Why fixes can be slow.** This is about Secretary fixing itself when it can't handle a form, not about your applications, which always go first. Secretary shares your ChatGPT plan with you,
so for fixing itself it only uses what you're not using. If you've used ChatGPT a lot this week, it slows down or waits. Want it faster? Tell your agent. It can let Secretary use more of
your plan, and will warn you if that means you might run out before your week resets. If you pay by use instead, there is a daily spending limit, which you can raise.

### Connect your agent

The easiest way is to tell it: "Read AGENTS.md in github.com/e24z/secretary and help me use Secretary." It asks for whatever it needs.

To do it yourself: Secretary is an MCP server on your own Convex deployment. Give your agent its address, which has nothing secret in it. This prints it:

```bash
npx convex run apply/mcp:address
```

- **ChatGPT and dots**: Plugins, Add, Add custom MCP server. Paste the address as the server URL, and choose OAuth.
- **Claude Code**: `claude mcp add --transport http secretary <address>`, then `/mcp` inside it to sign in.
- **Codex**: `codex mcp add secretary --url <address>`, then `codex mcp login secretary`.

The agent then opens a page of your own Secretary that asks whether to let it in. Enter a one-time code there to prove the copy is yours:
`npm run connect`, in your copy's folder, prints one. Your key works there too. A program that can't sign in can send the key
as a bearer token.

Your key is a password: whoever has it can read your answers and start fills. Setting a new one disconnects every agent:
`openssl rand -hex 32 | tr -d '\n' | npx convex env set MCP_KEY`.

An agent that supports [MCP Events](https://modelcontextprotocol.io/seps/3415-events-extension), as ChatGPT, dots and OpenClaw
(with its `mcp-events` plugin [turned on](https://docs.openclaw.ai/automation/mcp-events)) do, can also be told when something
happens, such as a form being ready for you to check. Ask it to subscribe to Secretary's `application.updated` event.
Other agents have to look.

## Limits

- It reads single-page forms. Applications that need an account or run over several pages aren't supported.
- It has met few forms so far, mostly on Greenhouse and Ashby. It will meet forms it can't handle.
- Some Greenhouse forms fail, mostly those with US equal-opportunity questions. A fix passed
  its evaluation, but credits ran out partway through, so it has to be run again.
- Models make mistakes. Read the filled form before you submit it.
- One copy serves one person.

## Licence

[AGPL-3.0](LICENSE). Use it, change it and share it. If you share a changed version, or let other people use one over a network, you
have to offer them its source under the same licence.
