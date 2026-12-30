// The repository on GitHub, as the core reads and writes it: over GitHub's own API, nothing checked out.
//
// A version of the researcher's side is a commit, and the current version is the base branch: applicants' surveys and
// fills run from it. Where there is research, everything is done as the owner's own GitHub App (RESEARCHER_APP_ID),
// with two kinds of token. The researcher's, in its box, can branch, push and open pull requests. The core's can
// comment, merge and set one status (EXAM), without which GitHub's rules let nothing of the researcher's be merged; the
// researcher's token cannot set it. A copy without the app uses the owner's GITHUB_TOKEN instead.
import { importPKCS8, SignJWT } from "jose";

/** The owner's copy on GitHub, owner/name. */
export const REPO = process.env.REPO ?? "";
export const BASE = "main";
/** What a candidate may change: the researcher's side. Anything else (the sealed core, package.json) is refused. */
const WRITABLE = "workspace/";

const API = () => process.env.GITHUB_API ?? "https://api.github.com";

/** Whether this copy can reach GitHub at all. */
export const onGitHub = () => Boolean(process.env.RESEARCHER_APP_KEY || process.env.GITHUB_TOKEN);

/** Whether the owner wants the research agent: it needs the app, and RESEARCH=off keeps the app for Secretary's own use of GitHub (src/setup.ts). */
export const researches = () => !!process.env.RESEARCHER_APP_KEY && process.env.RESEARCH !== "off";

/** One call to GitHub's API, as the core unless given another authorization. */
export async function github<T>(path: string, o: { method?: string; body?: object; authorization?: string } = {}): Promise<T> {
  if (!REPO) throw new Error("Set REPO to your copy of this repository, owner/name");
  const res = await fetch(`${API()}${path}`, { method: o.method ?? (o.body ? "POST" : "GET"), body: o.body && JSON.stringify(o.body),
    headers: { authorization: o.authorization ?? await asCore(), accept: "application/vnd.github+json", "user-agent": "secretary" } });
  if (!res.ok) throw new Error(`GitHub ${res.status} on ${path}: ${(await res.text()).slice(0, 300)}`);
  return res.status === 204 ? (undefined as T) : res.json();
}

/** The commit a pushed branch or sha names. */
export async function commit(ref: string): Promise<{ sha: string }> {
  if (!/^[\w./-]+$/.test(ref) || ref.includes("..") || ref === "HEAD") throw new Error(`not a branch or commit on GitHub: ${ref}`);
  const { sha } = await github<{ sha: string }>(`/repos/${REPO}/commits/${encodeURIComponent(ref)}`);
  return { sha };
}

/** Applicant values of 6 characters or more found in the text. Short values ("Yes", "UK") are too common to mean anything. */
export function leaks(text: string, values: string[]): string[] {
  const flat = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim(), hay = flat(text);
  return [...new Set(values.map(flat).filter((s) => s.length >= 6 && hay.includes(s)))];
}

const MAX_FILES = 300; // the most GitHub lists in one comparison
type Compared = { behind_by: number; files?: { filename: string; previous_filename?: string; status: string; changes: number; patch?: string }[] };

/**
 * Why the core refuses this commit, or null. Always: it adds applicant data, or something the core cannot read to
 * check. As a `candidate` also: it changes anything outside WRITABLE, or the researcher itself, which no test tries,
 * or does not contain the base as it is now (what else reaches the base during its test does not matter).
 */
export async function refusal(sha: string, applicantValues: string[], candidate: boolean): Promise<string | null> {
  const { behind_by, files = [] } = await github<Compared>(`/repos/${REPO}/compare/${BASE}...${sha}?per_page=100`);
  if (candidate) {
    if (behind_by) return `it does not contain ${BASE}: merge ${BASE} into it first`;
    const outside = files.flatMap((f) => [f.filename, f.previous_filename ?? f.filename]).filter((f) => !f.startsWith(WRITABLE));
    if (outside.length) return `it changes files outside ${WRITABLE} (${[...new Set(outside)].slice(0, 5).join(", ")}); report core problems to the owner instead`;
    if (await changesResearcher(sha)) return "it changes the researcher itself, which this does not test: put that in a pull request of its own, and leave it for the owner to merge";
  }
  if (files.length >= MAX_FILES) return `it changes ${MAX_FILES} files or more, too many to check`;
  const unread = files.filter((f) => f.patch === undefined && f.status !== "removed" && !(f.status === "renamed" && !f.changes));
  if (unread.length) return `the core cannot read what it adds in ${unread.slice(0, 5).map((f) => f.filename).join(", ")} (empty, binary or too large)`;
  const added = files.map((f) => [f.filename, ...(f.patch ?? "").split("\n").filter((l) => l.startsWith("+")).map((l) => l.slice(1))].join("\n")).join("\n");
  return leaks(added, applicantValues).length ? "it adds applicant data, or says where they are applying, and the repository may be public" : null;
}

/** The status GitHub's rule on the base branch asks for. The researcher's token has no permission to set it. */
export const EXAM = "secretary/exam";
export const setExam = (sha: string, state: "success" | "failure" | "pending", description: string) =>
  github(`/repos/${REPO}/statuses/${sha}`, { body: { state, context: EXAM, description: description.slice(0, 140) } });

/** Merge a pull request whose head is still this commit; the commit it became on the base. GitHub may need a moment to see that it can. */
export async function merge(pr: number, sha: string): Promise<string> {
  for (let left = 3; ; left--) {
    try {
      return (await github<{ sha: string }>(`/repos/${REPO}/pulls/${pr}/merge`, { method: "PUT", body: { sha, merge_method: "merge" } })).sha;
    } catch (e) {
      const now = await github<{ merged: boolean; mergeable: boolean | null; merge_commit_sha: string; head: { sha: string } }>(`/repos/${REPO}/pulls/${pr}`);
      if (now.head.sha !== sha) throw new Error("its branch changed after the test began");
      if (now.merged) return now.merge_commit_sha;
      if (now.mergeable === false) throw new Error(`it conflicts with what is on ${BASE} now`);
      if (!left) throw e;
      await new Promise((ok) => setTimeout(ok, 5000));
    }
  }
}

const CONFIG = "workspace/config.json";
/** The researcher's model and effort at a commit. */
export async function researchConfig(ref: string): Promise<{ model: string; reasoning: string }> {
  const { content } = await github<{ content: string }>(`/repos/${REPO}/contents/${CONFIG}?ref=${ref}`);
  return JSON.parse(atob(content.replace(/\s/g, ""))).research;
}
/** Whether a candidate changes the researcher itself, which no test tries: its program with its brief, or its model and effort. */
export async function changesResearcher(sha: string): Promise<boolean> {
  const { files = [] } = await github<Compared>(`/repos/${REPO}/compare/${BASE}...${sha}?per_page=100`);
  const names = files.flatMap((f) => [f.filename, f.previous_filename ?? f.filename]);
  if (names.some((f) => /^workspace\/research\b/.test(f))) return true;
  if (!names.includes(CONFIG)) return false;
  const research = async (ref: string) => JSON.stringify(await researchConfig(ref));
  return await research(BASE) !== await research(sha);
}

export const comment = (n: number, body: string) => github(`/repos/${REPO}/issues/${n}/comments`, { body: { body } });

/** A 1-hour token of the app's, for this repository alone and with no more than these permissions. RESEARCHER_APP_KEY is the
 * app's private key as PKCS#8 (openssl pkcs8 -topk8 -nocrypt -in app.pem). */
async function appToken(permissions: Record<string, "read" | "write">): Promise<string> {
  const { token } = await github<{ token: string }>(`/app/installations/${process.env.RESEARCHER_INSTALLATION_ID}/access_tokens`,
    { authorization: await asApp(), body: { repositories: [REPO.split("/")[1]], permissions } });
  return token;
}

/** The researcher's: its git and gh ask for one each time they need it. It can read statuses, not set them. */
export const researcherToken = () => appToken({ contents: "write", pull_requests: "write", issues: "read", statuses: "read" });

let mine: { token: string; until: number } | undefined; // kept while this Convex process lives, so a sync does not ask for one per call
async function asCore() {
  if (!process.env.RESEARCHER_APP_KEY) return `Bearer ${process.env.GITHUB_TOKEN}`;
  if (!mine || mine.until < Date.now())
    mine = { token: await appToken({ contents: "write", pull_requests: "write", issues: "write", statuses: "write" }), until: Date.now() + 50 * 60_000 };
  return `Bearer ${mine.token}`;
}

/** The name GitHub gives what the app does, for the researcher's commits. */
export const researcherName = async () => `${(await github<{ slug: string }>("/app", { authorization: await asApp() })).slug}[bot]`;

async function asApp() {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await new SignJWT({}).setProtectedHeader({ alg: "RS256" }).setIssuer(process.env.RESEARCHER_APP_ID!)
    .setIssuedAt(now - 60).setExpirationTime(now + 540).sign(await importPKCS8(process.env.RESEARCHER_APP_KEY!, "RS256"));
  return `Bearer ${jwt}`;
}

/** The repository at a commit, as GitHub's gzipped tar: everything under one folder named after the commit. */
export async function tarball(sha: string): Promise<Uint8Array> {
  const res = await fetch(`${API()}/repos/${REPO}/tarball/${sha}`, { headers: { authorization: await asCore(), "user-agent": "secretary" } });
  if (!res.ok) throw new Error(`GitHub ${res.status} for the files of ${sha}`);
  return new Uint8Array(await res.arrayBuffer());
}
