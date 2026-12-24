// A stand-in for the model endpoint: answers each request (OpenAI's Responses API) with what `reply` says.
import { createServer, type Server } from "node:http";

export interface Reply { say?: string; call?: { name: string; args: object }; usage?: object }

export async function fakeModel(reply: (request: any, n: number) => Reply): Promise<{ url: string; requests: any[]; server: Server }> {
  const requests: any[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      const request = JSON.parse(body), n = requests.push(request), { say, call, usage } = reply(request, n);
      const item = call ? { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: call.name, arguments: JSON.stringify(call.args), status: "completed" }
        : { type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: say ?? "done", annotations: [] }] };
      const started = call ? { ...item, arguments: "", status: "in_progress" } : { ...item, content: [], status: "in_progress" };
      const response = { id: `resp_${n}`, object: "response", model: request.model, status: "completed", output: [item],
        usage: usage ?? { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
      const at = { output_index: 0, item_id: item.id };
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (type: string, o: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
      send("response.created", { response: { ...response, status: "in_progress", output: [] } });
      send("response.output_item.added", { output_index: 0, item: started });
      if (call) {
        send("response.function_call_arguments.delta", { ...at, delta: JSON.stringify(call.args) });
        send("response.function_call_arguments.done", { ...at, arguments: JSON.stringify(call.args) });
      } else {
        send("response.content_part.added", { ...at, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
        send("response.output_text.delta", { ...at, content_index: 0, delta: say ?? "done" });
      }
      send("response.output_item.done", { output_index: 0, item });
      send("response.completed", { response });
      res.end();
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, requests, server };
}
