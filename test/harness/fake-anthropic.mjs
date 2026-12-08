// Scripted fake Anthropic Messages endpoint for driving Claude Code offline.
// Usage: node fake-anthropic.mjs SCRIPT.json OUTDIR [PORT]
// SCRIPT: {"steps":[{"tool":"mcp__x__y","input":{...}} | {"text":"..."} , ...]}
// Each main-loop request (one that carries tools) consumes the next step; when steps run out it answers "done".
// Side requests (no tools: titles, summaries) get a short text. Every request body is saved to OUTDIR.
import http from "node:http";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const [scriptPath, outDir, portArg] = process.argv.slice(2);
const script = JSON.parse(readFileSync(scriptPath, "utf8"));
mkdirSync(outDir, { recursive: true });
let step = 0, n = 0;

const sse = (res, events) => {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
};

const message = (model, blocks, stop) => {
  const events = [["message_start", { type: "message_start", message: { id: `msg_${n}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }]];
  blocks.forEach((b, index) => {
    if (b.type === "text") {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }]);
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } }]);
    } else {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } }]);
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } }]);
    }
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
  });
  events.push(["message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }]);
  events.push(["message_stop", { type: "message_stop" }]);
  return events;
};

http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => body += d);
  req.on("end", () => {
    const id = n++;
    writeFileSync(`${outDir}/req-${String(id).padStart(3, "0")}.json`, JSON.stringify({ url: req.url, body }));
    if (!req.url.startsWith("/v1/messages")) { res.writeHead(200, { "content-type": "application/json" }); return res.end("{}"); }
    let parsed = {};
    try { parsed = JSON.parse(body); } catch {}
    if (req.url.includes("count_tokens")) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ input_tokens: 1 })); }
    const model = parsed.model ?? "claude-fake";
    // Compaction requests carry the tools too but must not consume a scripted step.
    const lastText = JSON.stringify(parsed.messages?.at(-1)?.content ?? "");
    const compaction = lastText.includes("Respond with TEXT ONLY");
    const main = Array.isArray(parsed.tools) && parsed.tools.length > 0 && !compaction;
    if (!main) return sse(res, message(model, [{ type: "text", text: compaction ? "<summary>Fake compaction summary.</summary>" : "Fake title" }], "end_turn"));
    const s = script.steps[step++];
    if (!s) return sse(res, message(model, [{ type: "text", text: "done" }], "end_turn"));
    const items = Array.isArray(s) ? s : [s];
    const blocks = items.map((item, i) => item.tool ? { type: "tool_use", id: `toolu_${id}_${i}`, name: item.tool, input: item.input ?? {} } : { type: "text", text: item.text });
    sse(res, message(model, blocks, blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn"));
  });
}).listen(Number(portArg ?? 18999), "127.0.0.1");
