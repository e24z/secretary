// The small web pages: their frame, and text made safe to put in one.
export const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** `guarded`: for a page that takes a key or a yes. Never inside another page, where a click could be stolen, and kept nowhere. */
export function page(body: string, status = 200, guarded = false): Response {
  return new Response(`<!doctype html><meta name=viewport content="width=device-width"><body style="font:16px system-ui;margin:0">${body}</body>`, { status, headers: {
    "content-type": "text/html; charset=utf-8",
    ...(guarded ? { "content-security-policy": "frame-ancestors 'none'", "cache-control": "no-store", "referrer-policy": "no-referrer" } : {}) } });
}
