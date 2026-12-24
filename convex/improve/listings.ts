// Which public listings are worth practising on: open 2027 roles in the UK for people starting out, on
// application systems whose own public record of the listing can confirm it.
const COUNTRY = /\b(?:united kingdom|uk|england|scotland|wales|northern ireland)\b/i;
const UK = /\b(?:united kingdom|uk|england|scotland|wales|northern ireland|london|glasgow|edinburgh|belfast|cambridge|oxford|bristol|manchester|birmingham|leeds|worcester|reading|marlow|newcastle|southampton|guildford|warwick|sheffield|nottingham|cardiff|aberdeen)\b/i;
const eligible = (title: string) => /\b2027\b/.test(title) && /\b(?:graduate|new grad|intern(?:ship)?|placement|early careers?)\b/i.test(title);

export interface Listing { title: string; url: string; location: string; date: string; countryConfirmed: boolean }
export function candidates(data: unknown): Listing[] {
  const value = data as { listings?: unknown[] };
  const rows = Array.isArray(data) ? data : value?.listings ?? [];
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((r) => {
    if (!r || typeof r.title !== "string" || typeof r.url !== "string" || typeof r.location !== "string") return [];
    if (!eligible(r.title) || (r.locationCountryCode ? r.locationCountryCode !== "GB" : !UK.test(r.location))) return [];
    const date = r.postedAt ?? r.date_discovered ?? "";
    return [{ title: r.title, url: r.url, location: r.location, date: typeof date === "string" ? date : "", countryConfirmed: r.locationCountryCode === "GB" || COUNTRY.test(r.location) }];
  });
}

export interface ATS { identity: string; url: string; endpoint: string; kind: "workday" | "greenhouse" | "smartrecruiters" }
// Only deterministic public posting paths are accepted. Never follow links supplied by listing content.
export function posting(raw: string): ATS | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
  const host = u.hostname;
  const path = u.pathname.replace(/\/$/, "");
  const workday = /^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/.exec(host);
  const role = /^\/(?:[a-z]{2}-[a-z]{2}\/)?([\w-]+)(\/job\/[\w.%~-]+\/[\w.%~-]+)$/i.exec(path);
  if (workday && role) {
    const [, site, job] = role;
    return { kind: "workday", identity: `${host}/${site}${job}`, url: `https://${host}/${site}${job}`, endpoint: `https://${host}/wday/cxs/${workday[1]}/${site}${job}` };
  }
  const greenhouse = /^\/([\w-]+)\/jobs\/(\d+)$/.exec(path);
  if (["boards.greenhouse.io", "job-boards.greenhouse.io", "job-boards.eu.greenhouse.io"].includes(host) && greenhouse) {
    const [, board, id] = greenhouse;
    return { kind: "greenhouse", identity: `greenhouse/${board}/${id}`, url: `https://${host}${path}`, endpoint: `https://boards-api.greenhouse.io/v1/boards/${board}/jobs/${id}` };
  }
  const smart = /^\/([\w-]+)\/(\d+)(?:-[\w%-]+)?$/.exec(path);
  if (host === "jobs.smartrecruiters.com" && smart) {
    const [, company, id] = smart;
    return { kind: "smartrecruiters", identity: `smartrecruiters/${company}/${id}`, url: `https://${host}${path}`, endpoint: `https://api.smartrecruiters.com/v1/companies/${company}/postings/${id}` };
  }
  return null;
}

export function verified(ats: ATS, data: any): boolean {
  if (ats.kind === "workday") {
    const info = data?.jobPostingInfo;
    return !!(info?.canApply && info.posted && info.country?.descriptor === "United Kingdom" && eligible(info.title ?? ""));
  }
  if (ats.kind === "greenhouse") {
    const deadline = data?.application_deadline;
    return !!(data?.id && eligible(data.title ?? "") && UK.test(data.location?.name ?? "") && (!deadline || Date.parse(deadline) > Date.now()));
  }
  return !!(data?.id && eligible(data.name ?? "") && data.location?.country?.toLowerCase() === "gb");
}
