export class GatewayError extends Error {
  budget?: { estimatedInput: number; inputBudget: number };
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function invalid(message: string): never {
  throw new GatewayError(400, "invalid_request", message);
}

export function badUpstream(): never {
  throw new GatewayError(502, "upstream_failure", "The provider returned an invalid or incomplete response.");
}

export function record(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

type Role = "system" | "user" | "assistant";
export type Message = { role: Role; content: string };

export function parseModel(model: unknown) {
  if (typeof model !== "string") invalid("Expected a provider-prefixed model.");
  const slash = model.indexOf("/");
  const provider = model.slice(0, slash);
  const id = model.slice(slash + 1);
  if (slash <= 0 || !id.trim()) invalid("Expected provider/model-id.");
  if (provider !== "openai" && provider !== "gemini" && provider !== "ollama") {
    throw new GatewayError(400, "unknown_provider", "Choose openai, gemini, or ollama.");
  }
  return { provider: provider as "openai" | "gemini" | "ollama", id };
}

export type Sampling = { temperature?: number; thinking?: boolean };

export function parseSampling(input: unknown): Sampling {
  const { temperature, thinking } = record(input);
  if (temperature !== undefined && (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    invalid("Temperature must be a number between 0 and 2.");
  }
  if (thinking !== undefined && typeof thinking !== "boolean") invalid("Thinking must be a boolean.");
  return { ...(temperature !== undefined && { temperature }), ...(thinking !== undefined && { thinking }) };
}

export function parseRequest(input: unknown) {
  const { model, messages, stream = false } = record(input);
  const route = parseModel(model);
  if (typeof stream !== "boolean") invalid("stream must be a boolean.");
  if (!Array.isArray(messages) || !messages.length) invalid("Expected a non-empty messages array.");
  const turns = messages.map((message): Message => {
    const { role, content } = record(message);
    if (role !== "system" && role !== "user" && role !== "assistant") invalid("Invalid message role.");
    if (typeof content !== "string") invalid("Message content must be text.");
    return { role, content };
  });
  return { ...route, sampling: parseSampling(input), messages: turns, stream };
}
export type ChatRequest = ReturnType<typeof parseRequest>;

// Network reads may split a UTF-8 character, an SSE line, or an entire event.
export async function* events(response: Response) {
  if (!response.body) badUpstream();
  let buffer = "";
  let data: string[] = [];
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, "");
      buffer = buffer.slice(end + 1);
      if (!line) {
        if (data.length) yield data.join("\n");
        data = [];
      } else if (line === "data" || line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
      }
    }
  }
  if (buffer || data.length) badUpstream();
}

export function historyId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(value)) invalid("Invalid history ID.");
  return value;
}

export function historyBranch(input: unknown) {
  const { conversationId, exchangeId, mode } = record(input);
  if (mode !== "after" && mode !== "edit" && mode !== "retry") invalid("Expected after, edit or retry branch mode.");
  return { conversationId: historyId(conversationId), exchangeId: historyId(exchangeId), mode } as const;
}

export function historyComparison(input: unknown) {
  const { comparisonId, model } = record(input);
  return { comparisonId: historyId(comparisonId), target: parseModel(model) };
}

export function historyExchange(input: unknown) {
  const { exchangeId, model, message, retryOf } = record(input);
  if (typeof message !== "string" || !message.trim()) invalid("Expected a non-empty message.");
  return {
    exchangeId: historyId(exchangeId),
    retryOf: retryOf === undefined ? undefined : historyId(retryOf),
    chat: parseRequest({ ...parseSampling(input), model, messages: [{ role: "user", content: message }], stream: true }),
  };
}

export function contextConfig(env: NodeJS.ProcessEnv) {
  function limit(value: unknown, key: string) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      throw new Error(key + " must be a positive integer.");
    }
    return value;
  }
  const parsed = JSON.parse(env.CHAT_CONTEXT_LIMITS ?? "{}");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("CHAT_CONTEXT_LIMITS must be a JSON object keyed by provider/model.");
  }
  const contextLimits: Record<string, number> = {};
  for (const [key, value] of Object.entries(parsed)) {
    parseModel(key);
    contextLimits[key] = limit(value, key);
  }
  return { contextLimits };
}
