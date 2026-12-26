# Secretary, for agents

`README.md` says what Secretary is. If you were sent here to change the code, go to "Working on the code".

## Start here

Someone who tells you to read this wants to use Secretary through you. They need to know nothing else: find out where they are, and take them from there.

Everyone runs their own copy, so ask whether they have one, unless you can see it: a checkout whose `.env.local` names a Convex deployment is one.

- **They have none.** It has to be set up from a computer, once.
  - If you can run commands there, clone this repository and follow "Setting up someone's own copy". Its last steps connect you.
  - If you can't, as in a chat app, say so, and tell them to open a coding agent such as Claude Code or Codex on their computer and say: "Clone
    github.com/e24z/secretary, read AGENTS.md and set up my own copy". They come back to you with the address it gives them.
- **They have one.** Follow "Connecting to someone's Secretary".

## Connecting to someone's Secretary

1. **Get the address.** It ends in `.convex.site/mcp`. If you can run commands in their copy, `npx convex run apply/mcp:address` prints it. If not, give
   them that command to run there, and ask for what it prints. There is no key in it.
2. **Connect** to it as a remote MCP server (Streamable HTTP), signing in with OAuth. You can register yourself. If only they can add
   a server to you, tell them where; `README.md` says for some agents. A page of their Secretary opens, where they paste their key and press
   Allow. Tell them how to copy it, in their copy's folder on a Mac: `npx convex env get MCP_KEY | pbcopy`. Never ask for the key yourself. If
   you can't do OAuth, the key also works as a bearer token, but only if they can enter it somewhere the chat doesn't keep.
3. **Check it** with `get_profile`, which changes nothing. Then follow the instructions the server gives you: they say how an application goes.
4. **Hearing back.** Reading or filling a form takes a few minutes. If you support MCP Events, subscribe to `application.updated`. If not, look with
   `list_applications` every couple of minutes while something is under way, and not otherwise. A filled form stays open for about ten minutes, so tell them at once.

If applications stay at `observing`, their copy may not be switched on yet: that is step 7 of the setup below.

## Working on the code

Each file in `convex/` and `src/` starts with what it does.

- Push the backend with `npx convex dev --once`, never `npx convex deploy`.
- Checks: `npm run typecheck`, `npm test`, `node --import tsx --test workspace/*.test.ts`. They need Chrome, and no accounts.
- Never print or commit keys or `.env.local`.

## Setting up someone's own copy

Follow this when a person asks you to set Secretary up. Do what you can yourself, one step at a time, and say in a line what
each step is for. They sign in, make accounts and enter keys; you never ask for a key in the chat. When a step needs one, give
them the command to run in their own terminal: `npx convex env set NAME`, with no value, asks for it. `npx convex env list --names-only`
shows what is already set, so you can pick up where an earlier attempt stopped.

Before starting, tell them what they need: Node 22.19 or later, the GitHub CLI signed in, and accounts with
[Convex](https://convex.dev) and [E2B](https://e2b.dev), and either ChatGPT Plus or Pro or an account with a model provider. E2B's free plan comes with $100 of credit, once, and stops when
it is used up unless they add a card. An API key costs money as it is used: suggest they set a budget there.

1. **Their own repository, private unless they want it seen.** Secretary runs `workspace/` from its `main`, and writes an issue there
   for each form it can't handle. Not a fork: a fork of a public repository can't be private.
   ```bash
   git remote rename origin upstream
   gh repo create secretary --private --source=. --remote=origin --push
   npm install
   ```
2. **Convex.** They sign in with `npx convex login`. Then create the project and push the backend. If it asks for a team, `npx convex login status` lists theirs, for `--team`.
   ```bash
   npx convex dev --once --configure new --project secretary --dev-deployment cloud
   ```
3. **The key their agent will use.** It only has to be random.
   ```bash
   openssl rand -hex 32 | tr -d '\n' | npx convex env set MCP_KEY
   ```
4. **GitHub.** Set `REPO` to their copy, as `owner/name`. They make a
   [fine-grained token](https://github.com/settings/personal-access-tokens/new) for that repository alone, with Contents: read,
   Issues: read and write, Pull requests: read and write, and set it as `GITHUB_TOKEN`. If they set up the research agent below, Secretary
   uses its app for everything on GitHub, and they can remove this token.
5. **The model.** Ask which they want to pay with. They can change later.
   - **Their ChatGPT plan** (Plus or Pro): follow "Using a ChatGPT plan" below, and set no key.
   - **An API key**, paid by use. Any endpoint with OpenAI's Responses API. Set `INFERENCE_BASE_URL` (OpenAI's is
   `https://api.openai.com/v1`); they set `INFERENCE_API_KEY`.

   Either way, it must have the models named in `workspace/config.json`. To use others, change them there and push to `main`, and set `TESTDATA_MODEL` too.
6. **E2B.** They make an API key in [its console](https://console.e2b.dev) and set it as `E2B_API_KEY`.
7. **The image**, last, because nothing starts until it is set. Commit any changes first. This takes several minutes, and prints the name to set.
   ```bash
   npm run image
   npx convex env set SECRETARY_IMAGE secretary:<commit>
   ```
8. **Connect their agent.** `npx convex run apply/mcp:address` prints the address to give it. "Connect your agent" in `README.md` says where each
   agent takes it. It opens a page that asks them for the key from step 3, which they copy with `npx convex env get MCP_KEY` in their own
   terminal. Never run that yourself.
9. **Check it.** Within a couple of minutes `npx convex run improve/lab:ownerStatus` shows a commit as `base`, not `null`. Then, in their own agent, they
   ask it to track one real job on Greenhouse or Ashby. The form should be read within a few minutes. If not, look at
   `npx convex logs` and `npx convex run shared/costs:report`.

## Using a ChatGPT plan

Two separate things, for a person whose model calls should use their ChatGPT plan. The first is enough by itself. The commands work on their
computer or on a machine of your own, such as a VM; install under your home folder, as `/tmp` can be small or emptied. Convex must be a cloud
deployment, or one with a public address: the sandboxes on E2B can't reach a deployment that runs only on that machine.

### Sign in with ChatGPT: the model

First tell them what it means, and get a yes: Secretary's model calls come out of the same quota as their own ChatGPT and Codex use, also in the
background, for their applications and for research if that is on. It never turns to an API key by itself when the plan runs out.

1. `npm run signin` prints an address, and waits. They open it and press Allow.
2. If their browser is on the same machine, that is all. If not, it ends at a page that can't be reached, on `127.0.0.1:1455`, which is expected. They
   copy the whole address from the browser's bar and give it to you, and you run `npm run signin -- '<the address>'`. This one they can put in the chat: it works
   once, for a few minutes, and only with a secret that stays in their Convex.
3. It says if the plan lacks a model Secretary uses.

The sign-in is kept in their Convex and renews itself. If it ever ends, Secretary says so in its reports; sign in again the same way.
`npx convex run shared/chatgpt:disconnect` ends it, and model calls go back to the API key, if there is one.

If instead `INFERENCE_BASE_URL` is a proxy of theirs in front of a ChatGPT plan, set `INFERENCE_PLAN` to `chatgpt`, so that Secretary counts it as one.

### CodexBar: how much quota is left

Only worth it with the research agent on. ChatGPT doesn't tell Secretary what is left of the plan. Without that, research runs one session at a time, and pauses
when the limit is hit. With [CodexBar](https://github.com/steipete/CodexBar) sending what is used, it runs one for each 10% the 5-hour window has in
reserve, and none while the week is in deficit, so that it uses what they would not have.

1. **Codex, signed in to the same ChatGPT account**, on the machine CodexBar will be on. Where there is no browser: they turn on device code login in ChatGPT's security settings,
   you run `codex login --device-auth`, and they open the link and enter the code. CodexBar reads `~/.codex/auth.json`; if there is none after signing in, put
   `cli_auth_credentials_store = "file"` in `~/.codex/config.toml` and sign in again.
2. **CodexBar.** On Linux, its [command line](https://github.com/steipete/CodexBar/blob/main/docs/cli.md#install). On a Mac, the app, or the command line too.
   `codexbar usage --provider codex --source oauth` should show the 5-hour and weekly use, or the weekly alone on some plans.
3. `npm run quota` makes a key that can only send readings, keeps it in `~/.config/secretary/quota.json`, and prints a command and a hook. Use one:
   - **The command**, every 10 minutes, from a timer of the machine's: a systemd timer or cron on Linux, launchd on a Mac. Not a scheduled task of your own, which would run a model
     each time. If your machine can be replaced or put to sleep, check now and then that the timer is still there.
   - **The hook**, for the Mac app.
4. **Check it.** Run the command once by hand, or refresh CodexBar, and see that `get_spending` shows `chatgptPlan` with a recent `readAt`. Don't use `codexbar hooks test` for this: it
   sends made-up numbers.

While that machine is off or asleep, readings grow old, and research goes back to one session at a time.

## The research agent

Leave it off unless they ask for it. It can spend up to `RESEARCH_DAY_USD` ($10 by default) in any 24 hours, of which a ChatGPT plan's model calls are no part, and it starts by itself
once the three settings below are there. It acts on GitHub as an app of their own, never anyone else's,
and its issues, comments, pull requests and merges carry the app's name.

1. **The app.** They open this link, with a name nobody else has used in both places marked `NAME`, and press Create:
   `https://github.com/settings/apps/new?name=NAME&url=https://github.com/NAME&public=false&webhook_active=false&contents=write&pull_requests=write&issues=write&statuses=write`.
   They then generate a private key on its page, which downloads a `.pem` file, and install the app on their copy alone.
2. **Let it merge only what passed.** The agent merges its own pull requests; this makes GitHub refuse any that is behind `main` or that
   Secretary's evaluation did not pass (`secretary/exam`). The owner is not held to it. GitHub refuses this on a private repository
   without a paid plan. If it does, tell them that nothing but its instructions would then stop the agent changing `main`, and let them decide.
   ```bash
   gh api repos/OWNER/secretary --method PATCH -F allow_auto_merge=true
   gh api repos/OWNER/secretary/rulesets --method POST --input - <<'JSON'
   {"name": "Only what passed the exam reaches main", "target": "branch", "enforcement": "active",
    "bypass_actors": [{"actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always"}],
    "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
    "rules": [{"type": "deletion"}, {"type": "non_fast_forward"},
     {"type": "pull_request", "parameters": {"required_approving_review_count": 0, "dismiss_stale_reviews_on_push": false,
       "require_code_owner_review": false, "require_last_push_approval": false, "required_review_thread_resolution": false}},
     {"type": "required_status_checks", "parameters": {"strict_required_status_checks_policy": true,
       "required_status_checks": [{"context": "secretary/exam"}]}}]}
   JSON
   ```
3. **The settings**, the key last. The app's id is on its page; the installation's is the number that ends the address of the page
   they land on after installing it. The key goes in without being shown; then they can delete the file.
   ```bash
   npx convex env set RESEARCHER_APP_ID <id>
   npx convex env set RESEARCHER_INSTALLATION_ID <number>
   openssl pkcs8 -topk8 -nocrypt -in <the .pem file> | npx convex env set RESEARCHER_APP_KEY
   ```

Up to 3 sessions run at once. They change that by asking their agent, which can also stop new ones (`save_settings`, `agents`).
From then on, Secretary also tries each form it reads with an invented person's answers, never submitting, so that what it can't fill is
found before the applicant's own answers are at stake.

`npx convex run improve/incidents:queue` lists the incidents its sessions choose from; their agent can say how each is going (`list_repairs`). Each session's log, conversation and video are kept
in Convex.

## Optional settings

Set with `npx convex env set`.

| Setting | What it does |
|---|---|
| `GITHUB_READ_TOKEN` | Lets their agent read their own projects on GitHub, for CVs: a fine-grained token with Contents and Metadata, read only |
| `PUBLIC_URL` | A domain of their own that passes `/review`, `/review/ping` and `/upload` on to the deployment |
| `TESTDATA_MODEL` | The model that invents test applicants |
| `INFERENCE_PLAN` | `chatgpt` if `INFERENCE_BASE_URL` leads to a ChatGPT plan: see "Using a ChatGPT plan" |
| `RUN_CONCURRENCY` | Surveys and fills at once (8; E2B's free plan allows 10 sandboxes, research sessions and open reviews included) |
| `SESSION_USD`, `SESSION_MIN` | The most one session may spend ($5) and last (50 minutes; a sandbox lasts 60) |
| `RESEARCH_DAY_USD` | The most research, test fills included, may spend in any 24 hours, in dollars (10). Their agent can say how much is left: `get_spending` |

<!-- BEGIN:convex-agent-rules -->

## This is NOT the Convex you know

<!-- prettier-ignore -->
This version of Convex may differ from your training data: APIs, conventions and
recommended components may all have changed. Before writing any Convex code,
read `node_modules/convex/docs/what-to-use-when.md` first, then the relevant
guide in `node_modules/convex/docs/`. They match the installed version.

`node_modules/convex/docs/index.md` lists every page.

`npx convex dev` adds this block back if it's removed, so commit it with your
work.

<!-- To turn this off, run npx convex ai-files disable. -->
<!-- END:convex-agent-rules -->
