import { createGateway } from "./server.ts";
import { contextConfig } from "./protocol.ts";

const port = Number(process.env.PORT || 3000);
const server = createGateway({
  ...contextConfig(process.env),
  openaiUrl: "https://api.openai.com/v1",
  geminiUrl: "https://generativelanguage.googleapis.com/v1beta",
  ollamaUrl: (process.env.OLLAMA_BASE_URL || "http://localhost:11434/v1").replace(/\/+$/, ""),
  openaiKey: process.env.OPENAI_API_KEY,
  geminiKey: process.env.GEMINI_API_KEY,
  timeoutMs: 120_000,
});
server.listen(port, "127.0.0.1", () => console.info("Gateway listening on http://127.0.0.1:" + port));
