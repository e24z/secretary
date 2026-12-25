/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { beforeEach, expect, it, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import schema from "../convex/schema";
import { register } from "@convex-dev/state-machines/test";
import { candidates, posting, verified } from "../convex/improve/listings";

const modules = import.meta.glob("../convex/**/*.*s");
const url = "https://job-boards.greenhouse.io/example/jobs/123";

it("requires a UK 2027 early-career listing and checks live ATS fields", () => {
  const job = { title: "Graduate Programme 2027", url, location: "London, UK", locationCountryCode: "GB" };
  expect(candidates([job, { ...job, title: "Graduate Programme 2026" }, { ...job, locationCountryCode: "US" }, { ...job, title: "Senior Engineer 2027" }])).toHaveLength(1);
  const ats = posting(url)!;
  expect(posting(`${url}?utm_source=feed`)?.identity).toBe(ats.identity);
  expect(posting("https://job-boards.greenhouse.io.evil.example/example/jobs/123")).toBeNull();
  expect(posting("https://user:pass@job-boards.greenhouse.io/example/jobs/123")).toBeNull();
  expect(verified(ats, { id: 123, title: job.title, location: { name: "London" } })).toBe(true);
  expect(verified(ats, { id: 123, title: job.title, location: { name: "Berlin" } })).toBe(false);
  expect(verified(ats, { id: 123, title: job.title, location: { name: "London" }, application_deadline: "2000-01-01" })).toBe(false);
});

it("atomically queues an applicant-free survey only once, respecting the daily limit", async () => {
  const t = convexTest(schema, modules);
  register(t);
  await t.mutation(internal.improve.lab.setBase, { sha: "main" });
  expect(await t.mutation(internal.improve.discovery.admit, { url })).toMatch(/research is off/); // no GitHub App
  vi.stubEnv("RESEARCHER_APP_KEY", "key"); vi.stubEnv("RESEARCH_SESSIONS", "0");
  expect(await t.mutation(internal.improve.discovery.admit, { url })).toMatch(/research is off/);
  vi.stubEnv("RESEARCH_SESSIONS", "1");
  expect(await t.mutation(internal.improve.discovery.admit, { url })).toBe("queued");
  expect(await t.mutation(internal.improve.discovery.admit, { url })).toBe("known");
  expect(await t.mutation(internal.improve.discovery.admit, { url: `${url}4` })).toBe("queued");
  expect(await t.mutation(internal.improve.discovery.admit, { url: `${url}5` })).toBe("daily limit");
  const state = await t.run(async (ctx) => ({ runs: await ctx.db.query("runs").collect(), forms: await ctx.db.query("forms").collect(), applications: await ctx.db.query("applications").collect() }));
  expect(state.runs).toHaveLength(2);
  expect(state.forms).toHaveLength(2);
  expect(state.applications).toHaveLength(0);
  for (const run of state.runs) {
    expect(run).toMatchObject({ kind: "survey", version: "main", status: "queued" });
    expect(run.applicationId).toBeUndefined();
    expect(run.testPacketId).toBeUndefined();
    expect(run.holdout).toBe(state.forms.find((f) => f._id === run.formId)!.holdout);
  }
});

it("queues a form the owner names, new or known, whatever the limits, and once at a time", async () => {
  const t = convexTest(schema, modules);
  register(t);
  await t.mutation(internal.improve.lab.setBase, { sha: "main" });
  vi.stubEnv("RESEARCH_SESSIONS", "0");
  await t.mutation(internal.improve.lab.addForm, { url }); // in the pool, never read
  for (const n of ["", "4", "5"]) expect(await t.mutation(internal.improve.discovery.practise, { url: `${url}${n}` })).toBe("queued");
  expect(await t.mutation(internal.improve.discovery.practise, { url })).toBe("already queued");
  const { runs, forms } = await t.run(async (ctx) => ({ runs: await ctx.db.query("runs").collect(), forms: await ctx.db.query("forms").collect() }));
  expect(forms).toHaveLength(3);
  expect(runs).toHaveLength(3);
  for (const run of runs) {
    expect(run).toMatchObject({ kind: "survey", version: "main", status: "queued", holdout: forms.find((f) => f._id === run.formId)!.holdout });
    expect(run.trial).toBeUndefined(); // a trial's failure would open no incident
  }
});
