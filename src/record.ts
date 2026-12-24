// What a box keeps: a video of its display, and files in Convex's storage.
import { spawn } from "node:child_process";

/** Record the box's display. Returns what stops it and finishes the file. */
export function record(out: string, fps: number): () => Promise<void> {
  const ff = spawn("ffmpeg", ["-y", "-f", "x11grab", "-framerate", String(fps), "-i", process.env.DISPLAY!, "-pix_fmt", "yuv420p", out], { stdio: ["pipe", "ignore", "ignore"] });
  const closed = new Promise<void>((ok) => { ff.on("close", () => ok()); ff.on("error", () => ok()); });
  return async () => { if (ff.exitCode === null) ff.stdin.write("q"); await closed; };
}

/** Send a file to an upload address of Convex's storage; its storage id. */
export async function send(url: string, data: Buffer | string, type: string) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": type }, body: typeof data === "string" ? data : new Uint8Array(data) });
  if (!res.ok) throw new Error(`upload: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).storageId;
}
