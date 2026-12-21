import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { cost, History } from "../src/history.ts";
import { parseModel } from "../src/protocol.ts";
import type { ChatRequest, Message } from "../src/protocol.ts";
import { callProvider, completion, contextWindow, providerConfig, providerHeaders, summarize } from "../src/providers.ts";
import type { Config } from "../src/providers.ts";
import { routineTurn, scenarios } from "./fixtures.ts";
import type { Probe } from "./fixtures.ts";

const outputLimit = 64;
const estimate = (messages: Message[]) => messages.reduce((sum, message) => sum + cost(message.content), 0);

export function score(probe: Probe, answer: string) {
  const value = answer.trim();
  if (probe.kind === "identifier") return value === probe.expected ? "correct" : "missed";
  const normalized = value.toLowerCase().replace(/\s+/g, " ").replace(/[.!?]+$/, "");
  if (probe.stale && normalized === probe.stale.toLowerCase()) return "stale";
  return normalized === probe.expected.toLowerCase() ? "correct" : "missed";
}

type Result = {
  input: number;
  status: ReturnType<typeof score> | "unavailable" | "provider error";
  answer?: string;
  error?: string;
};
type Row = Probe & { scenario: string; compactions: number; baseline: Result; compacted: Result };

function totals(rows: Row[]) {
  const scored = (result: Result) => result.status !== "unavailable" && result.status !== "provider error";
  const paired = rows.filter(row => scored(row.baseline) && scored(row.compacted));
  const baseline = paired.filter(row => row.baseline.status === "correct");
  return {
    paired: paired.length,
    baselineCorrect: baseline.length,
    compactedCorrect: paired.filter(row => row.compacted.status === "correct").length,
    lost: baseline.filter(row => row.compacted.status !== "correct").map(row => row.scenario + " / " + row.kind),
  };
}

export async function evaluate(config: Config, model: string, window = 2048) {
  const route = parseModel(model);
  const sampling = { temperature: 0, ...(route.provider === "ollama" && { thinking: false }) };
  const chat: ChatRequest = { ...route, messages: [], sampling: {}, stream: false };
  providerHeaders(chat, config);
  const deadline = () => AbortSignal.timeout(config.timeoutMs);
  const resolved = await contextWindow(chat, config, deadline());
  if (!Number.isSafeInteger(window) || window < 2048 || window > resolved.effectiveWindow) {
    throw new Error("Use a compaction window between 2048 and the model window (" + resolved.effectiveWindow + ").");
  }
  const rows: Row[] = [];
  const failures: { scenario: string; failedCompaction: number; error: string }[] = [];
  async function ask(probe: Probe, context: Message[]): Promise<Result> {
    const messages: Message[] = [...context, { role: "user", content: probe.question }];
    const input = estimate(messages);
    if (input + outputLimit > resolved.effectiveWindow) {
      return { input, status: "unavailable", error: "Input plus reply allowance exceeds the model window" };
    }
    const request = { ...chat, messages, sampling };
    try {
      const response = await callProvider(request, config, deadline(), undefined, outputLimit);
      const choice = completion(request, await response.json());
      const answer = choice.message.content;
      if (choice.finish_reason === "length") {
        return { input, answer, status: "missed", error: "Reached the " + outputLimit + "-token reply limit" };
      }
      if (choice.finish_reason !== "stop" || !answer.trim()) {
        return { input, answer, status: "provider error", error: "Incomplete response (" + choice.finish_reason + ")" };
      }
      return { input, answer, status: score(probe, answer) };
    } catch (error) {
      return { input, status: "provider error", error: String(error) };
    }
  }

  for (const scenario of scenarios) {
    const history = new History(":memory:");
    const full: Message[] = [];
    let compactions = 0;
    try {
      for (let i = 0; compactions < 3; i++) {
        const [content, reply] = scenario.turns[i] ?? routineTurn(i - scenario.turns.length);
        const user: Message = { role: "user", content };
        const assistant: Message = { role: "assistant", content: reply };
        const id = "turn-" + i;
        history.begin("evaluation", id, { ...chat, messages: [user] });
        const signal = deadline();
        let summarizing = false;
        try {
          await history.prepare("evaluation", id, user, { effectiveWindow: window, source: "per-model" }, signal,
            () => { summarizing = true; }, (messages, limit) => summarize(chat, config, signal, messages, limit));
        } catch (error) {
          if (!summarizing) throw error;
          failures.push({ scenario: scenario.name, failedCompaction: compactions + 1, error: String(error) });
          break;
        }
        history.append({ table: "exchanges", id }, reply);
        history.finish({ table: "exchanges", id }, "completed");
        full.push(user, assistant);
        const saved = history.context("evaluation", id);
        if (saved.budget.summary !== "generated") continue;
        compactions++;
        if (compactions === 2) continue;

        // The first message is the summary. All remaining messages must be routine turns.
        const compacted = [...saved.messages, assistant];
        if (full.length - (compacted.length - 1) < scenario.turns.length * 2) {
          throw new Error("Probe facts remain in the verbatim suffix for " + scenario.name);
        }
        for (const fact of scenario.probes) {
          const question = fact.question + " Return only the answer, without explanation or punctuation at the end.";
          const probe = { ...fact, question };
          rows.push({
            scenario: scenario.name, compactions, ...probe,
            baseline: await ask(probe, full), compacted: await ask(probe, compacted),
          });
        }
      }
    } finally {
      history.close();
    }
  }
  const checkpoints = [1, 3].map(compactions => ({
    compactions, ...totals(rows.filter(row => row.compactions === compactions)),
  }));
  return { model, resolved, window, sampling, outputLimit, checkpoints, rows, failures };
}

type Report = Awaited<ReturnType<typeof evaluate>>;

function markdown(report: Report) {
  const { model, resolved, window, sampling, outputLimit } = report;
  const lines = [
    "# Summary recall for " + model, "",
    "Model window " + resolved.effectiveWindow + " (" + resolved.source + "), compaction window " + window +
      ", probe output limit " + outputLimit + ", probe settings `" + JSON.stringify(sampling) + "`. Summaries use model defaults for temperature and Thinking.", "",
    "Recall counts only probes with two scored answers. Lost facts were correct on the full transcript.", "",
  ];
  if (report.failures.length) {
    lines.push("## Partial results", "");
    for (const failure of report.failures) {
      lines.push("- " + failure.scenario + " failed at compaction " + failure.failedCompaction + " — " + failure.error);
    }
    lines.push("");
  }
  function describe(result: Result) {
    return [result.status, result.answer, result.error].filter(Boolean).join(" — ").replaceAll("|", "\\|").replace(/\s+/g, " ");
  }
  for (const checkpoint of report.checkpoints) {
    const { compactions, paired, baselineCorrect, compactedCorrect, lost } = checkpoint;
    const recall = (count: number) => paired ? count + "/" + paired + " (" + Math.round(count * 100 / paired) + "%)" : "N/A";
    lines.push("## After " + compactions + (compactions === 1 ? " compaction" : " compactions"), "",
      "Full recall " + recall(baselineCorrect) + ". Compacted recall " + recall(compactedCorrect) + ".", "",
      "Lost facts among paired probes — " + (lost.join(", ") || "none") + ".", "",
      "| Scenario | Probe | Expected | Full | Compacted |", "|---|---|---|---|---|");
    for (const row of report.rows.filter(row => row.compactions === compactions)) {
      lines.push(["", row.scenario, row.kind, row.expected, describe(row.baseline), describe(row.compacted), ""].join(" | ").trim());
    }
    lines.push("");
  }
  return lines.join("\n");
}

export async function writeReport(report: Report, root = "reports/summary-quality") {
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, new Date().toISOString().replaceAll(":", "-") + "-"));
  await writeFile(join(directory, "report.json"), JSON.stringify(report, null, 2) + "\n");
  await writeFile(join(directory, "report.md"), markdown(report));
  return directory;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { model: { type: "string" }, window: { type: "string", default: "2048" } } });
  if (!values.model) throw new Error("Specify --model provider/model-id");
  const report = await evaluate(providerConfig(process.env), values.model, Number(values.window));
  console.log("Summary quality reports saved in " + await writeReport(report));
  if (report.failures.length || report.rows.some(row => [row.baseline, row.compacted].some(result => result.status === "provider error"))) {
    process.exitCode = 1;
  }
}
