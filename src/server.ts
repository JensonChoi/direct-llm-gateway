import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { GatewayError, historyBranch, historyComparison, historyExchange, historyId, invalid, parseModel, parseSampling, parseRequest, record } from "./protocol.ts";
import type { ChatRequest } from "./protocol.ts";
import { callProvider, completion, contextWindow, ollamaModels, providerHeaders, streamChoices } from "./providers.ts";
import type { Config } from "./providers.ts";
import type { Generation } from "./history.ts";
import { History } from "./history.ts";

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
  const history = new History(config.historyPath);
  let requests = 0;
  let closed = false;
  const server = createServer(async (req, res) => {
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
    const route = /^\/api\/conversations(?:\/([^/]+)(\/branches|\/exchanges(?:\/([^/]+)\/(context|comparisons))?)?)?$/.exec(req.url ?? "");
    const inventory = req.url === "/api/ollama/models";
    if (!inventory && !route && (req.url !== "/v1/chat/completions" || req.method !== "POST")) {
      json(res, 404, { error: { code: "not_found", message: "Use POST /v1/chat/completions." } });
      return;
    }
    requests++;
    const started = performance.now();
    const upstream = new AbortController();
    let generation: Generation | undefined;
    let timer: NodeJS.Timeout | undefined;
    function startTimeout() {
      timer = setTimeout(() => { timedOut = true; upstream.abort(); }, config.timeoutMs);
    }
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
      let chat: ChatRequest;
      let conversation;
      if (route || inventory) {
        if (req.headers.origin && req.headers.origin !== "http://" + req.headers.host) {
          throw new GatewayError(403, "origin_denied", "Use the gateway origin.");
        }
        res.setHeader("Cache-Control", "no-store");
      }
      if (inventory) {
        if (req.method !== "GET") throw new GatewayError(405, "method_not_allowed", "Use GET to list Ollama models.");
        provider = "ollama";
        startTimeout();
        return json(res, 200, await ollamaModels(config, upstream.signal));
      }
      if (route) {
        const id = route[1] && historyId(route[1]);
        if (id && route[4] === "context") {
          if (req.method !== "GET") throw new GatewayError(405, "method_not_allowed", "Use GET to inspect reply context.");
          return json(res, 200, history.context(id, historyId(route[3])));
        }
        if (req.method === "GET" && !route[2]) {
          return json(res, 200, id ? history.read(id) : history.list());
        }
        if (id && !route[2] && req.method === "DELETE") {
          history.delete(id);
          res.writeHead(204);
          return res.end();
        }
        if (!id || (route[2] ? req.method !== "POST" : req.method !== "PATCH")) {
          throw new GatewayError(405, "method_not_allowed", "Unsupported history operation.");
        }
        if (req.headers["content-type"]?.split(";")[0] !== "application/json") invalid("Expected application/json.");
        const input = await readJson(req);
        if (!route[2]) {
          const { model } = record(input);
          const route = parseModel(model);
          history.configure(id, route.provider + "/" + route.id, parseSampling(input));
          return json(res, 200, { saved: true });
        }
        if (route[2] === "/branches") {
          return json(res, 201, history.branch(id, historyBranch(input)));
        }
        conversation = id;
        if (route[4] === "comparisons") {
          const submission = historyComparison(input);
          chat = history.beginComparison(id, historyId(route[3]), submission);
          generation = { table: "comparisons", id: submission.comparisonId };
        } else {
          const submission = historyExchange(input);
          chat = history.begin(id, submission.exchangeId, submission.chat, submission.retryOf);
          generation = { table: "exchanges", id: submission.exchangeId };
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
          res.write(": saved\n\n");
        }
      } else {
        chat = parseRequest(await readJson(req));
      }
      provider = chat.provider;
      model = chat.id;
      startTimeout();
      let outputLimit;
      if (generation?.table === "comparisons") {
        const window = await contextWindow(chat, config, upstream.signal);
        outputLimit = history.prepareComparison(generation.id, chat.messages, window);
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
        res.write('data: {"status":"dispatching"}\n\n');
      }
      const headers = providerHeaders(chat, config);
      if (conversation && generation?.table === "exchanges") {
        const window = await contextWindow(chat, config, upstream.signal);
        const prepared = await history.prepare(conversation, generation.id, chat.messages[0], window, upstream.signal,
          () => res.write('data: {"status":"summarizing"}\n\n'),
          async (messages, limit) => {
            const request = { ...chat, messages, sampling: { thinking: chat.sampling.thinking }, stream: false };
            const result = await callProvider(request, config, upstream.signal, headers, limit);
            const choice = completion(request, await result.json());
            if (choice.finish_reason !== "stop") throw new GatewayError(502, "invalid_summary", "The model did not finish the summary. Retry or choose a larger model.");
            return choice.message.content;
          });
        chat.messages = prepared.messages;
        outputLimit = prepared.replyAllowance;
        res.write('data: {"status":"dispatching"}\n\n');
      }
      const response = await callProvider(chat, config, upstream.signal, headers, outputLimit);
      if (chat.stream) {
        let hasVisibleReply = false;
        let hitReplyLimit = false;
        for await (const choice of streamChoices(chat, response)) {
          if (!res.headersSent) res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          if (generation && choice.delta.content) {
            hasVisibleReply ||= Boolean(choice.delta.content.trim());
            history.append(generation, choice.delta.content);
          }
          hitReplyLimit ||= choice.finish_reason === "length";
          const event = "data: " + JSON.stringify({ choices: [choice] }) + "\n\n";
          if (!res.write(event)) await once(res, "drain", { signal: upstream.signal });
        }
        if (!res.headersSent) res.writeHead(200, { "Content-Type": "text/event-stream" });
        upstream.signal.throwIfAborted();
        if (generation && chat.provider === "ollama" && hitReplyLimit && !hasVisibleReply) {
          const suggestion = chat.sampling.thinking === false ? ""
            : " Try setting Thinking to Disabled in Model settings.";
          throw new GatewayError(502, "empty_reply_at_limit",
            "The model reached its reply token limit before returning any visible text." + suggestion);
        }
        if (generation) history.finish(generation, "completed");
        res.end("data: [DONE]\n\n");
      } else {
        json(res, 200, { choices: [completion(chat, await response.json())] });
      }
    } catch (cause) {
      let error = timedOut ? new GatewayError(504, "timeout", "Provider request timed out.")
        : cause instanceof GatewayError ? cause
        : new GatewayError(502, "upstream_failure", "Provider request or response failed.");
      if (generation) {
        try { history.finish(generation, disconnected ? "stopped" : "failed", error); }
        catch (storageError) {
          if (storageError instanceof GatewayError) error = storageError;
        }
      }
      outcome = disconnected ? "client_disconnected" : error.code;
      if (!disconnected && !res.destroyed) {
        if (res.headersSent && generation) res.end("data: " + JSON.stringify({ error: { code: error.code, message: error.message } }) + "\n\n");
        else if (res.headersSent) res.end();
        else json(res, error.status, { error: { code: error.code, message: error.message, ...error.budget } });
      }
    } finally {
      if (--requests === 0 && closed) history.close();
      clearTimeout(timer);
      upstream.abort();
      log(JSON.stringify({ provider, model, elapsed_ms: Math.round(performance.now() - started), outcome }));
    }
  });
  server.once("close", () => {
    closed = true;
    if (!requests) history.close();
  });
  return server;
}
