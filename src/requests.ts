// Writes down every request the browser makes, on every tab, frame and worker, and stops none of them.
// The list from a form's survey, made with nobody's data, decides which sites an applicant's fill may reach
// (convex/shared/reach.ts); Modal or E2B holds the fill to it. So code a model wrote cannot send answers somewhere new.

export interface SeenRequest { method: string; url: string; navigation: boolean; postData?: string }

type Msg = { id?: number; method?: string; params?: any; sessionId?: string; result?: any };
const RECORDED = ["page", "iframe", "worker", "service_worker", "shared_worker"];

export class RequestLog {
  seen: SeenRequest[] = [];
  private ws?: WebSocket;
  private next = 0;
  private waiting = new Map<number, (m: Msg) => void>();

  /** On its own CDP connection; new targets wait until recording is on, so no early request is missed. */
  async start(cdp: string) {
    const { webSocketDebuggerUrl } = await (await fetch(`${cdp}/json/version`)).json();
    const ws = (this.ws = new WebSocket(webSocketDebuggerUrl));
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
    ws.onmessage = (e) => this.onMessage(JSON.parse(String(e.data)));
    await this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    const { targetInfos } = await this.send("Target.getTargets");
    for (const t of targetInfos) if (t.type === "page" && !t.attached) await this.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
  }

  private send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    if (this.ws?.readyState !== WebSocket.OPEN) return Promise.resolve({}); // closed: the recording is over
    const id = ++this.next;
    this.ws!.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((ok) => this.waiting.set(id, (m) => ok(m.result ?? {})));
  }

  private async onMessage(m: Msg) {
    if (m.id) return this.waiting.get(m.id)?.(m), this.waiting.delete(m.id);
    if (m.method === "Target.attachedToTarget") {
      const { sessionId, targetInfo, waitingForDebugger } = m.params;
      if (RECORDED.includes(targetInfo.type)) await this.send("Network.enable", {}, sessionId);
      if (["page", "iframe"].includes(targetInfo.type))
        await this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
      if (waitingForDebugger) await this.send("Runtime.runIfWaitingForDebugger", {}, sessionId);
    }
    if (m.method === "Network.requestWillBeSent") {
      const { request, type } = m.params;
      this.seen.push({ method: request.method, url: request.url, navigation: type === "Document", postData: request.postData });
    }
  }

  close() { this.ws?.close(); }
}
