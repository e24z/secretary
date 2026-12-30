// What the core reads and writes on GitHub, against a stand-in for its API that keeps every call.
import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { changesResearcher, commit, leaks, merge, refusal, researcherName, researcherToken, setExam } from "../convex/shared/repo";

let server: Server, calls: { method: string; path: string; auth: string; body: any }[] = [], replies: Record<string, unknown> = {};
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      const path = req.url!.replace("/repos/owner/copy", "");
      calls.push({ method: req.method!, path, auth: req.headers.authorization!, body: body && JSON.parse(body) });
      const reply = replies[path.split("?")[0]];
      res.writeHead(reply ? 200 : 404).end(JSON.stringify(reply ?? { message: "Not Found" }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  vi.stubEnv("GITHUB_API", `http://127.0.0.1:${(server.address() as { port: number }).port}`);
  vi.stubEnv("GITHUB_TOKEN", "owner");
});
beforeEach(() => { calls = []; replies = {}; });
it("goes to GitHub's own address unless told otherwise", async () => {
  const there = process.env.GITHUB_API!, went: string[] = [];
  delete process.env.GITHUB_API;
  vi.stubGlobal("fetch", async (url: string) => { went.push(url); return Response.json({ sha: "abc", commit: { tree: { sha: "t1" } } }); });
  try { await commit("main"); } finally { vi.unstubAllGlobals(); process.env.GITHUB_API = there; }
  expect(went).toEqual(["https://api.github.com/repos/owner/copy/commits/main"]);
});
afterAll(() => { server.close(); vi.unstubAllEnvs(); });

const file = (filename: string, patch?: string, more = {}) => ({ filename, status: "modified", changes: 1, patch, ...more });
const refused = (files: object[], values: string[] = [], candidate = true, behind_by = 0) => {
  replies["/compare/main...abc"] = { behind_by, files };
  return refusal("abc", values, candidate);
};

it("lets through a candidate that changes only workspace/ and contains the base", async () => {
  expect(await refused([file("workspace/fill.ts", "@@ -1 +1 @@\n-old\n+new"), file("workspace/gone.ts", undefined, { status: "removed" }),
    file("workspace/b.ts", undefined, { status: "renamed", previous_filename: "workspace/a.ts", changes: 0 })])).toBeNull();
});
it("refuses a candidate that changes the core, by any route, or lacks the base", async () => {
  expect(await refused([file("package.json", "+x")])).toMatch(/outside workspace\/ \(package.json\)/);
  expect(await refused([file("workspace/x.ts", "+x", { status: "renamed", previous_filename: "src/checker.ts" })])).toMatch(/outside workspace\/ \(src\/checker.ts\)/);
  expect(await refused([file("workspace/../src/x.ts", "+x"), file("workspacex/y.ts", "+x")])).toMatch(/workspacex/);
  expect(await refused([], [], true, 2)).toMatch(/does not contain main/);
});
it("refuses a candidate that changes the researcher itself", async () => {
  expect(await refused([file("workspace/fill.ts", "+x"), file("workspace/research.ts", "+x")])).toMatch(/researcher itself/);
  expect(await refused([file("workspace/research.ts", "+x")], [], false)).toBeNull(); // it may try one
});
it("merges the tested commit, and says why if GitHub won't", async () => {
  const pr = { merged: false, mergeable: true, merge_commit_sha: "", head: { sha: "abc" } };
  replies["/pulls/7/merge"] = { sha: "m1", merged: true };
  expect(await merge(7, "abc")).toBe("m1");
  expect(calls[0]).toMatchObject({ method: "PUT", body: { sha: "abc" } });
  replies = { "/pulls/7": { ...pr, mergeable: false } };
  await expect(merge(7, "abc")).rejects.toThrow(/conflicts with what is on main/);
  replies = { "/pulls/7": { ...pr, head: { sha: "later" } } };
  await expect(merge(7, "abc")).rejects.toThrow(/changed after the test began/);
  replies = { "/pulls/7": { ...pr, merged: true, merge_commit_sha: "m2" } }; // GitHub did it already
  expect(await merge(7, "abc")).toBe("m2");
});
it("refuses applicant data in what is added or in a file's name, in a trial too, but not in what is removed", async () => {
  expect(await refused([file("workspace/x.ts", "@@ @@\n+// ADA  lovelace")], ["Ada Lovelace", "UK"], false)).toMatch(/applicant data/);
  expect(await refused([file("workspace/ada lovelace.ts", "+x")], ["Ada Lovelace"])).toMatch(/applicant data/);
  expect(await refused([file("workspace/x.ts", "@@ @@\n-// Ada Lovelace\n+UK")], ["Ada Lovelace", "UK"])).toBeNull();
});
it("refuses what it cannot read: a binary or huge file, or more files than GitHub lists", async () => {
  expect(await refused([file("workspace/x.png")], [], false)).toMatch(/cannot read .*x.png/);
  expect(await refused(Array.from({ length: 300 }, (_, i) => file(`workspace/${i}`, "+x")), [], false)).toMatch(/too many/);
});
it("finds a pushed commit, and only by a plain name", async () => {
  replies["/commits/fix%2Fcity"] = { sha: "abc", commit: { tree: { sha: "t1" } } };
  expect(await commit("fix/city")).toEqual({ sha: "abc" });
  for (const ref of ["HEAD", "../x", "a b", ""]) await expect(commit(ref)).rejects.toThrow(/not a branch or commit/);
  await expect(commit("unpushed")).rejects.toThrow(/GitHub 404/);
});
it("matches applicant values of 6 characters or more, whatever their spacing and case", () => {
  expect(leaks("lives at 12  ANALYTICAL row", ["12 Analytical Row", "row"])).toEqual(["12 analytical row"]);
});
it("mints the researcher's token as its app, for this repository alone", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  vi.stubEnv("RESEARCHER_APP_ID", "12"); vi.stubEnv("RESEARCHER_INSTALLATION_ID", "34"); vi.stubEnv("RESEARCHER_APP_KEY", privateKey);
  replies["/app/installations/34/access_tokens"] = { token: "ghs_x" };
  expect(await researcherToken()).toBe("ghs_x");
  expect(calls[0]).toMatchObject({ method: "POST", body: { repositories: ["copy"], permissions: { contents: "write", statuses: "read" } } });
  calls = [];
  await setExam("abc", "success", "passed").catch(() => {}); // the core is the same app, with a token that can set the status
  expect(calls.map((c) => c.path)).toEqual(["/app/installations/34/access_tokens", "/statuses/abc"]);
  expect(calls[0].body.permissions).toMatchObject({ contents: "write", statuses: "write" });
  expect(calls[1].auth).toBe("Bearer ghs_x");
  calls = [];
  replies["/app"] = { slug: "adas-researcher" };
  expect(await researcherName()).toBe("adas-researcher[bot]");
  vi.stubEnv("RESEARCHER_APP_KEY", "");
  expect(JSON.parse(Buffer.from(calls[0].auth.split(".")[1], "base64url").toString())).toMatchObject({ iss: "12" });
});
it("knows a candidate that changes the researcher itself, which the owner merges", async () => {
  const config = (research: string, fill: string) => ({ content: Buffer.from(JSON.stringify({ research, fill })).toString("base64").replace(/(.{20})/g, "$1\n") });
  const changes = async (files: object[], mine = config("a", "a")) => {
    replies["/compare/main...abc"] = { behind_by: 0, files };
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, o: RequestInit) => url.includes("/contents/") ? Promise.resolve(Response.json(url.endsWith("ref=main") ? config("a", "a") : mine)) : real(url, o));
    try { return await changesResearcher("abc"); } finally { vi.unstubAllGlobals(); }
  };
  expect(await changes([file("workspace/fill.ts", "+x")])).toBe(false);
  expect(await changes([file("workspace/research.ts", "+x")])).toBe(true);
  expect(await changes([file("workspace/x.ts", "+x", { status: "renamed", previous_filename: "workspace/research.ts" })])).toBe(true);
  expect(await changes([file("workspace/config.json", "+x")], config("a", "b"))).toBe(false); // another model for fills: the test tries it
  expect(await changes([file("workspace/config.json", "+x")], config("b", "a"))).toBe(true);
});
