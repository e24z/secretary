/** The domains an applicant's fill may reach: the form's site, whole, and each host its survey reached. */
export function reachable(form: string, requests: string[]): string[] {
  const host = new URL(form).hostname, parts = host.split(".");
  // The site: the last two labels, or three under a country's second level (co.uk).
  const n = parts.length > 2 && parts.at(-1)!.length === 2 && ["co", "com", "ac", "org", "gov", "net", "edu"].includes(parts.at(-2)!) ? 3 : 2;
  const site = parts.slice(-n).join(".");
  const hosts = requests.flatMap((r) => { try { const u = new URL(r); return /^(https|wss):$/.test(u.protocol) ? [u.hostname] : []; } catch { return []; } });
  return [...new Set([site, `*.${site}`, ...hosts.filter((h) => h !== site && !h.endsWith(`.${site}`))])];
}
