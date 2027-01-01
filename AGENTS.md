# Secretary, for agents

`README.md` says what Secretary is. If you were sent here to change the code, go to "Working on the code".

## Start here

Someone who tells you to read this wants to use Secretary through you. They need to know nothing else: find out where they are, and take them from there.

Everyone runs their own copy, so ask whether they have one, unless you can see it: a checkout whose `.env.local` names a Convex deployment is one.

- **They have none.** Set one up. It takes a machine that can run commands and keeps its files: yours, if you have one such as a VM, or their computer.
  - If you can run commands on either, clone this repository and follow "Setting up someone's own copy". They can do all of their part on a phone. Its last
    steps connect you.
  - If you can't, as in a chat app, say so, and tell them to open a coding agent such as Claude Code or Codex on their computer and say: "Clone
    github.com/e24z/secretary, read AGENTS.md and set up my own copy". They come back to you with the address it gives them.
- **They have one.** Follow "Connecting to someone's Secretary".

## Connecting to someone's Secretary

1. **Get the address.** It ends in `.convex.site/mcp`. If you can run commands in their copy, `npx convex run apply/mcp:address` prints it. If not, give
   them that command to run there, and ask for what it prints. There is no key in it.
2. **Connect** to it as a remote MCP server (Streamable HTTP), signing in with OAuth. You can register yourself. If only they can add
   a server to you, tell them where; `README.md` says for some agents. A page of their Secretary opens, which they have to answer themselves: they enter a
   one-time code and press Allow. `npm run connect` in their copy prints one, which may go through the chat: it lets in one agent, within 15 minutes, and is
   then worth nothing. If neither you nor the agent that set it up can run that, they can paste their key instead: `npx convex env get MCP_KEY` in their own
   terminal. Never ask for the key yourself. If you can't do OAuth, the key also works as a bearer token, but only if they can enter it somewhere the chat doesn't keep.
3. **Check it** with `get_profile`, which changes nothing. Then follow the instructions the server gives you: they say how an application goes.
4. **Hearing back.** Reading or filling a form takes a few minutes. If you support MCP Events, subscribe to `application.updated`. If not, look with
   `list_applications` every couple of minutes while something is under way, and not otherwise. A filled form stays open for about ten minutes, so tell them at once.
5. **Their GitHub**, if they want CVs written for them. Secretary doesn't read it: you do, and save what matters with `save_project`. What has to be true is that you can read the
   repositories they want to draw on, private ones included, and that they said yes to it.
   - With the GitHub CLI: `gh auth status` says whether it is signed in as them. If not, run `gh auth login --web`, and they enter its code on any device. That sign-in can change their
     repositories too, so tell them, and only read. To allow less, they can make a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for chosen repositories, with Contents: read,
     and give it to `gh` in their own terminal, never in the chat.
   - Without it: a browser where they are signed in to GitHub, or your own GitHub connection, if you have one. Signed out, you see only what is public.

   The GitHub App from the setup doesn't do for this: it reaches their copy of Secretary and nothing else.

If applications stay at `observing`, their copy may not be switched on yet: that is step 5 of the setup below.

## Working on the code

Each file in `convex/` and `src/` starts with what it does.

- Push the backend with `npx convex dev --once`, never `npx convex deploy`.
- Checks: `npm run typecheck`, `npm test`, `node --import tsx --test workspace/*.test.ts`. They need Chrome, and no accounts.
- Never print or commit keys or `.env.local`.

## Setting up someone's own copy

Follow this when a person asks you to set Secretary up. Do what you can yourself, one step at a time, and say in a line what
each step is for. Ask them only for what only they can do: approve a sign-in, make an account, allow spending. They may have nothing but a phone, so give them
links, and never a command to run.

**What they do.** They need a GitHub account, a ChatGPT plan (Plus or Pro) and a card, and nothing else: they sign in to Convex and Modal with GitHub, and Modal needs a card on file, which it doesn't charge as set up here. They open two links from you:
Convex's, then a page of their own copy that holds the rest and ends with letting you in, for which some agents have to send a third. Don't send them to other sites one by one. Ask them to stay
around until they have pressed Allow, which comes as soon as the rest is in.

**Keys.** Never ask for one in the chat, nor print one: they enter it on that page. `npx convex env list --names-only`
shows what is already set, so you can pick up where an earlier attempt stopped. You could read the settings back
through Convex. Don't, except where a program here does it for you.

**The machine is yours**, if it is one of yours. Install, change, move and repair whatever you like on it, this checkout and its scripts included, without asking them. This file says what has to
be true, and its commands are one way there: if one doesn't suit your machine, or breaks, do it another way. Where that stops: they say yes to every sign-in, to spending, and to letting an agent in, and they
submit their applications themselves. Their keys and data stay theirs.
Once set up, Secretary runs in the cloud and needs the machine for only one thing: a Codex login, if they use their ChatGPT plan that way (below). So that has to be somewhere that lasts.

Before starting, tell them what they need, that Modal gives $30 of use free every month and that Secretary stops until the next month when it is used up, as long as they set the limit in step 2, and what using their ChatGPT plan
means (the first paragraph of "Using a ChatGPT plan"). Get a yes. If they have no plan, or would rather not use it, an API key works too: see "Paying by use" below.
The machine needs Node 22.19 or later, git, [uv](https://docs.astral.sh/uv/getting-started/installation/), which runs Modal's own program, and Codex (`npm install -g @openai/codex`).

**An earlier attempt** may have got part of the way. Look before you make anything: if `.env.local` in the checkout names a deployment, or their Convex account has a `secretary` project, go on with
that one. Never make a second, and never replace an `MCP_KEY` that is set. Ask the page only for what is missing.

1. **Convex**, first, because their page is on it. `npx convex login --no-open --login-flow poll --device-name secretary` prints an address: they open it on any device, choose GitHub to
   sign in, and approve. It lasts about five minutes, so run this when they are there to open it. Then create the project and push the backend.
   If it asks for a team, `npx convex login status` lists theirs, for `--team`. If there are several, ask which. It has to be a cloud deployment, or one with a public address, for the sandboxes to reach it.
   ```bash
   npm install
   npx convex dev --once --configure new --project secretary --dev-deployment cloud
   openssl rand -hex 32 | tr -d '\n' | npx convex env set MCP_KEY
   ```
   `MCP_KEY` protects their copy. They never need to see it.
2. **Their page.** This prints its link, for you to send at once, then does your part of each thing they do there, and exits when everything is in. The words after `--` are the names of
   what the page asks for, typed as they are, not values. If it is cut short, `npm run setup` alone goes on with the same page.
   ```bash
   npm run setup -- GITHUB MODAL CHATGPT
   ```
   - **GitHub**: they press one button for an empty private repository, and another for a GitHub App of their own, which they install on that repository alone. The program then puts this
     code there, and has git here push to it as the app, so you need no sign-in to GitHub. Not a fork: a fork of a public repository can't be private. Secretary runs
     `workspace/` from its `main`, and writes an issue there for each form it can't handle. The research agent would use the same app, so `RESEARCH` is set to `off`.
   - **Modal** runs the browsers. They sign in with GitHub and put a card on file, which Modal needs. They set the Workspace budget to $30 in [its settings](https://modal.com/settings/usage), then approve a
     link, which gives this copy a token of its own, kept in their Convex deployment's settings. Nothing runs on Modal before they say the limit is set, and you can't see whether it is. If Modal asks for an actual
     payment, have them stop and tell you what the page says. Whether to pay is theirs to decide: never pay, enter a card or press them to.
   - **ChatGPT**: they get a code there for Codex on this machine. When it is done, the command that `npm run plan` describes has run once, and is printed. Keep it going, as in "Using a ChatGPT plan".
   The link opens the same page in any browser until an hour after the last thing done there, so if they lose the page, send it again.
3. **Connect yourself**, when it says everything is in, and not before, as the question lasts 10 minutes. Start your sign-in to the address `npx convex run apply/mcp:address` prints.
   Your question then appears on their page, where they press Allow. The yes is theirs to give, not yours.
   - If your sign-in gives you a link to send them, send it. It opens that page.
   - If you see the address your sign-in wants to open, don't open it: `npm run connect -- '<that address>'` puts the question on the page they have open.

   If the page asks for a code, they are in another browser: `npm run connect` prints one to give them. If their agent is not you, see "Connecting to someone's Secretary".
   Then see whether you can read their GitHub, if they want CVs written for them: step 5 of "Connecting to someone's Secretary".
4. **Commit** any changes, once you have read the diff, and push them to `main`. No keys, and not `.env.local`.
5. **The image** is what switches Secretary on: nothing starts until its name is set. It is built on Modal from the commit you are on, so do step 4 first. It takes several minutes. Steps 4 and 5 need nothing
   from them, only Modal and GitHub done, so you can do both while they finish the page. It prints the name to set.
   ```bash
   npm run image
   npx convex env set SECRETARY_IMAGE secretary:<commit>
   ```
6. **Check it.** Within a couple of minutes `npx convex run improve/lab:ownerStatus` shows a commit as `base`, not `null`. Then track one real job on Greenhouse or Ashby
   that they choose. The form should be read within a few minutes. If not, look at `npx convex logs` and `npx convex run shared/costs:report`.

**The models** are named in `workspace/config.json`, and whoever pays must have them. To use others, change them there and push to `main`, and set `TESTDATA_MODEL` too.

**Paying by use**, in place of a ChatGPT plan: any endpoint with OpenAI's Responses API. Set `INFERENCE_BASE_URL` (OpenAI's is `https://api.openai.com/v1`), and name `INFERENCE_API_KEY` in place of
`CHATGPT` in step 2. Suggest they set a budget there. They can change between the two later.

**E2B instead of Modal**: name `E2B_API_KEY` in place of `MODAL` in step 2. It gives $100 of credit, once, and [asks some new accounts](https://e2b.dev/pricing) for a one-time $5 before anything works, which is why
it isn't the usual way. `BOXES` says which one a copy uses. Without it, it is E2B, so a copy from before the choice goes on as it was.

**Moving a copy from E2B to Modal**, also one whose setup stopped at E2B. Everything else in it stays.
1. Get this code into the checkout: `git remote -v` says which remote is `github.com/e24z/secretary`. Fetch and merge it, then `npm install` and `npx convex dev --once`.
2. `npm run setup -- MODAL`, with whatever else was still missing, such as `CHATGPT`. It prints a new link for them. This also removes the name of an image on E2B, so nothing starts until the next step.
3. Commit, push to their `main`, and build the image, as in steps 4 and 5 above.

**With the GitHub CLI** signed in as them, they need no app: `git remote rename origin upstream`, then `gh repo create secretary --private --source=. --remote=origin --push`, and `npx convex env set REPO <owner/name>`.
They then make a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for that repository alone, with Contents: read, Issues: read and write, Pull requests: read and write, and set
it as `GITHUB_TOKEN` in their own terminal. Leave `GITHUB` out of step 2.

## Using a ChatGPT plan

For a person whose model calls should use their ChatGPT plan. First tell them what it means, and get a yes: Secretary's model calls come out of the same quota as
their own ChatGPT and Codex use, also in the background, for their applications and for research if that is on. It never turns to an API key by itself when
the plan runs out.

One approval covers the model and what is left of the plan. Codex stays signed in on a machine that is on most of the time, yours or theirs, and that machine sends their Convex
the present access token, which lasted 10 days when we tried, and never the one that renews it. The calls go to the service Codex itself uses. OpenAI doesn't document
that way for other apps; say so if they ask. With no machine that stays on, use an API key instead.

The setup page does steps 1 and 2. By hand, or for a copy that is already set up:

1. **Codex** (`npm install -g @openai/codex`). If `codex login status` shows no ChatGPT sign-in, they turn on device code login in ChatGPT's security settings, you run
   `codex login --device-auth`, and they open the link on any device and enter the code. Never copy `auth.json` to another machine or let another program renew it: that signs both out.
2. **`npm run plan`** makes a key that can only send this, keeps it in `~/.config/secretary/plan.json`, and prints a command. Run it once, and see that it says `Sent`. If you lose the command, run
   `npm run plan` again: the key is a new one, the command the same.
3. **Keep it going.** This has to stay true, however you like to do it, and when it isn't, put it right:
   - Codex on this machine is signed in, and nothing else renews that login.
   - The command runs at least once an hour, and no model runs for it: it is a small program, not a task for an agent.
   - Both come back after the machine is restarted or replaced.

   To check, whenever you next use Secretary: `get_spending` shows `chatgptPlan`, and no `codexLogin`. The one thing here that
   needs the person is a new sign-in, if Codex's has ended.

If the machine stops, nothing changes until the token ends. Then everything waits for a new one, applications too, and Secretary says so in its reports.

**How much of it is used.** What they ask for may use all of the plan. Fixing itself stops once the 5-hour window or the week is down to its last 20%, whoever used the rest, and goes on when
that window resets. Only finishing the test of a fix already made may go past that.
- They change the 20 by telling their agent: `save_settings`, `keep`. `get_spending` says how it stands.
- At the plan's limit, a form that needs the model waits instead of failing. Reading goes on by itself afterwards. For filling, their agent is told when it can be started, as they have to be there to review it.

The model's answers say what is used, so this needs nothing more.

To stop using the plan: `npx convex run shared/codex:disconnect`. Model calls go back to the API key, if there is one.

If instead `INFERENCE_BASE_URL` is a proxy of theirs in front of a ChatGPT plan, set `INFERENCE_PLAN` to `chatgpt`, so that Secretary counts it as one.

## The research agent

Leave it off unless they ask for it. It can spend up to `RESEARCH_DAY_USD` ($10 by default) in any 24 hours, of which a ChatGPT plan's model calls are no part, and it starts by itself
once the app below is there and `RESEARCH` isn't `off`. It acts on GitHub as an app of their own, never anyone else's,
and its issues, comments, pull requests and merges carry the app's name.

When they turn it on, tell them that fixes can be slow, and why, in words like these: "Secretary shares your ChatGPT plan with you, so it stops fixing itself when the plan is nearly used up,
and goes on when it resets. Your applications always go first. Want it faster? Tell me." If they pay by use, it is `RESEARCH_DAY_USD` that holds it back. On Modal it also stops when it has used half of the free month.

If they made the app during setup, do step 2, then `npx convex env remove RESEARCH`, and it is on. If not:

1. **The app.** `npm run setup -- GITHUB` makes it with a button; then do step 2 and remove `RESEARCH`. By hand instead: they open this link, with a name nobody else has used in both places marked `NAME`, and press Create:
   `https://github.com/settings/apps/new?name=NAME&url=https://github.com/NAME&public=false&webhook_active=false&contents=write&pull_requests=write&issues=write&statuses=write`.
   They then generate a private key on its page, which downloads a `.pem` file, and install the app on their copy alone.
2. **Let it merge only what passed.** Secretary merges a fix that passed its test; this makes GitHub refuse any other
   (`secretary/exam`). The owner is not held to it. GitHub refuses this on a private repository
   without a paid plan. If it does, tell them that nothing but its instructions would then stop the agent changing `main`, and let them decide.
   This needs the GitHub CLI signed in as them (`gh auth login --web`, whose code they can enter on any device), and from then on so does pushing to `main` yourself:
   ```bash
   gh api repos/OWNER/secretary/rulesets --method POST --input - <<'JSON'
   {"name": "Only what passed the exam reaches main", "target": "branch", "enforcement": "active",
    "bypass_actors": [{"actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always"}],
    "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
    "rules": [{"type": "deletion"}, {"type": "non_fast_forward"},
     {"type": "pull_request", "parameters": {"required_approving_review_count": 0, "dismiss_stale_reviews_on_push": false,
       "require_code_owner_review": false, "require_last_push_approval": false, "required_review_thread_resolution": false}},
     {"type": "required_status_checks", "parameters": {"strict_required_status_checks_policy": false,
       "required_status_checks": [{"context": "secretary/exam"}]}}]}
   JSON
   ```
   An older copy has `true` there, and refuses a fix whenever `main` has moved since. Put the same rules, with `false`, on it: `gh api repos/OWNER/secretary/rulesets` gives its
   number, and `--method PUT` to `rulesets/<number>` replaces it.
3. **The settings**, if the app was made by hand, the key last. The app's id is on its page; the installation's is the number that ends the address of the page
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
| `PUBLIC_URL` | A domain of their own that passes `/review`, `/review/ping` and `/upload` on to the deployment |
| `TESTDATA_MODEL` | The model that invents test applicants |
| `RESEARCH` | `off` keeps the research agent off, though its app is there |
| `INFERENCE_PLAN` | `chatgpt` if `INFERENCE_BASE_URL` leads to a ChatGPT plan: see "Using a ChatGPT plan" |
| `RUN_CONCURRENCY` | Surveys and fills at once (8; E2B's free plan allows 10 sandboxes, research sessions and open reviews included) |
| `BOXES` | `modal` or `e2b`: where the sandboxes run. Set by the setup page |
| `RESEARCH_MONTH_BOX_USD` | The most research may spend on sandboxes in 31 days, in dollars (15 on Modal, so that half of its free $30 stays for applications; no limit on E2B) |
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
