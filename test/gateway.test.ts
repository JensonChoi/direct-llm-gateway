import { chromium } from "playwright";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { RequestListener, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createGateway } from "../src/server.ts";
import type { Config } from "../src/providers.ts";

async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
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

async function fixture(t: TestContext, handler: RequestListener, overrides: Partial<Config> = {}) {
  const base = await listen(t, createServer(handler));
  const logs: string[] = [];
  const gateway = createGateway({
    openaiUrl: base + "/openai", geminiUrl: base + "/gemini", ollamaUrl: base + "/ollama",
    openaiKey: "openai-secret", geminiKey: "gemini-secret", timeoutMs: 3000, ...overrides,
  }, (line: string) => logs.push(line));
  const url = await listen(t, gateway) + "/v1/chat/completions";
  function post(body: unknown, signal?: AbortSignal) {
    return fetch(url, { method: "POST", body: JSON.stringify(body), signal, headers: { "Content-Type": "application/json" } });
  }
  return { url, logs, post, chat: (model: string, stream = false, signal?: AbortSignal) => post({ model, messages, stream }, signal) };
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
  await page.selectOption("#provider", "OpenAI");
  await send("Start");
  await page.locator("article").getByText(/OPENAI_API_KEY is unset/).waitFor();
  await page.selectOption("#provider", "Ollama");
  await page.fill("#model", "example:4b");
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
  assert.deepEqual(requests.at(-1), { model: "example:4b", stream: true, messages: [
    { role: "user", content: "Start" }, { role: "assistant", content: "First fragment" },
    { role: "user", content: "Follow up" },
  ] });
  await send("Reset");
  await page.locator("article.assistant").last().getByText("First", { exact: true }).waitFor();
  await page.getByRole("button", { name: "New chat" }).click();
  await send("Fresh");
  await done();
  assert.equal(await page.locator("article").count(), 2);
  assert.deepEqual(requests.at(-1)?.messages, [{ role: "user", content: "Fresh" }]);
});
