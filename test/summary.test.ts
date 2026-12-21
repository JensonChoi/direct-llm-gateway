import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { routineTurn, scenarios } from "../eval/fixtures.ts";
import { evaluate, score, writeReport } from "../eval/summary.ts";
import type { Message } from "../src/protocol.ts";
import { providerConfig } from "../src/providers.ts";

type Request = { messages: Message[]; temperature?: number; reasoning_effort?: string; model: string; max_tokens: number };

async function mock(t: TestContext, window = 4096, failure?: "rate" | "length" | "Oslo" | "Cedar") {
  const probes: Request[] = [];
  const summaries: Request[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/api/ps") return res.end(JSON.stringify({ models: [{ name: "test", context_length: window }] }));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body: Request = JSON.parse(Buffer.concat(chunks).toString());
    const messages = body.messages;
    let content = "unknown";
    if (messages[0].role === "system") {
      summaries.push(body);
      if ((failure === "Oslo" || failure === "Cedar") && messages.some(message => message.content.includes(failure))) {
        return res.writeHead(503).end();
      }
      // Retain the old destination, lose the archive ID and carry the error forward.
      content = messages.some(message => /Cedar/.test(message.content))
        ? "Cedar, 12 minutes, rollback" : "Lisbon, 18, WK-49p-Z8, caterer";
    } else {
      probes.push(body);
      if (failure === "rate" && probes.length === 1) return res.writeHead(429).end();
      const probe = scenarios.flatMap(s => s.probes).find(p => messages.at(-1)!.content.startsWith(p.question));
      const input = messages.slice(0, -1).map(message => message.content).join("\n");
      if (probe && input.includes(probe.expected)) content = probe.expected;
      else if (probe?.stale && input.includes(probe.stale)) content = probe.stale;
    }
    const truncated = failure === "length" && messages[0].role !== "system" && probes.length === 4;
    res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: truncated ? "length" : "stop" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const port = (server.address() as AddressInfo).port;
  const config = providerConfig({ OLLAMA_BASE_URL: "http://127.0.0.1:" + port + "/v1" });
  return { probes, summaries, report: await evaluate(config, "ollama/test") };
}

test("summary scoring accepts normalized text and distinguishes exact IDs and superseded decisions", () => {
  const [decision, constraint, identifier] = scenarios[0].probes;
  assert.equal(score(constraint, " 12   MINUTES. "), "correct");
  assert.equal(score(decision, "cedar."), "stale");
  assert.equal(score(decision, "Cedar or Birch"), "missed");
  assert.equal(score(identifier, " AR-7xQ-219\n"), "correct");
  assert.equal(score(identifier, "AR-7XQ-219"), "missed");
  assert.equal(score(identifier, "AR-7xQ-2190"), "missed");
});

test("saved summaries lose an ID and retain a stale decision across independent paired probes", async t => {
  const { probes, summaries, report } = await mock(t);
  assert.equal(report.resolved.effectiveWindow, 4096);
  assert.equal(report.window, 2048);
  assert.equal(probes.length, 32);
  assert.ok(summaries.every(call => call.temperature === undefined && call.reasoning_effort === undefined && call.max_tokens === 256));
  assert.equal(summaries.filter(call => call.messages[1].content.startsWith("Previous summary:")).length, 4);
  assert.deepEqual(report.checkpoints, [1, 3].map(compactions => ({
    compactions, paired: 8, baselineCorrect: 8, compactedCorrect: 6,
    lost: ["Archive migration / decision", "Archive migration / identifier"],
  })));
  for (const [index, row] of report.rows.entries()) {
    const baseline = probes[2 * index];
    const compacted = probes[2 * index + 1];
    assert.deepEqual({ ...baseline, messages: [] }, { ...compacted, messages: [] });
    assert.equal(baseline.model, "test");
    assert.equal(baseline.temperature, 0);
    assert.equal(baseline.reasoning_effort, "none");
    assert.equal(baseline.max_tokens, 64);
    assert.deepEqual(baseline.messages.at(-1), { role: "user", content: row.question });
    assert.deepEqual(baseline.messages.at(-1), compacted.messages.at(-1));
    const scenario = scenarios.find(item => item.name === row.scenario)!;
    const original = baseline.messages.slice(0, -1);
    const turns = Array.from({ length: original.length / 2 }, (_, i) =>
      scenario.turns[i] ?? routineTurn(i - scenario.turns.length));
    assert.deepEqual(original, turns.flatMap(([user, assistant]) => [
      { role: "user", content: user }, { role: "assistant", content: assistant },
    ]));
    const recent = compacted.messages.slice(1, -1);
    assert.ok(recent.length > 0 && recent.length <= original.length - 2 * scenario.turns.length);
    assert.deepEqual(recent, original.slice(-recent.length));
    const summary = scenario === scenarios[0] ? "Cedar, 12 minutes, rollback" : "Lisbon, 18, WK-49p-Z8, caterer";
    assert.deepEqual(compacted.messages[0], { role: "user", content: "Historical conversation summary:\n" + summary });
  }
  assert.equal(report.rows[0].compacted.status, "stale");
  assert.equal(report.rows[2].compacted.status, "missed");
  const root = await mkdtemp(join(tmpdir(), "summary-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = await writeReport(report, root);
  assert.deepEqual(JSON.parse(await readFile(join(directory, "report.json"), "utf8")), report);
  const markdown = await readFile(join(directory, "report.md"), "utf8");
  assert.match(markdown, /stale — Cedar/);
  assert.match(markdown, /missed — unknown/);
  assert.match(markdown, /6\/8 \(75%\)/);
});

test("oversized baselines skip dispatch and provider errors are excluded from paired recall", async t => {
  const { probes, report } = await mock(t, 2048, "rate");
  assert.equal(report.rows[0].baseline.status, "provider error");
  assert.equal(report.checkpoints[0].paired, 7);
  assert.equal(report.checkpoints[1].paired, 0);
  assert.equal(probes.length, 24);
  for (const row of report.rows.filter(row => row.compactions === 3)) {
    assert.equal(row.baseline.status, "unavailable");
    assert.ok(row.baseline.input + report.outputLimit > 2048);
    assert.ok(row.compacted.answer);
  }
});

test("a truncated probe counts as a miss even when its partial text matches", async t => {
  const { report } = await mock(t, 4096, "length");
  const result = report.rows[1].compacted;
  assert.equal(result.status, "missed");
  assert.equal(result.answer, "12 minutes");
  assert.match(result.error!, /64-token/);
  assert.equal(report.checkpoints[0].paired, 8);
  assert.equal(report.checkpoints[0].compactedCorrect, 5);
  assert.deepEqual(report.failures, []);
});

test("a failed second scenario preserves earlier checkpoints in both reports", async t => {
  const { report } = await mock(t, 4096, "Oslo");
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0].scenario, "Field workshop");
  assert.equal(report.failures[0].failedCompaction, 1);
  assert.match(report.failures[0].error, /503/);
  assert.deepEqual(report.checkpoints.map(checkpoint => checkpoint.paired), [4, 4]);
  const root = await mkdtemp(join(tmpdir(), "partial-summary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = await writeReport(report, root);
  assert.deepEqual(JSON.parse(await readFile(join(directory, "report.json"), "utf8")), report);
  const markdown = await readFile(join(directory, "report.md"), "utf8");
  assert.match(markdown, /Field workshop failed at compaction 1 .*503/);
  assert.match(markdown, /After 3 compactions[\s\S]*stale — Cedar/);
});

test("a failed first compaction leaves the next scenario runnable", async t => {
  const { report } = await mock(t, 4096, "Cedar");
  assert.deepEqual(report.failures.map(failure => failure.scenario), ["Archive migration"]);
  assert.equal(report.rows.length, 8);
  assert.ok(report.rows.every(row => row.scenario === "Field workshop"));
});
