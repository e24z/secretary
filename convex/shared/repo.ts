// The repository on GitHub, as the core reads and writes it: over GitHub's own API, nothing checked out.
//
// A version of the researcher's side is a commit, and the current version is the base branch: applicants' surveys and
// fills run from it. The researcher branches, pushes and opens pull requests itself, in its own box, as the owner's
// own GitHub App (RESEARCHER_APP_ID); GitHub's rules keep the app off the base branch. The core comments and labels as the owner
// (GITHUB_TOKEN), and never merges: the owner does.
import { importPKCS8, SignJWT } from "jose";

/** The owner's copy on GitHub, owner/name. */
export const REPO = process.env.REPO ?? "";
export const BASE = "main";
/** What a candidate may change: the researcher's side. Anything else (the sealed core, package.json) is refused. */
const WRITABLE = "workspace/";

const API = () => process.env.GITHUB_API ?? "https://api.github.com";

/** One call to GitHub's API, as the owner unless given another authorization. */
export async function github<T>(path: string, o: { method?: string; body?: object; authorization?: string } = {}): Promise<T> {
  if (!REPO) throw new Error("Set REPO to your copy of this repository, owner/name");
  const res = await fetch(`${API()}${path}`, { method: o.method ?? (o.body ? "POST" : "GET"), body: o.body && JSON.stringify(o.body),
    headers: { authorization: o.authorization ?? `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "secretary" } });
  if (!res.ok) throw new Error(`GitHub ${res.status} on ${path}: ${(await res.text()).slice(0, 300)}`);
  return res.status === 204 ? (undefined as T) : res.json();
}

/** The commit a pushed branch or sha names, and its tree. */
export async function commit(ref: string): Promise<{ sha: string; tree: string }> {
  if (!/^[\w./-]+$/.test(ref) || ref.includes("..") || ref === "HEAD") throw new Error(`not a branch or commit on GitHub: ${ref}`);
  const c = await github<{ sha: string; commit: { tree: { sha: string } } }>(`/repos/${REPO}/commits/${encodeURIComponent(ref)}`);
  return { sha: c.sha, tree: c.commit.tree.sha };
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
 * check. As a `candidate` also: it changes anything outside WRITABLE, or does not contain the base (what is evaluated
 * must be exactly what would be merged).
 */
export async function refusal(sha: string, applicantValues: string[], candidate: boolean): Promise<string | null> {
  const { behind_by, files = [] } = await github<Compared>(`/repos/${REPO}/compare/${BASE}...${sha}?per_page=100`);
  if (candidate) {
    if (behind_by) return `it does not contain ${BASE}: merge ${BASE} into it first`;
    const outside = files.flatMap((f) => [f.filename, f.previous_filename ?? f.filename]).filter((f) => !f.startsWith(WRITABLE));
    if (outside.length) return `it changes files outside ${WRITABLE} (${[...new Set(outside)].slice(0, 5).join(", ")}); report core problems to the owner instead`;
  }
  if (files.length >= MAX_FILES) return `it changes ${MAX_FILES} files or more, too many to check`;
  const unread = files.filter((f) => f.patch === undefined && f.status !== "removed" && !(f.status === "renamed" && !f.changes));
  if (unread.length) return `the core cannot read what it adds in ${unread.slice(0, 5).map((f) => f.filename).join(", ")} (empty, binary or too large)`;
  const added = files.map((f) => [f.filename, ...(f.patch ?? "").split("\n").filter((l) => l.startsWith("+")).map((l) => l.slice(1))].join("\n")).join("\n");
  return leaks(added, applicantValues).length ? "it adds applicant data, or says where they are applying, and the repository may be public" : null;
}

export const comment = (n: number, body: string) => github(`/repos/${REPO}/issues/${n}/comments`, { body: { body } });

/**
 * A 1-hour token for the researcher's app, for this repository alone. The researcher's git and gh ask for one each time
 * they need it. RESEARCHER_APP_KEY is the app's private key as PKCS#8 (openssl pkcs8 -topk8 -nocrypt -in app.pem).
 */
export async function researcherToken(): Promise<string> {
  const { token } = await github<{ token: string }>(`/app/installations/${process.env.RESEARCHER_INSTALLATION_ID}/access_tokens`,
    { authorization: await asApp(), body: { repositories: [REPO.split("/")[1]] } });
  return token;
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
  const res = await fetch(`${API()}/repos/${REPO}/tarball/${sha}`, { headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, "user-agent": "secretary" } });
  if (!res.ok) throw new Error(`GitHub ${res.status} for the files of ${sha}`);
  return new Uint8Array(await res.arrayBuffer());
}
