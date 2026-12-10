import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { GatewayError, invalid, parseRequest } from "./protocol.ts";
import { callProvider, completion, streamChoices } from "./providers.ts";
import type { Config } from "./providers.ts";

const assets = new Map([
  ["/", ["index.html", "text/html"]],
  ["/chat.css", ["chat.css", "text/css"]],
  ["/chat.js", ["chat.js", "text/javascript"]],
]);

async function readJson(req: IncomingMessage) {
  const buffers: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new GatewayError(413, "request_too_large", "Request exceeds 1 MiB.");
    buffers.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(buffers).toString("utf8")) as unknown; }
  catch { invalid("Expected a JSON request body."); }
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}

export function createGateway(config: Config, log = console.info) {
  return createServer(async (req, res) => {
    const asset = req.method === "GET" && assets.get(req.url ?? "");
    if (asset) {
      try {
        const body = await readFile(new URL("../public/" + asset[0], import.meta.url));
        res.writeHead(200, { "Content-Type": asset[1] + "; charset=utf-8" });
        res.end(body);
      } catch {
        json(res, 500, { error: { code: "asset_failure", message: "Unable to load the chat interface." } });
      }
      return;
    }
    if (req.url !== "/v1/chat/completions" || req.method !== "POST") {
      json(res, 404, { error: { code: "not_found", message: "Use POST /v1/chat/completions." } });
      return;
    }
    const started = performance.now();
    const upstream = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let disconnected = false;
    let timedOut = false;
    let provider: string | null = null;
    let model: string | null = null;
    let outcome = "success";
    res.once("close", () => {
      if (!res.writableEnded) {
        disconnected = true;
        upstream.abort();
      }
    });
    try {
      const chat = parseRequest(await readJson(req));
      provider = chat.provider;
      model = chat.id;
      timer = setTimeout(() => { timedOut = true; upstream.abort(); }, config.timeoutMs);
      const response = await callProvider(chat, config, upstream.signal);
      if (chat.stream) {
        for await (const choice of streamChoices(chat, response)) {
          if (!res.headersSent) res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          const event = "data: " + JSON.stringify({ choices: [choice] }) + "\n\n";
          if (!res.write(event)) await once(res, "drain", { signal: upstream.signal });
        }
        if (!res.headersSent) res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end("data: [DONE]\n\n");
      } else {
        json(res, 200, { choices: [completion(chat, await response.json())] });
      }
    } catch (cause) {
      const error = timedOut ? new GatewayError(504, "timeout", "Provider request timed out.")
        : cause instanceof GatewayError ? cause
        : new GatewayError(502, "upstream_failure", "Provider request or response failed.");
      outcome = disconnected ? "client_disconnected" : error.code;
      if (!disconnected && !res.destroyed) {
        if (res.headersSent) res.end();
        else json(res, error.status, { error: { code: error.code, message: error.message } });
      }
    } finally {
      clearTimeout(timer);
      upstream.abort();
      log(JSON.stringify({ provider, model, elapsed_ms: Math.round(performance.now() - started), outcome }));
    }
  });
}
