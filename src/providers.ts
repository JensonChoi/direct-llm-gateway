import { GatewayError, badUpstream, events, invalid, record } from "./protocol.ts";
import type { ChatRequest, Message } from "./protocol.ts";

export type Config = {
  openaiUrl: string; geminiUrl: string; ollamaUrl: string;
  historyPath?: string; openaiKey?: string; geminiKey?: string; timeoutMs: number;
};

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

export async function callProvider(chat: ChatRequest, config: Config, signal: AbortSignal) {
  let url: string;
  let body: unknown;
  const headers = new Headers({ "Content-Type": "application/json" });
  const missingKey = (name: string) => new GatewayError(503, "missing_credentials", name + " is unset.");
  const { temperature } = chat.sampling;
  if (chat.provider === "gemini") {
    if (!config.geminiKey) throw missingKey("GEMINI_API_KEY");
    headers.set("x-goog-api-key", config.geminiKey);
    const method = chat.stream ? "streamGenerateContent?alt=sse" : "generateContent";
    url = config.geminiUrl + "/models/" + encodeURIComponent(chat.id) + ":" + method;
    body = { ...geminiBody(chat.messages), ...(temperature !== undefined && {
      generationConfig: { temperature },
    }) };
  } else {
    const openai = chat.provider === "openai";
    if (openai) {
      if (!config.openaiKey) throw missingKey("OPENAI_API_KEY");
      headers.set("Authorization", "Bearer " + config.openaiKey);
    }
    url = (openai ? config.openaiUrl : config.ollamaUrl) + "/chat/completions";
    body = { model: chat.id, messages: chat.messages, stream: chat.stream, temperature };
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
