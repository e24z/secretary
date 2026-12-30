import { describe, expect, it } from "vitest";
import { issueBody, issueTitle } from "../convex/improve/issues";
import { givesAway } from "../convex/shared/forms";
import { reachable } from "../convex/shared/reach";
import { packetErrors, unprepared } from "../convex/shared/packet";
import { questions } from "./fixtures/form";

describe("an incident's issue", () => {
  it("is written from public facts alone", () => {
    const facts = { id: "inc1", status: "open" as const, url: "https://job-boards.greenhouse.io/acme/jobs/86", system: "greenhouse", version: "02fd17c4a7cd96",
      problem: "the observation breaks the contract: location_city: needs options", failures: 2, sessions: 1, openedAt: Date.UTC(2026, 11, 19, 12, 30), resolution: null, issue: null, private: false };
    expect(issueTitle(facts)).toBe("Secretary cannot read job-boards.greenhouse.io/acme/jobs/86");
    const body = issueBody(facts);
    for (const s of ["Failed surveys: 2", "location_city: needs options", "02fd17c4a7", "2026-12-19 12:30 UTC", "Refs #", "<!-- secretary-incident: inc1 -->"])
      expect(body).toContain(s);
    expect(issueBody({ ...facts, problem: "a ```fence``` inside" })).not.toMatch(/a ```fence/);
  });
  it("says nothing of which employer when the owner is applying there", () => {
    const facts = { id: "inc1", status: "open" as const, url: "https://job-boards.greenhouse.io/acme/jobs/86", system: "greenhouse", version: "02fd17c4a7cd96",
      problem: "Acme: city needs options", failures: 2, sessions: 1, openedAt: 0, resolution: null, issue: null, private: true };
    expect(issueTitle(facts)).toBe("Secretary cannot read a form on greenhouse");
    expect(issueBody(facts)).toContain("Application system: greenhouse");
    expect(issueBody(facts)).not.toMatch(/acme|86|options/i);
    const own = { ...facts, url: "https://careers.acme.com/jobs/86", system: "acme" }; // the system's name would be the employer's
    expect(issueTitle(own) + issueBody(own)).not.toMatch(/acme/);
  });
  it("knows what in an address gives the employer away, and not what many share", () => {
    expect(givesAway("https://job-boards.greenhouse.io/acme/jobs/8612345")).toEqual(["job-boards.greenhouse.io/acme", "8612345"]);
    expect(givesAway("https://acme.wd1.myworkdayjobs.com/en-US/site/job/x")).toEqual(["acme.wd1.myworkdayjobs.com"]);
    expect(givesAway("https://careers.acme.com/jobs/86")).toEqual(["careers.acme.com"]);
  });
});

describe("what an applicant's fill may reach", () => {
  it("is the form's site and the hosts its survey reached, over https, and nothing else", () => {
    expect(reachable("https://job-boards.greenhouse.io/acme/jobs/86", ["https://boards-api.greenhouse.io/v1/x", "https://maps.googleapis.com/place?q=x",
      "wss://live.example.com/s", "http://plain.example.net/", "data:image/png;base64,xx", "not a url"]))
      .toEqual(["greenhouse.io", "*.greenhouse.io", "maps.googleapis.com", "live.example.com"]);
    expect(reachable("https://jobs.example.co.uk/1", [])).toEqual(["example.co.uk", "*.example.co.uk"]);
  });
});

describe("packet rules", () => {
  it("names the question and the reason", () => {
    expect(packetErrors(questions, { country: "Narnia", langs: "English", cv: "my cv", nope: "x", name: ["a", "b"] })).toEqual([
      '"country" (Country): "Narnia" is not one of the options: ["France","Kenya"]',
      '"cv" (CV): takes a document, not text',
      '"nope": no question has this key',
      '"name" (Full name): takes one answer, got 2',
    ]);
    expect(packetErrors(questions, { langs: ["English", "Latin"] })).toEqual(['"langs" (Languages): "Latin" is not one of the options: ["English","French"]']);
  });
  it("counts a conditional required question only when its answer reveals it", () => {
    expect(unprepared(questions, { name: "A", country: "France", auth: "Yes", cv: { file: "cv.pdf", sha256: "x" } })).toEqual([]);
    expect(unprepared(questions, { name: "A", country: "France", auth: "No", cv: { file: "cv.pdf", sha256: "x" } })).toEqual(["visa"]);
  });
});

