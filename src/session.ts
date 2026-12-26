// One research session, in its box (convex/shared/boxes.ts, src/start.sh).
//
// It clones the repository, runs the researcher's own program there (workspace/research.ts) as the box's other user, and
// keeps the session's log, conversation, recording and network requests. The researcher works as any coding agent would:
// its own clone, git and gh, the box's Chrome, the open internet. It reaches the core over HTTP (convex/improve/researcher.ts).
// Convex ends the session, at a limit or when the researcher stops; this asks every 30 seconds whether it has. When a model call fails, this
// asks the model itself whether its account is at a limit, and if so ends the session at once: it could only sit there, and be paid for.
import { spawnSync } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { probe } from "../convex/shared/limit";
import { asAgent } from "./box";
import { RequestLog } from "./requests";
import { record, send } from "./record";

const session = { id: process.env.SESSION_ID as Id<"research">, secret: process.env.SESSION_SECRET! };
const convex = new ConvexHttpClient(process.env.CONVEX_URL!);
const WORK = process.env.WORK!, CLONE = join(WORK, "secretary");
const HOME = join(CLONE, ".state", "home"), CONVERSATION = join(CLONE, ".state", "conversation"); // .state is git-ignored
const BOT = process.env.BOT!; // the name its commits carry: the owner's GitHub App
const core = { CORE_URL: process.env.CORE_URL!, CORE_TOKEN: `${session.id}.${session.secret}` };

/** Its git and gh ask the core for a fresh token each time: one lasts an hour, and a session can be longer. */
const BIN = join(WORK, "bin"), GITCONFIG = join(WORK, "gitconfig");
const git = { ...core, GIT_CONFIG_GLOBAL: GITCONFIG, GIT_TERMINAL_PROMPT: "0" };

async function clone() {
  const script = async (name: string, line: string) => { await writeFile(join(BIN, name), `#!/bin/bash\n${line}\n`); await chmod(join(BIN, name), 0o755); };
  await mkdir(BIN, { recursive: true });
  await script("github-token", `curl -sfL -H "authorization: Bearer $CORE_TOKEN" "$CORE_URL/github-token"`);
  await script("git-credential", `[ "$1" = get ] && echo username=x-access-token && echo "password=$(${BIN}/github-token)"`);
  await script("gh", `GH_TOKEN="$(${BIN}/github-token)" exec /usr/bin/gh "$@"`);
  await writeFile(GITCONFIG, `[user]\n\tname = ${BOT}\n\temail = ${BOT}@users.noreply.github.com\n[credential]\n\thelper = ${BIN}/git-credential\n`);
  const r = spawnSync("git", ["clone", "-q", process.env.REPO_URL!, CLONE], { encoding: "utf8", env: { ...process.env, ...git } });
  if (r.status !== 0) throw new Error(`git clone: ${r.stderr}`);
  await symlink("/app/node_modules", join(WORK, "node_modules")); // above the clone, where Node looks next
  for (const dir of [HOME, CONVERSATION, join(CLONE, ".tmp")]) await mkdir(dir, { recursive: true });
  await writeFile(join(CLONE, ".git", "info", "exclude"), ".pi/\n.tmp/\n");
}

async function main() {
  await convex.mutation(api.improve.research.heartbeat, session);
  const log = createWriteStream(join(WORK, "log.jsonl"));
  const note = (text: string) => log.write(JSON.stringify({ at: Date.now(), core: text }) + "\n");
  const network = new RequestLog();
  await network.start(process.env.CDP_URL!);
  const stopRecording = record(join(WORK, "video.mp4"), 2);
  let ended = false, outcome = "", child: ReturnType<typeof asAgent> | undefined;
  const beat = setInterval(async () => {
    try { ended ||= !(await convex.mutation(api.improve.research.heartbeat, session)); } catch (e) { note(`heartbeat: ${e}`); }
    if (ended) { child?.kill("SIGTERM"); setTimeout(() => child?.kill("SIGKILL"), 15_000).unref(); }
  }, 30_000);
  try {
    await clone();
    const { model, reasoning } = JSON.parse(await readFile(join(CLONE, "workspace", "config.json"), "utf8")).research;
    const version = spawnSync("git", ["-C", CLONE, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    await convex.mutation(api.improve.research.runsOn, { ...session, version, model, reasoning });
    child = asAgent(join(CLONE, "workspace", "research.ts"), CLONE, { ...git, HOME, CDP_URL: process.env.CDP_URL!, GH_PROMPT_DISABLED: "1",
      PATH: `${BIN}:${process.env.PATH}`, PI_CODING_AGENT_SESSION_DIR: CONVERSATION });
    child.stdout!.pipe(log, { end: false });
    let asking = false;
    createInterface({ input: child.stdout! }).on("line", async (line) => {
      if (asking || ended || !line.includes('"modelError"')) return;
      asking = true;
      const limit = await probe(process.env.INFERENCE_BASE_URL!, model);
      if (limit) {
        note(`the model's account is at a limit: ${JSON.stringify(limit)}`);
        try { await convex.mutation(api.improve.research.atLimit, { ...session, limit }); ended = true; child?.kill("SIGTERM"); } catch (e) { note(`at a limit: ${e}`); }
      }
      asking = false;
    });
    child.stderr!.pipe(log, { end: false });
    const code = await new Promise<number | null>((ok) => child!.on("close", ok));
    outcome = code === 0 ? "research.ts ended" : `research.ts exited with ${code}`;
  } catch (e) { outcome = String(e); note(outcome); }
  clearInterval(beat);
  await stopRecording();
  await new Promise<void>((ok) => log.end(() => ok()));
  // The first by time is the researcher's own: the tests it runs start agents too, which write theirs beside it.
  const conversation = (await readdir(CONVERSATION).catch(() => [])).filter((f) => f.endsWith(".jsonl")).sort()[0];
  const keep = async (name: string, data: Buffer | string, type: string) => {
    const storageId = await send(await convex.mutation(api.improve.research.uploadUrl, session), data, type);
    await convex.mutation(api.improve.research.addFile, { ...session, name, storageId });
  };
  await keep("log.jsonl", await readFile(join(WORK, "log.jsonl")), "application/x-ndjson");
  if (conversation) await keep("conversation.jsonl", await readFile(join(CONVERSATION, conversation)), "application/x-ndjson");
  await keep("network.json", JSON.stringify({ seen: network.seen }), "application/json");
  if (existsSync(join(WORK, "video.mp4"))) await keep("video.mp4", await readFile(join(WORK, "video.mp4")), "video/mp4").catch(() => {});
  await convex.mutation(api.improve.research.finish, { ...session, outcome }); // changes nothing if the session has ended
  process.exit(0);
}

main().catch(async (e) => {
  console.error(e);
  await convex.mutation(api.improve.research.finish, { ...session, outcome: `the box failed: ${String(e).slice(0, 1000)}` }).catch(() => {});
  process.exit(1);
});
