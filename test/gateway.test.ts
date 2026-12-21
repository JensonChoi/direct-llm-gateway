import { chromium } from "playwright";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { createServer } from "node:http";
import type { RequestListener, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { contextConfig } from "../src/protocol.ts";
import type { Message } from "../src/protocol.ts";
import { createGateway } from "../src/server.ts";
import type { Config } from "../src/providers.ts";

async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

const messages = [{ role: "user", content: "private prompt" }];
const answer = { choices: [{ message: { role: "assistant", content: "private answer" }, finish_reason: "stop" }] };
const candidate = (text: string, finishReason?: string) => ({
  candidates: [{ content: { parts: [{ thought: true, text: "internal" }, { text }] }, finishReason }],
});
const event = (body: unknown) => "data: " + JSON.stringify(body) + "\n\n";

async function historyFile(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "gateway-history-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "history.sqlite");
}

async function fixture(t: TestContext, handler: RequestListener, overrides: Partial<Config> = {}, loaded: unknown[] = []) {
  const historyPath = overrides.historyPath ?? await historyFile(t);
  const base = await listen(t, createServer((req, res) => {
    if (req.url === "/ollama/api/tags") return res.end(JSON.stringify({ models: [] }));
    if (req.url === "/ollama/api/ps") return res.end(JSON.stringify({ models: loaded }));
    handler(req, res);
  }));
  const logs: string[] = [];
  const gateway = createGateway({
    historyPath, openaiUrl: base + "/openai", geminiUrl: base + "/gemini", ollamaUrl: base + "/ollama",
    openaiKey: "openai-secret", geminiKey: "gemini-secret", timeoutMs: 3000, ...overrides,
  }, (line: string) => logs.push(line));
  const url = await listen(t, gateway) + "/v1/chat/completions";
  function post(body: unknown, signal?: AbortSignal) {
    return fetch(url, { method: "POST", body: JSON.stringify(body), signal, headers: { "Content-Type": "application/json" } });
  }
  return { url, gateway, historyPath, logs, post, chat: (model: string, stream = false, signal?: AbortSignal) => post({ model, messages, stream }, signal) };
}

for (const provider of ["openai", "ollama"]) {
  test(provider + " routes the exact model and scopes credentials", async t => {
    const { chat, logs } = await fixture(t, async (req, res) => {
      assert.equal(req.url, "/" + provider + "/chat/completions");
      assert.equal(req.headers.authorization, provider === "openai" ? "Bearer openai-secret" : undefined);
      assert.equal(req.headers["x-goog-api-key"], undefined);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { model: "org/my-model", messages, stream: false });
      res.end(JSON.stringify(answer));
    });
    assert.deepEqual(await (await chat(provider + "/org/my-model")).json(), answer);
    const log = JSON.parse(logs[0]);
    assert.deepEqual(Object.keys(log).sort(), ["elapsed_ms", "model", "outcome", "provider"]);
    assert.equal(log.outcome, "success");
  });
}

test("missing keys affect only their routes", async t => {
  let calls = 0;
  const { chat } = await fixture(t, (req, res) => {
    calls++;
    assert.equal(req.url, "/ollama/chat/completions");
    res.end(JSON.stringify(answer));
  }, { openaiKey: undefined, geminiKey: undefined });
  for (const name of ["openai", "gemini"]) assert.equal((await chat(name + "/m")).status, 503);
  assert.deepEqual(await (await chat("ollama/m")).json(), answer);
  assert.equal(calls, 1);
});

test("Gemini translates system instructions, turns, visible parts and finish reason", async t => {
  const { post } = await fixture(t, async (req, res) => {
    assert.equal(req.url, "/gemini/models/text:generateContent");
    assert.equal(req.headers["x-goog-api-key"], "gemini-secret");
    assert.equal(req.headers.authorization, undefined);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), {
      systemInstruction: { parts: [{ text: "one" }, { text: "two" }] },
      contents: [{ role: "user", parts: [{ text: "hi" }] }, { role: "model", parts: [{ text: "hello" }] }],
    });
    const payload = candidate("first", "MAX_TOKENS");
    payload.candidates[0].content.parts.push({ text: " second" });
    res.end(JSON.stringify(payload));
  });
  const response = await post({ model: "gemini/text", messages: [
    { role: "system", content: "one" }, { role: "system", content: "two" },
    { role: "user", content: "hi" }, { role: "assistant", content: "hello" },
  ] });
  assert.deepEqual(((await response.json()) as typeof answer).choices[0], { message: { role: "assistant", content: "first second" }, finish_reason: "length" });
});

test("Gemini errors stay on the selected route, including before the first streamed delta", async t => {
  let calls = 0;
  const { chat } = await fixture(t, (req, res) => {
    calls++;
    assert.match(req.url!, /^\/gemini\//);
    if (req.url!.includes("quota")) { res.writeHead(429); res.end(); }
    else if (req.url!.includes("streamGenerateContent")) res.end(event(candidate("", "SAFETY")));
    else res.end(JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } }));
  });
  for (const stream of [true, false]) {
    for (const [id, status, code] of [["quota", 429, "rate_limited"], ["block", 422, "blocked_response"]] as const) {
      const res = await chat("gemini/" + id, stream);
      assert.equal(res.status, status);
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, code);
    }
  }
  assert.equal(calls, 4);
});

test("Gemini delivers a split UTF-8 event before the upstream can finish", async t => {
  const gate = Promise.withResolvers<void>();
  const { chat } = await fixture(t, async (req, res) => {
    assert.equal(req.url, "/gemini/models/m:streamGenerateContent?alt=sse");
    const first = Buffer.from(event(candidate("hé")).replaceAll("\n", "\r\n"));
    const split = first.indexOf(Buffer.from("é")) + 1;
    res.write(first.subarray(0, split));
    await new Promise(resolve => setImmediate(resolve));
    res.write(first.subarray(split));
    await gate.promise;
    res.end(event(candidate("llo", "STOP")));
  });
  try {
    const response = await chat("gemini/m", true);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let first = "";
    while (!first.includes("\n\n")) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      first += chunk.value;
    }
    assert.equal(JSON.parse(first.slice(6)).choices[0].delta.content, "hé");
    gate.resolve();
    let rest = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      rest += chunk.value;
    }
    assert.deepEqual(JSON.parse(rest.split("\n\n")[0].slice(6)).choices[0], { delta: { content: "llo" }, finish_reason: "stop" });
    assert.ok(rest.endsWith("data: [DONE]\n\n"));
  } finally { gate.resolve(); }
});

test("compatible streams require a success marker and Gemini requires a finish reason", async t => {
  const delta = event({ choices: [{ delta: { content: "hello", reasoning: "internal" } }] });
  const { chat } = await fixture(t, (req, res) => {
    if (req.url!.startsWith("/ollama/")) res.end(delta + "data: [DONE]\n\n");
    else if (req.url!.startsWith("/gemini/")) res.end(event(candidate("hello")));
    else res.end(delta + event({ error: { message: "private failure" } }));
  });
  for (const route of ["ollama", "gemini", "openai"]) {
    const body = await (await chat(route + "/m", true)).text();
    assert.match(body, /"content":"hello"/);
    assert.equal(body.includes("[DONE]"), route === "ollama");
    assert.ok(!body.includes("private failure"));
    assert.ok(!body.includes("internal"));
  }
});

test("client cancellation closes the upstream socket", { timeout: 2000 }, async t => {
  const closed = Promise.withResolvers<void>();
  const { chat } = await fixture(t, (_req, res) => {
    res.once("close", closed.resolve);
    res.write(event(candidate("hello")));
  });
  const controller = new AbortController();
  const response = await chat("gemini/m", true, controller.signal);
  assert.equal((await response.body!.getReader().read()).done, false);
  controller.abort();
  await closed.promise;
});

test("invalid requests stop before dispatch and stalled providers time out", async t => {
  let calls = 0;
  const { post, chat } = await fixture(t, () => { calls++; }, { timeoutMs: 100 });
  for (const body of [
    { model: "other/m", messages }, { model: "ollama/", messages }, { model: "ollama/m", messages, stream: 1 },
    { model: "ollama/m", messages: [{ role: "tool", content: "x" }] },
    { model: "gemini/m", messages: [...messages, { role: "system", content: "late" }] },
  ]) assert.equal((await post(body)).status, 400);
  assert.equal(calls, 0);
  assert.equal((await chat("openai/m")).status, 504);
  assert.equal(calls, 1);
});

test("a broken upstream socket leaves the client with a partial stream", async t => {
  const readFirst = Promise.withResolvers<void>();
  const { chat, logs } = await fixture(t, async (_req, res) => {
    res.write(event(candidate("partial")));
    await readFirst.promise;
    res.destroy();
  });
  try {
    const response = await chat("gemini/m", true);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    const first = await reader.read();
    assert.match(first.value!, /"content":"partial"/);
    readFirst.resolve();
    assert.equal((await reader.read()).done, true);
    assert.equal(JSON.parse(logs[0]).outcome, "upstream_failure");
  } finally { readFirst.resolve(); }
});

test("browser streams incrementally, recovers from failures and sends only completed history", { timeout: 30000 }, async t => {
  const release = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const requests: { model: string; messages: { role: string; content: string }[]; stream: boolean }[] = [];
  const delta = (content: string) => event({ choices: [{ delta: { content } }] });
  const { url } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(delta("First"));
    switch (body.messages.at(-1).content) {
      case "Start":
        await release.promise;
        break;
      case "Break":
        res.end();
        return;
      case "Stop":
        res.once("close", () => cancelled.resolve());
        return;
      case "Reset":
        return;
    }
    res.end(delta(" fragment") + "data: [DONE]\n\n");
  }, { openaiKey: undefined, geminiKey: undefined, timeoutMs: 12000 });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(new URL("/", url).href);
  const send = async (content: string) => {
    await page.getByLabel("Message", { exact: true }).fill(content);
    await page.getByRole("button", { name: "Send" }).click();
  };
  const done = () => page.getByText("Reply complete", { exact: true }).waitFor();
  await page.click("#connection-tab");
  await page.selectOption("#provider", "OpenAI");
  await page.click("#chat-tab");
  await send("Start");
  await page.locator("article").getByText(/OPENAI_API_KEY is unset/).waitFor();
  await page.click("#connection-tab");
  await page.selectOption("#provider", "Ollama");
  await page.fill("#model", "example:4b");
  await page.click("#chat-tab");
  await send("Start");
  await page.getByText("First", { exact: true }).waitFor();
  release.resolve();
  await done();
  for (const prompt of ["Break", "Stop"]) {
    await send(prompt);
    await page.getByText("First", { exact: true }).last().waitFor();
    if (prompt === "Stop") {
      await page.getByRole("button", { name: "Stop" }).click();
      await cancelled.promise;
      await page.getByText("Stopped", { exact: true }).first().waitFor();
    } else {
      await page.getByText(/Incomplete reply/).first().waitFor();
    }
  }
  await send("Follow up");
  await done();
  assert.deepEqual(requests.at(-1), { model: "example:4b", max_tokens: 2048, stream: true, messages: [
    { role: "user", content: "Start" }, { role: "assistant", content: "First fragment" },
    { role: "user", content: "Follow up" },
  ] });
  await send("Reset");
  await page.locator("article.assistant").last().getByText("First", { exact: true }).waitFor();
  await page.click("#toggle");
  await page.getByRole("button", { name: "New chat" }).click();
  await send("Fresh");
  await done();
  assert.equal(await page.locator("article").count(), 2);
  assert.deepEqual(requests.at(-1)?.messages, [{ role: "user", content: "Fresh" }]);
});

function submit(url: string, id: string, exchangeId: string, message: string, signal?: AbortSignal, model = "ollama/m") {
  return fetch(new URL("/api/conversations/" + id + "/exchanges", url), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, exchangeId, message }), signal,
  });
}

test("Ollama inventory joins exact tags concurrently without credentials or generation", { timeout: 5000 }, async t => {
  const calls: string[] = [];
  const both = Promise.withResolvers<void>();
  const base = await listen(t, createServer(async (req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers["x-goog-api-key"], undefined);
    calls.push(req.url!);
    if (calls.length === 2) both.resolve();
    await both.promise;
    const models = req.url === "/local/api/tags"
      ? [{ name: "qwen3.5:9b" }, { name: "qwen3.5:4b" }, { name: "other:latest" }]
      : [{ model: "qwen3.5:4b", context_length: 4096 }, { name: "other:latest", context_length: 0 }];
    res.end(JSON.stringify({ models }));
  }));
  const { url, historyPath } = await fixture(t, () => assert.fail(), { ollamaUrl: base + "/local/v1" });
  const inventory = new URL("/api/ollama/models", url);
  assert.equal((await fetch(inventory, { headers: { Origin: "http://other.test" } })).status, 403);
  assert.equal((await fetch(inventory, { method: "POST" })).status, 405);
  assert.deepEqual(calls, []);
  const response = await fetch(inventory);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { models: [
    { name: "qwen3.5:9b", loaded: false, contextLength: null },
    { name: "qwen3.5:4b", loaded: true, contextLength: 4096 },
    { name: "other:latest", loaded: true, contextLength: null },
  ] });
  assert.deepEqual(calls.sort(), ["/local/api/ps", "/local/api/tags"]);
  await assert.rejects(stat(historyPath), { code: "ENOENT" });
});

test("Ollama matches omitted and latest tags both ways while preserving exact selections", async t => {
  const names = ["gemma4:latest", "gemma4:12b", "localhost:5000/team/qwen", "both", "both:latest"];
  const base = await listen(t, createServer(async (req, res) => {
    if (req.url === "/api/tags") return res.end(JSON.stringify({ models: names.map(name => ({ name })) }));
    if (req.url === "/api/ps") return res.end(JSON.stringify({ models: [
      { name: "gemma4", context_length: 8192 },
      { name: "localhost:5000/team/qwen:latest", context_length: 4096 },
      { name: "both:latest", context_length: 2048 },
      { name: "both" },
    ] }));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(body.model, "gemma4:latest");
    assert.equal(body.max_tokens, 4096);
    res.end(event({ choices: [{ delta: { content: "reply" } }] }) + "data: [DONE]\n\n");
  }));
  const { url } = await fixture(t, () => assert.fail(), { ollamaUrl: base + "/v1" });
  const inventory = await fetch(new URL("/api/ollama/models", url));
  assert.deepEqual(await inventory.json(), { models: [
    { name: "gemma4:latest", loaded: true, contextLength: 8192 },
    { name: "gemma4:12b", loaded: false, contextLength: null },
    { name: "localhost:5000/team/qwen", loaded: true, contextLength: 4096 },
    { name: "both", loaded: true, contextLength: null },
    { name: "both:latest", loaded: true, contextLength: 2048 },
  ] });
  const reply = await submit(url, "alias", "alias-first", "hello", undefined, "ollama/gemma4:latest");
  assert.match(await reply.text(), /\[DONE\]/);
});

test("Ollama inventory times out and cancels both stalled lookups", { timeout: 3000 }, async t => {
  const closed = Promise.withResolvers<void>();
  let count = 0;
  const base = await listen(t, createServer((req, res) => {
    res.once("close", () => {
      if (++count === 2) closed.resolve();
    });
  }));
  const { url } = await fixture(t, () => assert.fail(), { ollamaUrl: base, timeoutMs: 200 });
  assert.equal((await fetch(new URL("/api/ollama/models", url))).status, 504);
  await closed.promise;
});

test("Chromium cancels pending inventory when switching providers or chats", { timeout: 10000 }, async t => {
  let started = Promise.withResolvers<void>();
  let cancelled = Promise.withResolvers<void>();
  const base = await listen(t, createServer((req, res) => {
    if (req.url === "/api/ps") return res.end(JSON.stringify({ models: [] }));
    res.once("close", cancelled.resolve);
    started.resolve();
  }));
  const { url } = await fixture(t, () => assert.fail(), { ollamaUrl: base, openaiKey: undefined, timeoutMs: 15000 });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("/", url).href);
  await page.click("#connection-tab");
  await started.promise;
  await page.selectOption("#provider", "OpenAI");
  await cancelled.promise;
  await page.getByText("OPENAI_API_KEY is unset.").waitFor();

  started = Promise.withResolvers<void>();
  cancelled = Promise.withResolvers<void>();
  await page.selectOption("#provider", "Ollama");
  await started.promise;
  await page.click("#reset");
  await cancelled.promise;
  assert.equal(await page.isVisible("#inventory"), false);
});

test("Chromium refreshes Ollama status and saves keyboard and manual choices with sampling intact", { timeout: 20000 }, async t => {
  const generated: string[] = [];
  let state = "loaded";
  const base = await listen(t, createServer(async (req, res) => {
    if (req.url === "/api/tags") {
      if (state === "offline") return res.destroy();
      const models = state === "empty" ? [] : [
        { name: "qwen3.5:9b" }, { name: "Qwen3.5:12b" }, { name: "qwen3.5:4b" }, { name: "small:latest" },
      ];
      return res.end(JSON.stringify({ models }));
    }
    if (req.url === "/api/ps") {
      if (state === "unknown") return res.writeHead(503).end();
      const models = state === "loaded" ? [{ name: "qwen3.5:4b", context_length: 4096 }] : [];
      return res.end(JSON.stringify({ models }));
    }
    assert.equal(req.url, "/v1/chat/completions");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    generated.push(JSON.parse(Buffer.concat(chunks).toString()).model);
    res.end(event({ choices: [{ delta: { content: "Hello" } }] }) + "data: [DONE]\n\n");
  }));
  const { url } = await fixture(t, () => assert.fail(), { ollamaUrl: base + "/v1" });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("/", url).href);
  const settings = page.getByRole("tab", { name: "Model settings" });
  const picker = page.getByRole("listbox", { name: "Installed models" });
  const refresh = page.getByRole("button", { name: "Refresh" });
  const saved = (tag: string) => page.waitForResponse(response => response.request().method() === "PATCH"
    && response.request().postDataJSON().model === "ollama/" + tag && response.ok());
  async function send() {
    await page.click("#chat-tab");
    await page.click("#send");
    await page.getByText("Reply complete", { exact: true }).waitFor();
  }
  await page.fill("#message", "Start");
  await settings.click();
  await page.getByRole("option", { name: "qwen3.5:4b · Loaded · 4,096 tokens" }).waitFor();
  assert.deepEqual(await picker.getByRole("option").allTextContents(), [
    "qwen3.5:4b · Loaded · 4,096 tokens", "qwen3.5:9b · Not loaded",
    "Qwen3.5:12b · Not loaded", "small:latest · Not loaded",
  ]);
  assert.deepEqual(generated, []);
  await picker.press("Home");
  await picker.press("ArrowDown");
  await send();
  assert.deepEqual(generated, ["qwen3.5:9b"]);
  await page.fill("#message", "Keep my draft");
  await settings.click();
  await page.fill("#temperature", "0.3");
  await page.selectOption("#thinking", "disabled");
  const selected = saved("qwen3.5:4b");
  await picker.press("Home");
  await selected;
  for (const [next, label] of [["unloaded", "Not loaded"], ["unknown", "Status unknown"], ["loaded", "Loaded · 4,096 tokens"]]) {
    state = next;
    await refresh.click();
    await page.getByRole("option", { name: "qwen3.5:4b · " + label }).waitFor();
    assert.equal(await picker.inputValue(), "qwen3.5:4b");
  }
  await page.click("#chat-tab");
  assert.equal(await page.inputValue("#message"), "Keep my draft");
  await page.reload();
  await settings.click();
  await picker.waitFor();
  assert.equal(await picker.inputValue(), "qwen3.5:4b");
  assert.equal(await page.inputValue("#temperature"), "0.3");
  assert.equal(await page.inputValue("#thinking"), "disabled");
  await page.click("#chat-tab");
  await page.fill("#message", "Next");
  await send();
  state = "empty";
  await settings.click();
  await page.getByText("No models installed in Ollama.").waitFor();
  state = "offline";
  await refresh.click();
  await page.getByText(/Couldn’t list models/).waitFor();
  await page.fill("#model", "custom/model:tag");
  const manual = saved("custom/model:tag");
  await page.press("#model", "Tab");
  await manual;
  state = "loaded";
  await refresh.click();
  await picker.waitFor();
  assert.equal(await picker.inputValue(), "");
  assert.equal(await page.inputValue("#model"), "custom/model:tag");
  await page.click("#chat-tab");
  await page.fill("#message", "Custom");
  await send();
  assert.deepEqual(generated, ["qwen3.5:9b", "qwen3.5:4b", "custom/model:tag"]);
});

test("Chromium saves Ollama thinking choices and sends them with later replies", async t => {
  const efforts: (string | undefined)[] = [];
  const { url, chat } = await fixture(t, async (req, res) => {
    if (req.url === "/openai/models") return res.end(JSON.stringify({ data: [] }));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body.stream) {
      assert.equal(body.reasoning_effort, undefined);
      return res.end(JSON.stringify(answer));
    }
    efforts.push(body.reasoning_effort);
    res.end(event({ choices: [{ delta: { content: "A haiku" } }] }) + "data: [DONE]\n\n");
  });
  const model = "ollama/qwen3.5:4b";
  assert.deepEqual(await (await chat(model)).json(), answer);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("/", url).href);
  const setting = page.getByLabel("Thinking", { exact: true });
  async function send(prompt: string) {
    await page.getByRole("tab", { name: "Chat", exact: true }).click();
    await page.fill("#message", prompt);
    await page.click("#send");
    await page.getByText("Reply complete", { exact: true }).waitFor();
  }
  await page.getByRole("tab", { name: "Model settings" }).click();
  await page.fill("#model", "qwen3.5:4b");
  assert.equal(await setting.inputValue(), "");
  await send("Write me a haiku");
  await page.getByRole("tab", { name: "Model settings" }).click();
  const saved = page.waitForResponse(response => response.request().method() === "PATCH" && response.ok());
  await setting.selectOption("disabled");
  await saved;
  await page.reload();
  await page.getByRole("tab", { name: "Model settings" }).click();
  assert.equal(await setting.inputValue(), "disabled");
  await send("Try another haiku");
  await page.getByRole("tab", { name: "Model settings" }).click();
  await setting.selectOption("enabled");
  await send("Try a third haiku");
  await page.getByRole("tab", { name: "Model settings" }).click();
  await setting.selectOption("");
  await send("Try a final haiku");
  await page.getByRole("tab", { name: "Model settings" }).click();
  await page.selectOption("#provider", "OpenAI");
  assert.equal(await setting.isVisible(), false);
  assert.deepEqual(efforts, [undefined, "none", "medium", undefined]);
});

test("Chromium explains when an Ollama reply reaches its token limit before showing text", async t => {
  const { url } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const delta = body.reasoning_effort === "none" ? { content: "A visible reply" } : { reasoning: "internal" };
    res.end(event({ choices: [{ delta, finish_reason: null }] })
      + event({ choices: [{ delta: {}, finish_reason: "length" }] }) + "data: [DONE]\n\n");
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("/", url).href);
  await page.getByRole("tab", { name: "Model settings" }).click();
  await page.fill("#model", "qwen3.5:4b");
  await page.selectOption("#thinking", "enabled");
  await page.getByRole("tab", { name: "Chat", exact: true }).click();
  await page.fill("#message", "Write me a haiku");
  await page.click("#send");
  await page.getByRole("alert").getByText(
    "The model reached its reply token limit before returning any visible text. Try setting Thinking to Disabled in Model settings.",
    { exact: true },
  ).waitFor();
  const id = await page.evaluate(() => localStorage.getItem("direct.selectedChat"));
  const saved = await (await fetch(new URL("/api/conversations/" + id, url))).json();
  assert.equal(saved.exchanges[0].status, "failed");
  assert.equal(saved.exchanges[0].hasContext, true);
  await page.getByRole("tab", { name: "Model settings" }).click();
  await page.selectOption("#thinking", "disabled");
  await page.getByRole("tab", { name: "Chat", exact: true }).click();
  await page.click("#send");
  await page.getByText("A visible reply", { exact: true }).waitFor();
  await page.getByText("Reply complete", { exact: true }).waitFor();
});

test("CLI leaves storage unopened, and competing or repeated exchange IDs never dispatch twice", async t => {
  const gate = Promise.withResolvers<void>();
  const seen: string[] = [];
  const { url, chat, historyPath } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(body.messages.at(-1).content);
    if (!body.stream) return res.end(JSON.stringify(answer));
    res.write(event({ choices: [{ delta: { content: "partial" } }] }));
    await gate.promise;
    res.end("data: [DONE]\n\n");
  });
  assert.equal((await chat("ollama/m")).status, 200);
  await assert.rejects(stat(historyPath), { code: "ENOENT" });
  try {
    const first = await submit(url, "one", "exchange", "first");
    const reader = first.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    while (!text.includes("partial")) text += (await reader.read()).value;
    assert.equal((await submit(url, "one", "another", "second")).status, 409);
    assert.equal((await submit(url, "one", "exchange", "first")).status, 409);
    gate.resolve();
    while (!text.includes("[DONE]")) text += (await reader.read()).value;
    assert.equal((await submit(url, "one", "exchange", "first")).status, 409);
    const transcript = await (await fetch(new URL("/api/conversations/one", url))).json();
    assert.deepEqual(transcript.exchanges, [
      { id: "exchange", comparisons: [], hasContext: true, model: "ollama/m", user: "first", assistant: "partial", status: "completed" },
    ]);
    assert.deepEqual(seen, ["private prompt", "first"]);
  } finally { gate.resolve(); }
});

test("an unfinished exchange is recovered with its partial reply and excluded from provider context", async t => {
  const historyPath = await historyFile(t);
  const first = await fixture(t, (_req, res) => res.end("data: [DONE]\n\n"), { historyPath });
  await (await submit(first.url, "chat", "first", "unfinished")).text();
  await new Promise<void>(resolve => first.gateway.close(() => resolve()));
  // Seed the durable state a process leaves when it exits between two deltas.
  const db = new DatabaseSync(historyPath);
  db.exec("UPDATE exchanges SET status = 'active', assistant = 'saved fragment'");
  db.close();
  let context;
  const next = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    context = JSON.parse(Buffer.concat(chunks).toString()).messages;
    res.end("data: [DONE]\n\n");
  }, { historyPath });
  const chat = await (await fetch(new URL("/api/conversations/chat", next.url))).json();
  assert.equal(chat.exchanges[0].status, "interrupted");
  assert.equal(chat.exchanges[0].assistant, "saved fragment");
  await (await submit(next.url, "chat", "second", "continue")).text();
  assert.deepEqual(context, [{ role: "user", content: "continue" }]);
});

test("the browser reports a storage failure and leaves CLI completions available", async t => {
  const { url, chat } = await fixture(t, (_req, res) => res.end(JSON.stringify(answer)), { historyPath: tmpdir() });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("/", url).href);
  await page.getByRole("alert").getByText(/Unable to read or save chat history/).waitFor();
  assert.equal((await chat("ollama/m")).status, 200);
});

test("fresh Chromium profiles resume isolated chats after the gateway changes port", { timeout: 30000 }, async t => {
  const historyPath = await historyFile(t);
  const cancelled = Promise.withResolvers<void>();
  const requests: { model: string; messages: { role: string; content: string }[] }[] = [];
  const handler: RequestListener = async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    const prompt = body.messages.at(-1).content;
    res.write(event({ choices: [{ delta: { content: "Answer to " + prompt } }] }));
    if (prompt === "Slow") res.once("close", cancelled.resolve);
    else res.end("data: [DONE]\n\n");
  };
  const first = await fixture(t, handler, { historyPath });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("/", first.url).href);
  async function send(tab: typeof page, prompt: string) {
    await tab.fill("#message", prompt);
    await tab.click("#send");
  }
  const done = (tab: typeof page) => tab.getByText("Reply complete", { exact: true }).waitFor();
  await page.fill("#message", "Older");
  await page.click("#connection-tab");
  await page.fill("#model", "local/first");
  await page.keyboard.press("Tab");
  await page.click("#chat-tab");
  assert.equal(await page.inputValue("#message"), "Older");
  await page.click("#send");
  await done(page);
  await page.click("#reset");
  assert.equal(await page.locator("#chats button").count(), 1);
  await send(page, "Newer");
  await done(page);
  await page.reload();
  await page.getByText("Answer to Newer").waitFor();
  assert.deepEqual(await page.locator("#chats button").allTextContents(), ["Newer", "Older"]);
  assert.equal(await page.locator("#chats [aria-current]").textContent(), "Newer");
  const independent = await browser.newPage();
  await independent.goto(new URL("/", first.url).href);
  await independent.locator("#chats").getByRole("button", { name: "Older" }).click();
  await independent.getByText("Answer to Older").waitFor();
  await page.reload();
  await page.getByText("Answer to Newer").waitFor();
  assert.equal(await page.locator("#chats [aria-current]").textContent(), "Newer");
  await independent.close();
  await send(page, "Slow");
  await page.getByText("Answer to Slow").waitFor();
  await page.locator("#chats").getByRole("button", { name: "Older" }).click();
  await cancelled.promise;
  await page.getByText("Answer to Older").waitFor();
  assert.equal(await page.locator("#transcript").getByText("Answer to Slow").count(), 0);
  await page.close();
  await new Promise<void>(resolve => first.gateway.close(() => resolve()));

  const next = await fixture(t, handler, { historyPath });
  assert.notEqual(new URL(next.url).port, new URL(first.url).port);
  const fresh = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await fresh.goto(new URL("/", next.url).href);
  await fresh.getByText("Start a conversation").waitFor();
  await fresh.focus("#toggle");
  await fresh.keyboard.press("Enter");
  await fresh.locator("#chats").getByRole("button", { name: "Newer" }).click();
  await fresh.getByText("Stopped", { exact: true }).waitFor();
  await fresh.getByText("Answer to Slow").waitFor();
  await fresh.click("#toggle");
  await fresh.locator("#chats").getByRole("button", { name: "Older" }).click();
  await fresh.getByText("Answer to Older").waitFor();
  await fresh.fill("#message", "Continue");
  await fresh.click("#connection-tab");
  assert.equal(await fresh.inputValue("#model"), "local/first");
  await fresh.fill("#model", "local/second");
  await fresh.getByLabel("Temperature", { exact: true }).fill("0.2");
  await fresh.click("#chat-tab");
  assert.equal(await fresh.inputValue("#message"), "Continue");
  await fresh.reload();
  await fresh.getByText("Answer to Older").waitFor();
  assert.equal(await fresh.locator("#selection").textContent(), "Ollama · local/second");
  await fresh.getByRole("tab", { name: "Model settings" }).click();
  assert.equal(await fresh.inputValue("#temperature"), "0.2");
  await fresh.click("#chat-tab");
  await fresh.fill("#message", "Continue");
  await fresh.click("#send");
  await done(fresh);
  assert.deepEqual(requests.at(-1), { model: "local/second", max_tokens: 2048, temperature: 0.2, stream: true, messages: [
    { role: "user", content: "Older" }, { role: "assistant", content: "Answer to Older" },
    { role: "user", content: "Continue" },
  ] });
  await fresh.reload();
  await fresh.getByText("Answer to Continue").waitFor();
  assert.deepEqual(await fresh.locator("article.assistant h2").allTextContents(), ["Ollama · local/first", "Ollama · local/second"]);
  assert.deepEqual(await fresh.locator("#chats button").allTextContents(), ["Older", "Newer"]);
});

test("a failed completion write keeps the partial transcript and emits a storage error before closing", async t => {
  const historyPath = await historyFile(t);
  const first = await fixture(t, () => {}, { historyPath });
  await fetch(new URL("/api/conversations", first.url));
  await new Promise<void>(resolve => first.gateway.close(() => resolve()));
  const db = new DatabaseSync(historyPath);
  db.exec(`CREATE TRIGGER reject_completion BEFORE UPDATE OF status ON exchanges
    WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'test write failure'); END`);
  db.close();
  const next = await fixture(t, (_req, res) => {
    res.end(event({ choices: [{ delta: { content: "saved" } }] }) + "data: [DONE]\n\n");
  }, { historyPath });
  const body = await (await submit(next.url, "one", "exchange", "hello")).text();
  assert.match(body, /"content":"saved"/);
  assert.match(body, /"code":"storage_failure"/);
  assert.doesNotMatch(body, /\[DONE\]/);
  const chat = await (await fetch(new URL("/api/conversations/one", next.url))).json();
  assert.equal(chat.exchanges[0].assistant, "saved");
  assert.equal(chat.exchanges[0].status, "interrupted");
});

test("resubmitting after a lost acknowledgement reopens the saved exchange", async t => {
  let calls = 0;
  const { url } = await fixture(t, (_req, res) => {
    calls++;
    res.end(event({ choices: [{ delta: { content: "received" } }] }) + "data: [DONE]\n\n");
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/exchanges", async route => {
    await route.fetch();
    await route.abort();
  }, { times: 1 });
  await page.goto(new URL("/", url).href);
  await page.fill("#message", "Once");
  await page.click("#send");
  await page.getByRole("alert").waitFor();
  assert.equal(await page.inputValue("#message"), "Once");
  await page.click("#send");
  await page.getByText("received", { exact: true }).waitFor();
  assert.equal(await page.locator("article").count(), 2);
  assert.equal(calls, 1);
});

test("deleting a saved chat requires confirmation and preserves other chats", async t => {
  const { url } = await fixture(t, (_req, res) => res.end("data: [DONE]\n\n"));
  for (const id of ["keep", "remove"]) await (await submit(url, id, id, id)).text();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("/", url).href);
  await page.locator("#chats").getByRole("button", { name: "remove" }).click();
  const button = page.getByRole("button", { name: "Delete chat" });
  page.once("dialog", dialog => dialog.dismiss());
  await button.click();
  await page.locator("article.user").getByText("remove").waitFor();
  page.once("dialog", dialog => dialog.accept());
  await button.click();
  await page.locator("#chats button", { hasText: "remove" }).waitFor({ state: "detached" });
  await page.reload();
  await page.locator("#chats button", { hasText: "keep" }).waitFor();
  assert.deepEqual(await page.locator("#chats button").allTextContents(), ["keep"]);
  assert.equal(await page.locator("#empty").isVisible(), true);
  assert.equal((await fetch(new URL("/api/conversations/remove", url))).status, 404);
  assert.equal((await submit(url, "remove", "late", "late send")).status, 404);
});

test("the sandbox maps temperature to each provider and rejects invalid values", async t => {
  const bodies: unknown[] = [];
  const { post } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.end(JSON.stringify(req.url?.includes("/gemini") ? candidate("ok", "STOP") : answer));
  });
  for (const provider of ["ollama", "openai", "gemini"]) {
    const result = await post({ model: provider + "/m", messages, temperature: 0 });
    assert.equal(result.status, 200);
  }
  assert.deepEqual(bodies, [
    { model: "m", messages, stream: false, temperature: 0 },
    { model: "m", messages, stream: false, temperature: 0 },
    { contents: [{ role: "user", parts: [{ text: messages[0].content }] }], generationConfig: { temperature: 0 } },
  ]);
  for (const invalid of [{ temperature: 2.1 }, { temperature: -1 }, { temperature: "1" }]) {
    assert.equal((await post({ model: "ollama/m", messages, ...invalid })).status, 400);
  }
});

test("context configuration requires positive integer limits keyed by a model", () => {
  assert.deepEqual(contextConfig({}), { contextLimits: {} });
  assert.deepEqual(contextConfig({ CHAT_CONTEXT_LIMITS: '{"openai/m":1024}' }),
    { contextLimits: { "openai/m": 1024 } });
  assert.deepEqual(contextConfig({ CHAT_CONTEXT_DEFAULT: "4096" }), { contextLimits: {} });
  for (const value of ["{", "null", "[]", '{"m":1}', '{"openai/m":"512"}']) {
    assert.throws(() => contextConfig({ CHAT_CONTEXT_LIMITS: value }));
  }
});

test("saved OpenAI and Gemini replies use the 16,384-token fallback", async t => {
  const { url } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url!.startsWith("/gemini/")) {
      assert.equal(body.generationConfig.maxOutputTokens, 8192);
      res.end(event(candidate("reply", "STOP")));
    } else {
      assert.equal(body.max_completion_tokens, 8192);
      res.end(event({ choices: [{ delta: { content: "reply" } }] }) + "data: [DONE]\n\n");
    }
  }, contextConfig({}));
  for (const provider of ["openai", "gemini"]) {
    const response = await submit(url, provider, provider + "-first", "hello", undefined, provider + "/m");
    assert.match(await response.text(), /\[DONE\]/);
    const context = await fetch(new URL("/api/conversations/" + provider + "/exchanges/" + provider + "-first/context", url));
    assert.deepEqual((await context.json()).budget, {
      effectiveWindow: 16384, source: "default", inputBudget: 8192, replyAllowance: 8192,
      estimatedBefore: 13, estimatedAfter: 13, summary: "none",
    });
  }
});

const estimate = (messages: readonly Message[]) => messages.reduce((sum, message) => sum + Buffer.byteLength(message.content) + 8, 0);
const historyLabel = "Historical conversation summary:\n";
for (const provider of ["ollama", "gemini", "openai"]) {
  test(provider + " keeps recent pairs, reuses its summary after restart and preserves older dispatches", async t => {
    const historyPath = await historyFile(t);
    const target = provider === "ollama" ? "gemini" : provider === "gemini" ? "openai" : "ollama";
    const prompt = (n: number) => String(n).repeat(115);
    const reply = "r".repeat(87);
    const pair = (n: number): Message[] => [{ role: "user", content: prompt(n) }, { role: "assistant", content: reply }];
    const generations: Message[][] = [];
    const summaries: Message[][] = [];
    const handler: RequestListener = async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const destination = generations.length === 6 ? target : provider;
      assert.ok(req.url!.startsWith("/" + destination + "/"));
      const gemini = destination === "gemini";
      const stream = gemini ? req.url!.includes("streamGenerateContent") : body.stream;
      assert.equal(req.headers.authorization, destination === "openai" ? "Bearer openai-secret" : undefined);
      assert.equal(req.headers["x-goog-api-key"], gemini ? "gemini-secret" : undefined);
      const turns: Message[] = gemini ? body.contents.map((part: { role: string; parts: { text: string }[] }) => ({
        role: part.role === "model" ? "assistant" : "user", content: part.parts[0].text,
      })) : body.messages;
      const limit = gemini ? body.generationConfig.maxOutputTokens : body.max_completion_tokens ?? body.max_tokens;
      if (stream) {
        assert.equal(limit, 768);
        assert.equal(body.systemInstruction, undefined);
        generations.push(turns);
        res.end(gemini ? event(candidate(reply, "STOP")) : event({ choices: [{ delta: { content: reply } }] }) + "data: [DONE]\n\n");
      } else {
        assert.equal(limit, 192);
        assert.match(gemini ? body.systemInstruction.parts[0].text : turns[0].content, /historical data/);
        summaries.push(gemini ? turns : turns.slice(1));
        const content = "checkpoint " + summaries.length;
        res.end(JSON.stringify(gemini ? candidate(content, "STOP") : { choices: [{ message: { content }, finish_reason: "stop" }] }));
      }
    };
    const settings = { historyPath, contextLimits: { [provider + "/m"]: provider === "ollama" ? 3072 : 1536 } };
    const loaded = [{ name: "m:latest", context_length: 1536 }];
    let gateway = await fixture(t, handler, settings, loaded);
    const send = async (n: number) => {
      const res = await submit(gateway.url, "saved", "e" + n, prompt(n), undefined, provider + "/m");
      assert.match(await res.text(), /\[DONE\]/);
    };
    for (let n = 1; n <= 4; n++) await send(n);
    assert.deepEqual(generations[2], [...pair(1), ...pair(2), pair(3)[0]]);
    const summary = (n: number): Message => ({ role: "user", content: historyLabel + "checkpoint " + n });
    assert.deepEqual(generations[3], [summary(1), ...pair(3), pair(4)[0]]);
    const batch = (...ids: number[]) => ids.flatMap(id => [
      { role: "user", content: "User:\n" + prompt(id) }, { role: "user", content: "Assistant:\n" + reply },
    ]);
    assert.deepEqual(summaries, [batch(1, 2)]);
    await new Promise<void>(resolve => gateway.gateway.close(() => resolve()));
    gateway = await fixture(t, handler, {
      historyPath, contextLimits: { [provider + "/m"]: 1536, [target + "/alt"]: 1536 },
    }, loaded);
    await send(5);
    assert.deepEqual(generations[4], [summary(1), ...pair(3), ...pair(4), pair(5)[0]]);
    await send(6);
    assert.deepEqual(generations[5], [summary(2), ...pair(5), pair(6)[0]]);
    assert.deepEqual(summaries[1], [{ role: "user", content: "Previous summary:\ncheckpoint 1" }, ...batch(3, 4)]);
    const inspect = (chat: string, n = 4) => fetch(new URL("/api/conversations/" + chat + "/exchanges/e" + n + "/context", gateway.url));
    for (const [n, outcome, before] of [
      [1, "none", generations[0]],
      [4, "generated", [...generations[2], pair(3)[1], pair(4)[0]]],
      [5, "reused", generations[4]],
    ] as const) {
      assert.deepEqual(await (await inspect("saved", n)).json(), {
        messages: generations[n - 1],
        budget: {
          effectiveWindow: 1536, source: provider === "ollama" ? "loaded" : "per-model",
          inputBudget: 768, replyAllowance: 768, estimatedBefore: estimate(before),
          estimatedAfter: estimate(generations[n - 1]), summary: outcome,
        },
      });
    }
    const replay = await savedPost(gateway.url, "saved/exchanges/e4/comparisons", {
      comparisonId: "replay", model: target + "/alt",
    });
    assert.match(await replay.text(), /\[DONE\]/);
    assert.deepEqual(generations[6], [summary(1), ...pair(3), pair(4)[0]]);
    assert.equal(summaries.length, 2);
    assert.equal((await inspect("other")).status, 404);
    const url = new URL("/api/conversations/saved", gateway.url);
    assert.equal((await (await fetch(url)).json()).exchanges.length, 6);
    assert.equal((await fetch(url, { method: "DELETE" })).status, 204);
    assert.equal((await inspect("saved")).status, 404);
  });
}

test("a smaller Ollama cap splits a Unicode exchange and failed or canceled batches leave its checkpoint intact", async t => {
  const entered = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  const batches: Message[][] = [];
  const generations: Message[][] = [];
  const long = "💬".repeat(400);
  let mode = "ok";
  let batchCount = 0;
  const { url } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body.stream) {
      generations.push(body.messages);
      res.end(event({ choices: [{ delta: { content: long } }] }) + "data: [DONE]\n\n");
      return;
    }
    assert.equal(body.model, "small");
    assert.ok(body.messages.reduce((sum: number, m: Message) => sum + Buffer.byteLength(m.content) + 8, 0) <= 384);
    batches.push(body.messages);
    batchCount++;
    if (batchCount === 2 && mode === "cancel") {
      res.once("close", canceled.resolve);
      entered.resolve();
      return;
    }
    const content = mode === "oversized" ? "x".repeat(385) : mode === "empty" ? " " : "saved";
    res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: mode === "truncated" ? "length" : "stop" }] }));
  }, { contextLimits: { "ollama/small": 768 } }, [{ model: "small", context_length: 1536 }]);
  await (await submit(url, "chat", "first", "start")).text();
  const send = (id: string, signal?: AbortSignal) => submit(url, "chat", id, id, signal, "ollama/small");
  assert.match(await (await send("switch")).text(), /\[DONE\]/);
  assert.equal(batches.flat().filter(m => m.content.startsWith("Assistant")).map(m => m.content.split("\n")[1]).join(""), long);
  assert.deepEqual(generations[1], [{ role: "user", content: historyLabel + "saved" }, { role: "user", content: "switch" }]);
  const inspect = async (id: string) => (await (await fetch(new URL("/api/conversations/chat/exchanges/" + id + "/context", url))).json()).budget;
  assert.deepEqual(await inspect("first"), {
    effectiveWindow: 4096, source: "default", inputBudget: 2048, replyAllowance: 2048,
    estimatedBefore: estimate(generations[0]), estimatedAfter: estimate(generations[0]), summary: "none",
  });
  assert.deepEqual(await inspect("switch"), {
    effectiveWindow: 768, source: "per-model", loadedAllocation: 1536, inputBudget: 384, replyAllowance: 384,
    estimatedBefore: estimate([...generations[0], { role: "assistant", content: long }, { role: "user", content: "switch" }]),
    estimatedAfter: estimate(generations[1]), summary: "generated",
  });
  for (mode of ["truncated", "empty", "oversized"]) {
    assert.match(await (await send(mode)).text(), /"invalid_summary"/);
  }
  mode = "cancel";
  batchCount = 0;
  const controller = new AbortController();
  const response = await send("stop", controller.signal);
  await entered.promise;
  assert.equal((await send("competing")).status, 409);
  assert.equal((await send("stop")).status, 409);
  controller.abort();
  await canceled.promise;
  await response.body?.cancel().catch(() => {});
  const oversized = await submit(url, "chat", "huge", long, undefined, "ollama/small");
  assert.match(await oversized.text(), /"message_too_large"/);
  assert.equal(batchCount, 2);
  assert.equal(generations.length, 2);
  mode = "ok";
  const before = batches.length;
  assert.match(await (await send("retry")).text(), /\[DONE\]/);
  assert.deepEqual(batches[before].slice(1, 3), [
    { role: "user", content: "Previous summary:\nsaved" }, { role: "user", content: "User:\nswitch" },
  ]);
  assert.deepEqual(generations[2], [{ role: "user", content: historyLabel + "saved" }, { role: "user", content: "retry" }]);
});

test("a normally finished summary may exceed the byte target when the assembled request fits", async t => {
  const summary = "Keep the blue door closed. ".repeat(8);
  const generations: Message[][] = [];
  const { url } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body.stream) {
      assert.equal(body.max_tokens, 192);
      assert.ok(Buffer.byteLength(summary) > body.max_tokens);
      return res.end(JSON.stringify({ choices: [{ message: { content: summary }, finish_reason: "stop" }] }));
    }
    generations.push(body.messages);
    res.end(event({ choices: [{ delta: { content: "a".repeat(500) } }] }) + "data: [DONE]\n\n");
  }, { contextLimits: { "ollama/m": 1536 } });
  await (await submit(url, "chat", "first", "u".repeat(270))).text();
  assert.match(await (await submit(url, "chat", "next", "continue")).text(), /\[DONE\]/);
  assert.deepEqual(generations[1], [
    { role: "user", content: historyLabel + summary }, { role: "user", content: "continue" },
  ]);
});

test("Chromium shows compaction progress and the exact context of a superseded reply", { timeout: 15000 }, async t => {
  const release = Promise.withResolvers<void>();
  const prompts = Array.from({ length: 6 }, (_, i) => String(i + 1).repeat(115));
  const reply = "r".repeat(87);
  const dispatches: Message[][] = [];
  let summaries = 0;
  const { url, gateway, historyPath } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body.stream) {
      dispatches.push(body.messages);
      res.end(event({ choices: [{ delta: { content: reply } }] }) + "data: [DONE]\n\n");
    } else {
      ++summaries;
      if (summaries === 1) await release.promise;
      res.end(JSON.stringify({ choices: [{ message: { content: "summary " + summaries }, finish_reason: "stop" }] }));
    }
  }, { contextLimits: { "ollama/gemma4:12b": 1536 }, timeoutMs: 8000 }, [{ name: "gemma4:12b", context_length: 3072 }]);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("/", url).href);
  try {
    for (const [i, prompt] of prompts.entries()) {
      await page.fill("#message", prompt);
      await page.click("#send");
      if (i === 3) {
        await page.locator("article.assistant").last().getByText("Summarizing earlier messages…").waitFor();
        release.resolve();
      }
      await page.getByText("Reply complete", { exact: true }).waitFor();
    }
  } finally { release.resolve(); }
  assert.equal(summaries, 2);
  await page.reload();
  await page.locator("article.user").last().getByText(prompts[5]).waitFor();
  assert.deepEqual(await page.locator("article.user p").allTextContents(), prompts);
  assert.deepEqual(await page.locator("article.assistant > p").allTextContents(), prompts.map(() => reply));
  async function inspectFourth() {
    const fourth = page.locator("article.assistant").nth(3);
    await fourth.getByText("View context sent").click();
    await fourth.locator("details p").first().waitFor();
    assert.deepEqual(await fourth.locator("details p").allTextContents(), dispatches[3].map(m => m.role + "\n" + m.content));
    assert.deepEqual(await fourth.locator("dd").allTextContents(), [
      "1,536 tokens", "Per-model setting (caps a loaded Ollama allocation of 3,072 tokens)", "768 tokens", "768 tokens", "777 tokens", estimate(dispatches[3]) + " tokens",
    ]);
    await fourth.getByText("Generated a summary. Estimated input was 777 tokens, above the 768-token input budget.").waitFor();
  }
  await inspectFourth();
  await new Promise<void>(resolve => gateway.close(() => resolve()));
  const restarted = await fixture(t, () => assert.fail("inspection contacted the provider"), { historyPath, contextLimits: { "ollama/gemma4:12b": 8192 } });
  await page.goto(new URL("/", restarted.url).href);
  await page.getByRole("button", { name: prompts[0].slice(0, 60) }).click();
  await inspectFourth();
});

test("a timed-out summary leaves the full transcript available and no dispatch record", async t => {
  const { url } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (JSON.parse(Buffer.concat(chunks).toString()).stream) {
      res.end(event({ choices: [{ delta: { content: "answer".repeat(200) } }] }) + "data: [DONE]\n\n");
    }
  }, { timeoutMs: 150, contextLimits: { "ollama/m": 1536 } });
  await (await submit(url, "saved", "one", "hello")).text();
  const response = await (await submit(url, "saved", "two", "continue")).text();
  assert.match(response, /"summarizing"/);
  assert.match(response, /"timeout"/);
  assert.doesNotMatch(response, /\[DONE\]/);
  const chat = await (await fetch(new URL("/api/conversations/saved", url))).json();
  assert.equal(chat.exchanges[0].assistant, "answer".repeat(200));
  assert.equal(chat.exchanges[1].status, "failed");
  assert.equal((await fetch(new URL("/api/conversations/saved/exchanges/two/context", url))).status, 404);
});

test("existing chats retain their turns and identify replies without dispatch records", async t => {
  const historyPath = await historyFile(t);
  const db = new DatabaseSync(historyPath);
  db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT, model TEXT, activity INTEGER);
    CREATE TABLE exchanges (seq INTEGER PRIMARY KEY, id TEXT UNIQUE, conversation TEXT, model TEXT,
      user TEXT, assistant TEXT DEFAULT '', status TEXT DEFAULT 'active');
    CREATE TABLE contexts (exchange TEXT PRIMARY KEY, version INTEGER, sources TEXT NOT NULL);
    INSERT INTO contexts VALUES ('recorded', NULL, '["before"]');
    INSERT INTO conversations VALUES ('old', 'Legacy chat', 'ollama/m', 1);
    INSERT INTO exchanges VALUES (1, 'before', 'old', 'ollama/m', 'first', 'legacy reply', 'completed');
    INSERT INTO exchanges VALUES (2, 'recorded', 'old', 'ollama/m', 'second', 'saved reply', 'completed');`);
  db.close();
  const { url } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()).messages, [
      { role: "user", content: "first" }, { role: "assistant", content: "legacy reply" },
      { role: "user", content: "second" }, { role: "assistant", content: "saved reply" }, { role: "user", content: "continue" },
    ]);
    res.end("data: [DONE]\n\n");
  }, { historyPath });
  const chat = new URL("/api/conversations/old", url);
  assert.equal((await (await fetch(chat)).json()).exchanges[0].hasContext, false);
  assert.equal((await fetch(chat.href + "/exchanges/before/context")).status, 404);
  assert.match(await (await submit(url, "old", "after", "continue")).text(), /\[DONE\]/);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("/", url).href);
  await page.getByRole("button", { name: "Legacy chat" }).click();
  await page.locator("article.assistant").first().getByText("Context unavailable").waitFor();
  const legacy = page.locator("article.assistant").nth(1);
  await legacy.getByText("View context sent").click();
  await legacy.getByText("Historical budget information is unavailable").waitFor();
  const recorded = await (await fetch(chat.href + "/exchanges/recorded/context")).json();
  const messages = [{ role: "user", content: "first" }, { role: "assistant", content: "legacy reply" }, { role: "user", content: "second" }];
  assert.deepEqual(recorded, { messages, budget: null });
  assert.deepEqual(await legacy.locator("details p").allTextContents(), messages.map(m => m.role + "\n" + m.content));
});

function savedPost(url: string, path: string, body: unknown) {
  return fetch(new URL("/api/conversations/" + path, url), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}

test("only the latest unsuccessful exchange can be retried once with its exact prompt and saved settings", async t => {
  const calls: Message[][] = [];
  const { url } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(body.messages);
    assert.equal(body.model, "m");
    if (calls.length === 2) return res.end();
    if (calls.length === 3) {
      res.end(event({ choices: [{ delta: { content: "fragment" } }] }));
      return;
    }
    res.end(event({ choices: [{ delta: { content: "answer" } }] }) + "data: [DONE]\n\n");
  });
  const retry = (exchangeId: string, retryOf: string, message = "again") =>
    savedPost(url, "chat/exchanges", { model: "ollama/other", exchangeId, retryOf, message });
  await (await submit(url, "chat", "one", "start")).text();
  assert.equal((await retry("two", "one", "start")).status, 409);
  assert.doesNotMatch(await (await submit(url, "chat", "two", "again")).text(), /\[DONE\]/);
  assert.equal((await retry("three", "two", "changed")).status, 409);
  assert.equal((await retry("two", "two")).status, 409);
  assert.doesNotMatch(await (await retry("three", "two")).text(), /\[DONE\]/);
  assert.equal((await retry("four", "two")).status, 409);
  const attempts = await Promise.all([retry("four", "three"), retry("five", "three")]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 409]);
  assert.match(await attempts.find(r => r.ok)!.text(), /\[DONE\]/);
  const chat = await (await fetch(new URL("/api/conversations/chat", url))).json();
  assert.deepEqual(chat.exchanges.map((e: { status: string }) => e.status), ["completed", "failed", "interrupted", "completed"]);
  const expected = [
    { role: "user", content: "start" }, { role: "assistant", content: "answer" }, { role: "user", content: "again" },
  ];
  assert.deepEqual(calls.slice(1), [expected, expected, expected]);
  const branch = (conversationId: string, exchangeId: string, mode: string) =>
    savedPost(url, "chat/branches", { conversationId, exchangeId, mode });
  const chain = await (await branch("chain", chat.exchanges.at(-1).id, "after")).json();
  assert.equal(chain.exchanges[2].retryOf, chain.exchanges[1].id);
  assert.equal(chain.exchanges[3].retryOf, chain.exchanges[2].id);
  assert.equal((await fetch(new URL("/api/conversations/chain", url), { method: "DELETE" })).status, 204);
  assert.equal((await branch("copy", "missing", "edit")).status, 404);
  assert.equal((await branch("copy", "one", "unknown")).status, 400);
  assert.equal((await branch("copy", "one", "retry")).status, 409);
  assert.equal((await branch("copy", "two", "after")).status, 409);
  const copy = await (await branch("copy", "two", "retry")).json();
  assert.equal(copy.exchanges.length, 2);
  assert.equal(copy.exchanges[1].status, "failed");
  assert.notEqual(copy.exchanges[1].id, "two");
  assert.equal((await branch("copy", "one", "edit")).status, 409);
  assert.equal((await fetch(new URL("/api/conversations/copy", url), { method: "DELETE" })).status, 204);
  assert.equal((await branch("copy", "one", "edit")).status, 409);
  assert.deepEqual((await (await branch("empty", "one", "edit")).json()).exchanges, []);
  assert.deepEqual(await (await fetch(new URL("/api/conversations/chat", url))).json(), chat);
});

test("Chromium retries a stopped reply in place and in a branch without dispatching partial or later text", { timeout: 15000 }, async t => {
  const calls: Message[][] = [];
  const cancelled = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { url } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(body.messages);
    if (calls.length === 2) {
      res.once("close", () => cancelled.resolve());
      res.write(event({ choices: [{ delta: { content: "partial" } }] }));
      return;
    }
    res.write(event({ choices: [{ delta: { content: "answer " + calls.length } }] }));
    if (calls.length === 3) await release.promise;
    res.end("data: [DONE]\n\n");
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(new URL("/", url).href);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.fill("#message", "start");
  await page.click("#send");
  await button("Branch from here").waitFor();
  await page.fill("#message", "repeat");
  await page.click("#send");
  await page.getByText("partial", { exact: true }).waitFor();
  assert.ok(await button("Branch from here").isDisabled());
  const source = await page.evaluate(() => localStorage.getItem("direct.selectedChat"));
  const sourceUrl = new URL("/api/conversations/" + source, url);
  const active = await (await fetch(sourceUrl)).json();
  assert.equal((await savedPost(url, source + "/branches", {
    conversationId: "busy", exchangeId: active.exchanges[0].id, mode: "after",
  })).status, 409);
  await page.click("#stop");
  await cancelled.promise;
  await button("Retry").press("Enter");
  const prompts = page.locator("article.user > p");
  const previous = page.getByText("Previous attempts (1)", { exact: true });
  try {
    await page.getByText("answer 3").waitFor();
    assert.deepEqual(await prompts.allTextContents(), ["start", "repeat"]);
    assert.equal(await page.getByText("partial", { exact: true }).isVisible(), false);
    await previous.press("Enter");
    assert.ok(await button("Retry in branch").isDisabled());
  } finally { release.resolve(); }
  await page.getByText("Reply complete", { exact: true }).waitFor();
  await page.reload();
  await previous.waitFor();
  assert.deepEqual(await prompts.allTextContents(), ["start", "repeat"]);
  assert.equal(await page.getByText("partial", { exact: true }).isVisible(), false);
  await previous.click();
  const attempt = page.locator(".attempt");
  await attempt.getByText("Stopped").waitFor();
  await attempt.getByRole("button", { name: "Try another model", disabled: false }).waitFor();
  await attempt.getByText("partial", { exact: true }).waitFor();
  await attempt.getByText("View context sent").click();
  await attempt.locator("details p").last().waitFor();
  assert.deepEqual(await attempt.locator("details p").allTextContents(), ["user\nstart", "assistant\nanswer 1", "user\nrepeat"]);
  const saved = await (await fetch(sourceUrl)).json();
  assert.notEqual(saved.exchanges[1].id, saved.exchanges[2].id);
  await button("Retry in branch").click();
  await page.getByText("answer 4").waitFor();
  assert.equal(await page.locator("#title").textContent(), "Branch · start");
  assert.deepEqual(await prompts.allTextContents(), ["start", "repeat"]);
  assert.deepEqual(await page.locator("article.assistant > p").allTextContents(), ["answer 1", "answer 4"]);
  await previous.click();
  await attempt.getByText("partial", { exact: true }).waitFor();
  assert.deepEqual(await (await fetch(sourceUrl)).json(), saved);
  const expected = [
    { role: "user", content: "start" }, { role: "assistant", content: "answer 1" }, { role: "user", content: "repeat" },
  ];
  assert.deepEqual(calls.slice(1), [expected, expected, expected]);
});

test("Chromium branches across checkpoints and continues independent transcripts after restart", { timeout: 20000 }, async t => {
  const historyPath = await historyFile(t);
  const calls: Message[][] = [];
  let summaries = 0;
  const handler: RequestListener = async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body.stream) {
      const content = "checkpoint " + ++summaries;
      return res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
    }
    calls.push(body.messages);
    const content = "reply " + calls.length + "x".repeat(80);
    res.end(event({ choices: [{ delta: { content } }] }) + "data: [DONE]\n\n");
  };
  const settings = { historyPath, contextLimits: { "ollama/m": 1536 } };
  const first = await fixture(t, handler, settings);
  const prompts = Array.from({ length: 6 }, (_, i) => String(i + 1).repeat(115));
  for (const [i, message] of prompts.entries()) {
    await (await savedPost(first.url, "original/exchanges", {
      exchangeId: "e" + i, model: "ollama/m", temperature: 0.3, thinking: false, message,
    })).text();
  }
  assert.equal(summaries, 2);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const original = prompts[0].slice(0, 60);
  const open = (name: string) => page.locator("#chats").getByRole("button", { name, exact: true }).click();
  const send = async (text: string) => {
    await page.fill("#message", text);
    await page.click("#send");
    await page.getByText("Reply complete", { exact: true }).waitFor();
  };
  const users = page.locator("article.user p");
  await page.goto(new URL("/", first.url).href);
  await open(original);
  await page.getByText("Edit in branch").nth(1).click();
  await page.locator("#chats [aria-current]").filter({ hasText: "Branch · " + original }).waitFor();
  assert.equal(await page.inputValue("#message"), prompts[1]);
  assert.ok(await page.locator("#message").evaluate(element => element === document.activeElement));
  assert.deepEqual(await users.allTextContents(), [prompts[0]]);
  assert.equal(calls.length, 6);
  await send("edited");
  assert.deepEqual(calls[6], [...calls[1].slice(0, 2), { role: "user", content: "edited" }]);
  await page.reload();
  await users.filter({ hasText: "edited" }).waitFor();
  await new Promise<void>(resolve => first.gateway.close(() => resolve()));

  const next = await fixture(t, handler, settings);
  await page.goto(new URL("/", next.url).href);
  await open("Branch · " + original);
  await send("branch only");
  assert.deepEqual(calls[7], [...calls[6], { role: "assistant", content: "reply 7" + "x".repeat(80) },
    { role: "user", content: "branch only" }]);
  await open(original);
  await send("source only");
  assert.deepEqual(calls[8], [...calls[5], { role: "assistant", content: "reply 6" + "x".repeat(80) },
    { role: "user", content: "source only" }]);
  await open("Branch · " + original);
  await page.getByText("branch only", { exact: true }).waitFor();
  page.once("dialog", dialog => dialog.accept());
  await page.click("#delete-chat");
  await page.getByText("Start a conversation").waitFor();
  await open(original);
  await page.getByText("source only", { exact: true }).waitFor();
  const root = new URL("/api/conversations/original", next.url);
  const context = await (await fetch(root + "/exchanges/e3/context")).json();
  await page.getByText("Branch from here").nth(4).click();
  await page.getByRole("heading", { name: "Branch · " + original }).waitFor();
  assert.deepEqual(await users.allTextContents(), prompts.slice(0, 5));
  const id = await page.evaluate(() => localStorage.getItem("direct.selectedChat"));
  const copyUrl = new URL("/api/conversations/" + id, next.url);
  const copy = await (await fetch(copyUrl)).json();
  assert.deepEqual(copy.sampling, { temperature: 0.3, thinking: false });
  assert.equal((await fetch(root, { method: "DELETE" })).status, 204);
  assert.deepEqual(await (await fetch(copyUrl + "/exchanges/" + copy.exchanges[3].id + "/context")).json(), context);
  await send("after deletion");
  assert.deepEqual(calls[9], [...calls[5].slice(0, -1), { role: "user", content: "after deletion" }]);
  assert.equal(summaries, 2);
});

test("a failed context copy rolls back the whole branch and leaves its destination available", async t => {
  const first = await fixture(t, (_req, res) => res.end("data: [DONE]\n\n"));
  await (await submit(first.url, "source", "point", "start")).text();
  await new Promise<void>(resolve => first.gateway.close(() => resolve()));
  const db = new DatabaseSync(first.historyPath);
  db.exec(`CREATE TRIGGER reject_copy BEFORE INSERT ON contexts
    BEGIN SELECT RAISE(ABORT, 'test copy failure'); END`);
  db.close();
  const { url } = await fixture(t, () => assert.fail("branch dispatched"), { historyPath: first.historyPath });
  const root = new URL("/api/conversations", url);
  const source = await (await fetch(root + "/source")).json();
  const branch = (conversationId: string, mode: string) =>
    savedPost(url, "source/branches", { conversationId, exchangeId: "point", mode });
  assert.equal((await branch("copy", "after")).status, 500);
  assert.equal((await fetch(root + "/copy")).status, 404);
  assert.deepEqual(await (await fetch(root + "/source")).json(), source);
  assert.equal((await (await branch("copy", "edit")).json()).title, "Branch · start");
  assert.equal((await (await branch("another", "edit")).json()).title, "Branch · start (2)");
});

test("Chromium groups repeated retries but keeps identical manual sends and edit points distinct", { timeout: 15000 }, async t => {
  let calls = 0;
  const { url } = await fixture(t, (_req, res) => {
    calls++;
    if (calls === 1) return res.end();
    res.write(event({ choices: [{ delta: { content: "reply " + calls } }] }));
    res.end(calls === 2 ? "" : "data: [DONE]\n\n");
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("/", url).href);
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  const prompts = page.locator("article.user > p");
  await page.fill("#message", "same");
  await page.click("#send");
  await retry.click();
  await page.getByText("Interrupted", { exact: true }).waitFor();
  await retry.click();
  await page.getByText("Reply complete", { exact: true }).waitFor();
  await page.fill("#message", "same");
  await page.click("#send");
  await page.getByText("reply 4").waitFor();
  await page.reload();
  await page.getByText("Previous attempts (2)").click();
  assert.deepEqual(await prompts.allTextContents(), ["same", "same"]);
  assert.deepEqual(await page.locator("article.assistant > p").allTextContents(), ["reply 3", "reply 4"]);
  assert.deepEqual(await page.locator(".attempt > small").allTextContents(), ["Failed", "Interrupted"]);
  assert.equal(await page.locator(".attempt").getByRole("button", { name: "Try another model", disabled: false }).count(), 2);
  const attempt = page.locator(".attempt").last();
  await attempt.getByText("Try another model").click();
  await attempt.getByLabel("Comparison model ID").fill("alternate");
  await attempt.getByRole("button", { name: "Compare", exact: true }).click();
  await attempt.getByText("reply 5").waitFor();
  await attempt.getByText("reply 2").waitFor();
  await page.getByText("Edit in branch").first().click();
  await page.getByRole("heading", { name: "Branch · same" }).waitFor();
  assert.equal(await prompts.count(), 0);
  assert.equal(await page.inputValue("#message"), "same");
  assert.equal(calls, 5);
});

test("Stop before acknowledgement announces the saved outcome when the provider already finished", { timeout: 15000 }, async t => {
  let calls = 0;
  const { url } = await fixture(t, (_req, res) => {
    calls++;
    if (calls > 1) res.write(event({ choices: [{ delta: { content: "fragment" } }] }));
    res.end(calls === 3 ? "data: [DONE]\n\n" : "");
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("/", url).href);
  for (const outcome of ["Failed", "Interrupted", "Reply complete"]) {
    const saved = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route("**/exchanges", async route => {
      const response = await route.fetch();
      saved.resolve();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await page.fill("#message", outcome);
    await page.click("#send");
    await saved.promise;
    try {
      await page.click("#stop");
      assert.ok(await page.isDisabled("#send"));
    } finally { release.resolve(); }
    await page.locator("#message:focus").waitFor();
    const reply = page.locator("article.assistant").last();
    if (outcome === "Reply complete") await reply.getByText("Branch from here").waitFor();
    else await reply.getByRole("button", { name: "Retry", exact: true }).waitFor();
    assert.equal(await page.textContent("#status"), outcome);
  }
  assert.equal(calls, 3);
});

test("comparing an older reply replays its input with the latest saved chat settings", async t => {
  const calls: { messages: Message[]; temperature: number; reasoning_effort?: string }[] = [];
  const { url } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.end(event({ choices: [{ delta: { content: "answer" } }] }) + "data: [DONE]\n\n");
  });
  for (const [index, message] of ["original", "later"].entries()) {
    await (await savedPost(url, "chat/exchanges", {
      exchangeId: message, message, model: "ollama/base", temperature: index, thinking: index === 0,
    })).text();
  }
  const replay = await savedPost(url, "chat/exchanges/original/comparisons", {
    comparisonId: "alternate", model: "ollama/other",
  });
  assert.match(await replay.text(), /\[DONE\]/);
  assert.deepEqual(calls[2].messages, [{ role: "user", content: "original" }]);
  assert.deepEqual(calls.map(call => call.temperature), [0, 1, 1]);
  assert.deepEqual(calls.map(call => call.reasoning_effort), ["medium", "none", "none"]);
});

test("comparisons respect loaded budgets, preserve settings and branch independently", async t => {
  const calls: { messages: Message[]; model: string; temperature: number; reasoning_effort?: string }[] = [];
  const { url, gateway, historyPath } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(body);
    assert.equal(req.headers.authorization, body.model === "cloud" ? "Bearer openai-secret" : undefined);
    assert.equal(req.headers["x-goog-api-key"], undefined);
    res.end(event({ choices: [{ delta: { content: "answer " + calls.length } }] }) + "data: [DONE]\n\n");
  }, {}, [{ name: "tiny:latest", context_length: 23 }]);
  const path = "source/exchanges/one/comparisons";
  const compare = (comparisonId: string, model: string) => savedPost(url, path, { comparisonId, model });
  await (await savedPost(url, "source/exchanges", {
    exchangeId: "one", message: "🌱", model: "ollama/base", temperature: 0.4, thinking: false,
  })).text();
  assert.equal((await compare("bad", "plain")).status, 400);
  assert.equal((await savedPost(url, "other/exchanges/one/comparisons", { comparisonId: "other", model: "ollama/m" })).status, 404);
  const tooBig = await compare("small", "ollama/tiny");
  assert.equal(tooBig.status, 422);
  const { error } = await tooBig.json();
  assert.equal(error.estimatedInput, 12);
  assert.equal(error.inputBudget, 11);
  assert.equal(calls.length, 1);
  for (const model of ["ollama/local", "openai/cloud"]) {
    assert.match(await (await compare(model.split("/")[1], model)).text(), /\[DONE\]/);
  }
  assert.equal((await compare("local", "openai/cloud")).status, 409);
  assert.equal(calls[1].reasoning_effort, "none");
  assert.equal(calls[2].reasoning_effort, undefined);
  assert.deepEqual(calls.map(c => c.temperature), [0.4, 0.4, 0.4]);
  const source = new URL("/api/conversations/source", url);
  const chat = await (await fetch(source)).json();
  assert.equal(chat.model, "ollama/base");
  assert.deepEqual(chat.sampling, { temperature: 0.4, thinking: false });
  const comparisons = chat.exchanges[0].comparisons;
  assert.equal(comparisons.length, 3);
  assert.equal(comparisons[0].budget.source, "loaded");
  assert.deepEqual(comparisons[2].sampling, { temperature: 0.4 });
  await (await submit(url, "source", "next", "more")).text();
  assert.deepEqual(calls[3].messages, [
    { role: "user", content: "🌱" }, { role: "assistant", content: "answer 1" }, { role: "user", content: "more" },
  ]);
  const copy = await (await savedPost(url, "source/branches", {
    conversationId: "copy", exchangeId: "one", mode: "after",
  })).json();
  const copied = copy.exchanges[0];
  for (const [i, comparison] of comparisons.entries()) {
    assert.notEqual(copied.comparisons[i].id, comparison.id);
    assert.deepEqual({ ...copied.comparisons[i], id: comparison.id }, comparison);
  }
  assert.equal((await fetch(source, { method: "DELETE" })).status, 204);
  await (await savedPost(url, "copy/exchanges/" + copied.id + "/comparisons", { comparisonId: "new", model: "ollama/local" })).text();
  assert.deepEqual(calls[4].messages, calls[0].messages);
  await new Promise<void>(resolve => gateway.close(() => resolve()));
  const db = new DatabaseSync(historyPath);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM comparisons").get()!.n, 4);
  db.exec("UPDATE comparisons SET status = 'active', assistant = 'fragment' WHERE id = 'new'");
  db.close();
  const next = await fixture(t, () => assert.fail(), { historyPath });
  const restarted = await (await fetch(new URL("/api/conversations/copy", next.url))).json();
  const saved = restarted.exchanges[0].comparisons.at(-1);
  assert.equal(saved.status, "interrupted");
  assert.equal(saved.assistant, "fragment");
});

test("active comparisons exclude competing work and save incomplete streams and provider errors", { timeout: 6000 }, async t => {
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const { url } = await fixture(t, async (_req, res) => {
    calls++;
    if (calls === 3) return res.writeHead(429).end();
    res.write(event({ choices: [{ delta: { content: "first" } }] }));
    if (calls === 2) {
      await release.promise;
      return res.end(event({ choices: [{ delta: { content: " second" } }] }));
    }
    res.end("data: [DONE]\n\n");
  }, { openaiKey: undefined, geminiKey: undefined });
  await (await submit(url, "chat", "one", "start")).text();
  const compare = (comparisonId: string) => savedPost(url, "chat/exchanges/one/comparisons", { comparisonId, model: "ollama/alt" });
  const chat = new URL("/api/conversations/chat", url);
  const read = async () => (await (await fetch(chat)).json()).exchanges[0].comparisons;
  const response = await compare("a");
  let text = "";
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    if (text.includes("first") && !text.includes("second")) {
      assert.equal((await read())[0].assistant, "first");
      assert.equal((await compare("b")).status, 409);
      assert.equal((await submit(url, "chat", "next", "next")).status, 409);
      assert.equal((await fetch(chat, { method: "DELETE" })).status, 409);
      assert.equal((await savedPost(url, "chat/branches", { conversationId: "copy", exchangeId: "one", mode: "after" })).status, 409);
      release.resolve();
    }
  }
  assert.doesNotMatch(text, /\[DONE\]/);
  assert.match(text, /upstream_failure/);
  assert.match(await (await compare("b")).text(), /rate_limited/);
  const [partial, failed] = await read();
  assert.equal(partial.status, "interrupted");
  assert.equal(partial.assistant, "first second");
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.code, "rate_limited");
  assert.equal(calls, 3);
});

test("Chromium compares models by keyboard, stops a stream and restores saved choices on mobile", { timeout: 20000 }, async t => {
  const cancelled = Promise.withResolvers<void>();
  const calls: string[] = [];
  const { url } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { model } = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(model);
    res.write(event({ choices: [{ delta: { content: "from " + model } }] }));
    if (model === "slow") {
      res.once("close", () => cancelled.resolve());
      return;
    }
    res.end("data: [DONE]\n\n");
  }, { contextLimits: { "ollama/tiny": 10 } });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.route("**/api/ollama/models", route => route.fulfill({ json: {
    models: [{ name: "local:1", loaded: true, contextLength: 4096 }],
  } }));
  await page.goto(new URL("/", url).href);
  await page.fill("#message", "start");
  await page.click("#send");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const open = page.getByRole("button", { name: "Try another model", disabled: false });
  await open.waitFor();
  await page.fill("#message", "keep draft");
  await open.press("Enter");
  const provider = page.getByLabel("Comparison provider");
  assert.ok(await provider.evaluate(node => node === document.activeElement));
  const input = page.getByLabel("Comparison model ID");
  await input.fill("tiny");
  await input.press("Enter");
  const panel = page.locator(".alternative");
  await panel.getByText(/13 tokens.*5 input tokens/).waitFor();
  await open.press("Enter");
  const list = page.getByRole("listbox", { name: "Installed comparison models" });
  await list.waitFor();
  await list.press("Home");
  assert.equal(await input.inputValue(), "local:1");
  await button("Compare").press("Enter");
  await panel.getByText("from local:1").waitFor();
  await open.press("Enter");
  await provider.selectOption("OpenAI");
  await input.fill("slow");
  await input.press("Enter");
  await panel.getByText("from slow").waitFor();
  await button("Stop").press("Enter");
  await cancelled.promise;
  await panel.getByText("Stopped", { exact: true }).waitFor();
  await open.press("Enter");
  await input.fill("manual");
  await button("Compare").press("Enter");
  await panel.getByText("from manual").waitFor();
  assert.equal(await page.inputValue("#message"), "keep draft");
  assert.equal(await page.inputValue("#provider"), "Ollama");
  assert.equal(await page.inputValue("#model"), "gemma4:12b");
  assert.deepEqual(calls, ["gemma4:12b", "local:1", "slow", "manual"]);
  const original = page.locator(".answers > div");
  assert.ok((await original.boundingBox())!.x < (await panel.boundingBox())!.x);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await panel.getByText("from manual").waitFor();
  await panel.getByText("OpenAI · manual", { exact: true }).waitFor();
  await original.getByText("Ollama · gemma4:12b").waitFor();
  const box = (await original.boundingBox())!;
  assert.ok(box.y + box.height <= (await panel.boundingBox())!.y);
  assert.ok(await page.locator("#transcript").evaluate(el => el.scrollWidth <= el.clientWidth));
  const saved = page.getByLabel("Saved comparisons");
  await saved.press("3");
  await panel.getByText("Stopped", { exact: true }).waitFor();
  await saved.selectOption({ index: 2 });
  await panel.getByText("from local:1").waitFor();
});

test("Cloud catalogs isolate keys and return only eligible IDs and advertised limits", async t => {
  const calls: string[] = [];
  const { url, logs } = await fixture(t, (req, res) => {
    assert.equal(req.method, "GET");
    calls.push(req.url!);
    if (req.url === "/openai/models") {
      assert.equal(req.headers.authorization, "Bearer openai-secret");
      assert.equal(req.headers["x-goog-api-key"], undefined);
      const ids = ["future-chat", "text-embedding-3-small", "gpt-image-1", "whisper-1", "gpt-4o-transcribe",
        "omni-moderation-latest", "gpt-realtime", "o3-pro", "gpt-5.4-pro-2026-03-05", "gpt-5-codex",
        "o4-mini-deep-research", "computer-use-preview", "dall-e-3", "tts-1"];
      return res.end(JSON.stringify({ data: ids.map(id => ({ id })) }));
    }
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers["x-goog-api-key"], "gemini-secret");
    const supportedGenerationMethods = ["generateContent"];
    if (req.url === "/gemini/models") return res.end(JSON.stringify({
      models: [{ name: "models/gemini-live-1" }, { name: "models/skip", supportedGenerationMethods: ["embedContent"] },
        { name: "models/first", supportedGenerationMethods, inputTokenLimit: 8192, outputTokenLimit: 512 }],
      nextPageToken: "private+token&",
    }));
    assert.equal(req.url, "/gemini/models?pageToken=private%2Btoken%26");
    res.end(JSON.stringify({ models: [{ name: "models/second", supportedGenerationMethods }] }));
  });
  const gemini = new URL("/api/gemini/models", url);
  assert.equal((await fetch(gemini, { headers: { Origin: "https://other.test" } })).status, 403);
  assert.equal((await fetch(gemini, { method: "POST" })).status, 405);
  assert.deepEqual(await (await fetch(gemini)).json(), { models: [
    { id: "first", inputTokenLimit: 8192, outputTokenLimit: 512, compatibility: "generateContent" },
    { id: "second", inputTokenLimit: null, outputTokenLimit: null, compatibility: "generateContent" },
  ] });
  assert.deepEqual(await (await fetch(new URL("/api/openai/models", url))).json(), { models: [
    { id: "future-chat", inputTokenLimit: null, outputTokenLimit: null, compatibility: "unverified" },
  ] });
  assert.equal(calls.length, 3);
  assert.doesNotMatch(logs.join(""), /secret|private|pageToken/);
});

test("Missing cloud keys prevent discovery before any upstream request", async t => {
  const { url } = await fixture(t, () => assert.fail(), { openaiKey: undefined, geminiKey: undefined });
  for (const provider of ["gemini", "openai"]) {
    const response = await fetch(new URL("/api/" + provider + "/models", url));
    assert.equal(response.status, 503);
    assert.match(await response.text(), /missing_credentials/);
  }
});

test("A failed Gemini page stays private and the next lookup restarts discovery", async t => {
  let count = 0;
  const { url, logs } = await fixture(t, (req, res) => {
    if (++count === 2) return res.writeHead(500).end("private upstream details");
    assert.equal(req.url, "/gemini/models");
    res.end(JSON.stringify(count === 1 ? {
      models: [{ name: "models/partial", supportedGenerationMethods: ["generateContent"] }],
      nextPageToken: "private",
    } : { models: [] }));
  });
  const endpoint = new URL("/api/gemini/models", url);
  const failure = await fetch(endpoint);
  assert.equal(failure.status, 502);
  assert.doesNotMatch(await failure.text() + logs.join(""), /partial|private|secret/);
  assert.deepEqual(await (await fetch(endpoint)).json(), { models: [] });
  assert.equal(count, 3);
});

test("OpenAI discovery rejects partial lists and retries without a cached first page", async t => {
  let calls = 0;
  const { url } = await fixture(t, (req, res) => {
    assert.equal(req.url, "/openai/models");
    const partial = ++calls === 1;
    res.end(JSON.stringify({ has_more: partial, data: [{ id: partial ? "partial-model" : "complete-model" }] }));
  });
  const endpoint = new URL("/api/openai/models", url);
  const failure = await fetch(endpoint);
  assert.equal(failure.status, 502);
  assert.doesNotMatch(await failure.text(), /partial-model/);
  assert.deepEqual(await (await fetch(endpoint)).json(), { models: [
    { id: "complete-model", inputTokenLimit: null, outputTokenLimit: null, compatibility: "unverified" },
  ] });
  assert.equal(calls, 2);
});

test("Cloud cache expires after five minutes and a late response cannot undo refresh", { timeout: 5000 }, async t => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const { url } = await fixture(t, async (_, res) => {
    const id = String(++calls);
    if (id === "1") {
      started.resolve();
      await release.promise;
    }
    res.end(JSON.stringify({ data: [{ id }] }));
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  async function read(query = "") {
    const response = await fetch(new URL("/api/openai/models" + query, url));
    const body = await response.json() as { models: { id: string }[] };
    return body.models[0].id;
  }
  const pending = read();
  await started.promise;
  assert.equal(await read("?refresh=1"), "2");
  release.resolve();
  assert.equal(await pending, "1");
  now += 299_999;
  assert.equal(await read(), "2");
  now++;
  assert.equal(await read(), "3");
});

test("Cloud discovery deadline closes the provider connection", { timeout: 3000 }, async t => {
  const closed = Promise.withResolvers<void>();
  const { url } = await fixture(t, (_, res) => res.once("close", closed.resolve), { timeoutMs: 100 });
  assert.equal((await fetch(new URL("/api/openai/models", url))).status, 504);
  await closed.promise;
});

test("Chromium cancels cloud discovery on provider, tab and chat changes", { timeout: 15000 }, async t => {
  let started = Promise.withResolvers<void>();
  let closed = Promise.withResolvers<void>();
  const { url } = await fixture(t, (req, res) => {
    assert.equal(req.url, "/gemini/models");
    res.once("close", closed.resolve);
    started.resolve();
  }, { timeoutMs: 30000 });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("/", url).href);
  await page.click("#connection-tab");
  for (const action of ["provider", "tab", "chat"]) {
    if (action === "chat") await page.click("#connection-tab");
    else await page.selectOption("#provider", "Gemini");
    await started.promise;
    await page.fill("#model", "manual-id");
    if (action === "provider") await page.selectOption("#provider", "Ollama");
    else await page.click(action === "tab" ? "#chat-tab" : "#reset");
    await closed.promise;
    started = Promise.withResolvers<void>();
    closed = Promise.withResolvers<void>();
  }
});

test("Chromium searches cloud catalogs, saves exact IDs and sends selected and manual models", { timeout: 20000 }, async t => {
  const sent: string[] = [];
  let lookups = 0;
  const { url } = await fixture(t, async (req, res) => {
    if (req.url === "/gemini/models") return res.end(JSON.stringify({
      models: ["a-flash", "Flash"].map(id => ({
        name: "models/" + id, supportedGenerationMethods: ["generateContent"], inputTokenLimit: 8192, outputTokenLimit: 512,
      })),
    }));
    if (req.url === "/openai/models") {
      if (++lookups === 2) return res.writeHead(503).end("private error");
      return res.end(JSON.stringify({ data: [{ id: "chat-a" }, { id: "chat-b" }] }));
    }
    if (req.url === "/openai/chat/completions") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      sent.push(JSON.parse(Buffer.concat(chunks).toString()).model);
      return res.end(event({ choices: [{ delta: { content: "Hello" } }] }) + "data: [DONE]\n\n");
    }
    sent.push(req.url!);
    res.end(event(candidate("Hello", "STOP")));
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("/", url).href);
  const search = page.getByLabel("Search models");
  async function send() {
    await page.click("#chat-tab");
    await page.click("#send");
    await page.getByText("Reply complete", { exact: true }).waitFor();
  }
  await page.fill("#message", "First");
  await page.click("#connection-tab");
  await page.fill("#temperature", "0.4");
  await page.selectOption("#provider", "Gemini");
  await search.fill("absent");
  await page.getByText("No matching models.").waitFor();
  const original = await page.inputValue("#model");
  await search.fill("FLASH");
  assert.equal(await page.locator("#installed option").first().textContent(), "Flash · 8,192 input tokens · 512 output tokens");
  assert.equal(await page.inputValue("#model"), original);
  await search.press("Enter");
  assert.equal(await page.inputValue("#model"), "Flash");
  assert.deepEqual(sent, []);
  await send();
  await page.fill("#message", "Keep draft");
  await page.click("#connection-tab");
  await page.selectOption("#provider", "OpenAI");
  await page.getByText(/compatibility is unverified/).waitFor();
  await page.locator("#installed").waitFor();
  await page.fill("#model", "manual-id");
  await search.press("Enter");
  assert.equal(await page.inputValue("#model"), "manual-id");
  await search.fill("  ");
  await search.press("Enter");
  assert.equal(await page.inputValue("#model"), "manual-id");
  await search.press("ArrowDown");
  await search.press("Enter");
  assert.equal(await page.inputValue("#model"), "chat-a");
  await search.fill("CHAT");
  await search.press("ArrowDown");
  await search.press("ArrowDown");
  const saved = page.waitForResponse(response => response.request().method() === "PATCH"
    && response.request().postDataJSON().model === "openai/chat-b" && response.ok());
  await search.press("Enter");
  await saved;
  assert.equal(await page.inputValue("#message"), "Keep draft");
  await page.reload();
  await page.click("#connection-tab");
  await page.locator("#installed").waitFor();
  assert.equal(await page.inputValue("#model"), "chat-b");
  assert.equal(await page.inputValue("#temperature"), "0.4");
  await page.click("#chat-tab");
  await page.fill("#message", "Second");
  await send();
  await page.fill("#message", "Third");
  await page.click("#connection-tab");
  await page.click("#refresh-models");
  await page.getByText(/Couldn’t list models/).waitFor();
  assert.equal(await page.inputValue("#model"), "chat-b");
  await page.fill("#model", "manual-model");
  await send();
  assert.deepEqual(sent, ["/gemini/models/Flash:streamGenerateContent?alt=sse", "chat-b", "manual-model"]);
});
