import { contextConfig, GatewayError, badUpstream, events, invalid, record } from "./protocol.ts";
import type { ChatRequest, Message } from "./protocol.ts";

export type Config = {
  openaiUrl: string; geminiUrl: string; ollamaUrl: string;
  contextLimits?: Record<string, number>;
  historyPath?: string; openaiKey?: string; geminiKey?: string; timeoutMs: number;
};

export function providerConfig(env: NodeJS.ProcessEnv): Config {
  return {
    ...contextConfig(env),
    openaiUrl: "https://api.openai.com/v1",
    geminiUrl: "https://generativelanguage.googleapis.com/v1beta",
    ollamaUrl: (env.OLLAMA_BASE_URL || "http://localhost:11434/v1").replace(/\/+$/, ""),
    openaiKey: env.OPENAI_API_KEY,
    geminiKey: env.GEMINI_API_KEY,
    timeoutMs: 120_000,
  };
}

export type ContextWindow = {
  effectiveWindow: number; source: "loaded" | "per-model" | "default"; loadedAllocation?: number;
};

async function ollamaList(config: Config, path: "tags" | "ps", signal: AbortSignal) {
  const url = config.ollamaUrl.replace(/\/v1$/, "") + "/api/" + path;
  const response = await fetch(url, { signal, redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel();
    badUpstream();
  }
  const { models } = record(await response.json());
  if (!Array.isArray(models)) badUpstream();
  return models.map(item => {
    const { name, model, context_length: length } = record(item);
    const tag = name ?? model;
    if (typeof tag !== "string" || !tag.trim()) badUpstream();
    const contextLength = typeof length === "number" && Number.isSafeInteger(length) && length > 0 ? length : null;
    return { name: tag, contextLength };
  });
}

async function runningModels(config: Config, signal: AbortSignal) {
  try {
    const models = await ollamaList(config, "ps", AbortSignal.any([signal, AbortSignal.timeout(1500)]));
    const running = new Map(models.map(item => [item.name, item.contextLength]));
    // Fill only missing aliases so exact names win, even with an unknown allocation.
    for (const { name, contextLength } of models) {
      const tag = name.lastIndexOf(":");
      if (tag > name.lastIndexOf("/") && !name.endsWith(":latest")) continue;
      const alias = name.endsWith(":latest") ? name.slice(0, tag) : name + ":latest";
      if (!running.has(alias)) running.set(alias, contextLength);
    }
    return running;
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

export async function ollamaModels(config: Config, signal: AbortSignal) {
  const [installed, running] = await Promise.all([
    ollamaList(config, "tags", signal),
    runningModels(config, signal),
  ]);
  return {
    models: installed.map(({ name }) => ({
      name, loaded: running?.has(name) ?? null, contextLength: running?.get(name) ?? null,
    })),
  };
}

export async function contextWindow(chat: ChatRequest, config: Config, signal: AbortSignal): Promise<ContextWindow> {
  const cap = config.contextLimits?.[chat.provider + "/" + chat.id];
  const defaultWindow = chat.provider === "ollama" ? 4096 : 16384;
  const fallback: ContextWindow = cap === undefined
    ? { effectiveWindow: defaultWindow, source: "default" }
    : { effectiveWindow: cap, source: "per-model" };
  if (chat.provider !== "ollama") return fallback;
  const running = await runningModels(config, signal);
  const loadedAllocation = running?.get(chat.id);
  if (!loadedAllocation) return fallback;
  if (cap !== undefined && cap < loadedAllocation) return { ...fallback, loadedAllocation };
  return { effectiveWindow: loadedAllocation, source: "loaded" };
}

export function geminiBody(messages: Message[]) {
  const instructions = [];
  const contents = [];
  for (const { role, content } of messages) {
    if (role === "system") {
      if (contents.length) invalid("Gemini system messages must precede conversation turns.");
      instructions.push({ text: content });
    } else {
      contents.push({ role: role === "assistant" ? "model" : "user", parts: [{ text: content }] });
    }
  }
  if (!contents.length) invalid("Gemini requires a conversation turn.");
  return { contents, ...(instructions.length > 0 && { systemInstruction: { parts: instructions } }) };
}

export function providerHeaders(chat: ChatRequest, config: Config) {
  const headers = new Headers({ "Content-Type": "application/json" });
  const missingKey = (name: string) => new GatewayError(503, "missing_credentials", name + " is unset.");
  if (chat.provider === "gemini") {
    if (!config.geminiKey) throw missingKey("GEMINI_API_KEY");
    headers.set("x-goog-api-key", config.geminiKey);
  } else if (chat.provider === "openai") {
    if (!config.openaiKey) throw missingKey("OPENAI_API_KEY");
    headers.set("Authorization", "Bearer " + config.openaiKey);
  }
  return headers;
}

export async function callProvider(chat: ChatRequest, config: Config, signal: AbortSignal, headers = providerHeaders(chat, config), outputLimit?: number) {
  let url: string;
  let body: unknown;
  const { temperature, thinking } = chat.sampling;
  if (chat.provider === "gemini") {
    const method = chat.stream ? "streamGenerateContent?alt=sse" : "generateContent";
    url = config.geminiUrl + "/models/" + encodeURIComponent(chat.id) + ":" + method;
    body = { ...geminiBody(chat.messages), ...((temperature !== undefined || outputLimit !== undefined) && {
      generationConfig: { temperature, maxOutputTokens: outputLimit },
    }) };
  } else {
    const openai = chat.provider === "openai";
    url = (openai ? config.openaiUrl : config.ollamaUrl) + "/chat/completions";
    body = { model: chat.id, messages: chat.messages, stream: chat.stream, temperature,
      ...(!openai && outputLimit !== undefined && thinking !== undefined && { reasoning_effort: thinking ? "medium" : "none" }),
      ...(openai ? { max_completion_tokens: outputLimit } : { max_tokens: outputLimit }) };
  }
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal, redirect: "error" });
  if (response.status === 429) throw new GatewayError(429, "rate_limited", "Provider quota or rate limit reached.");
  if (response.status === 504 || response.status === 408) throw new GatewayError(504, "timeout", "Provider timed out.");
  if (!response.ok) throw new GatewayError(502, "upstream_failure", "Provider returned HTTP " + response.status + ".");
  return response;
}

function geminiCandidate(value: unknown) {
  const payload = record(value);
  const blocked = () => new GatewayError(422, "blocked_response", "Gemini blocked the response.");
  if (record(payload.promptFeedback).blockReason) throw blocked();
  if (payload.error || !Array.isArray(payload.candidates) || !payload.candidates.length) badUpstream();
  const candidate = record(payload.candidates[0]);
  const status = candidate.finishReason;
  let finish: string | null = null;
  if (status === "STOP") finish = "stop";
  else if (status === "MAX_TOKENS") finish = "length";
  else if (["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"].includes(String(status))) throw blocked();
  else if (status && status !== "FINISH_REASON_UNSPECIFIED") badUpstream();
  const parts = record(candidate.content).parts;
  const text = Array.isArray(parts) ? parts.map(record)
    .filter(part => part.thought !== true && typeof part.text === "string")
    .map(part => part.text).join("") : "";
  return { text, finish };
}

function firstChoice(value: unknown) {
  const { choices, error } = record(value);
  if (error || !Array.isArray(choices) || !choices.length) badUpstream();
  return record(choices[0]);
}

export function completion(chat: ChatRequest, payload: unknown) {
  if (chat.provider === "gemini") {
    const { text, finish } = geminiCandidate(payload);
    if (!finish || !text) badUpstream();
    return { message: { role: "assistant", content: text }, finish_reason: finish };
  }
  const choice = firstChoice(payload);
  const content = record(choice.message).content;
  if (typeof content !== "string" || typeof choice.finish_reason !== "string") badUpstream();
  return { message: { role: "assistant", content }, finish_reason: choice.finish_reason };
}

export async function summarize(chat: ChatRequest, config: Config, signal: AbortSignal,
  messages: Message[], limit: number, headers = providerHeaders(chat, config)) {
  const request = { ...chat, messages, sampling: { thinking: chat.sampling.thinking }, stream: false };
  const result = await callProvider(request, config, signal, headers, limit);
  const choice = completion(request, await result.json());
  if (choice.finish_reason !== "stop") throw new GatewayError(502, "invalid_summary", "The model did not finish the summary. Retry or choose a larger model.");
  return choice.message.content;
}

export async function* streamChoices(chat: ChatRequest, response: Response) {
  let geminiFinished = false;
  let hasText = false;
  for await (const data of events(response)) {
    if (chat.provider !== "gemini" && data === "[DONE]") return;
    const payload: unknown = JSON.parse(data);
    if (chat.provider === "gemini") {
      const { text, finish } = geminiCandidate(payload);
      hasText ||= Boolean(text);
      if (geminiFinished || (finish && !hasText)) badUpstream();
      geminiFinished = Boolean(finish);
      if (text || finish) yield { delta: text ? { content: text } : {}, finish_reason: finish };
    } else {
      const choice = firstChoice(payload);
      if (!choice.delta || typeof choice.delta !== "object") badUpstream();
      const { content, role } = record(choice.delta);
      if (content != null && typeof content !== "string") badUpstream();
      const delta = {
        ...(role === "assistant" && { role }),
        ...(content && { content }),
      };
      if (Object.keys(delta).length || choice.finish_reason) {
        yield { delta, finish_reason: choice.finish_reason ?? null };
      }
    }
  }
  if (!geminiFinished) badUpstream();
}
