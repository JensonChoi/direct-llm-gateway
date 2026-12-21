# Direct LLM gateway

Send text conversations to OpenAI, Google Gemini, or local Ollama through one HTTP endpoint. The prefix in `model` selects the provider. The gateway binds to `127.0.0.1:3000` and sends each request directly to the selected provider.

This project is inspired by OpenRouter’s approach to accessing multiple LLM providers through a single API.

## Start

Use Node.js 24 or newer and npm. For a cloud route, copy `.env.example` to `.env` and fill in its API key, or export the key in your shell. Ollama requires only a running local Ollama server and an installed chat model.

```sh
npm ci && npm start
```

Open the printed URL (default `http://127.0.0.1:3000/`) for the chat interface. On the **Model settings** tab, choose Ollama, Gemini or OpenAI. Search model IDs by typing part of a name. Exact matches appear first, regardless of case. Click a result or use the arrow keys in the search field and press Enter to select it. You can also type a **Model ID** if you use a custom endpoint or discovery fails. Return to **Chat** to send a message. Replies stream into the transcript. **Stop** keeps the partial reply, and **New chat** opens an empty composer. Only completed exchanges from the selected chat are sent as context.

Cloud discovery uses the selected provider’s configured API key. The gateway caches each catalog for five minutes. **Refresh** requests a fresh copy. Gemini lists models that advertise `generateContent` and shows input and output token limits when available. These figures do not change the chat context budget. OpenAI discovery filters out known incompatible models, but the list cannot confirm Chat Completions support. A listed model can still reject a request. Browsing or selecting models never sends a prompt.

Opening Ollama settings or choosing **Refresh** checks which models are installed and loaded. Loaded models show their allocated context in tokens when available. **Status unknown** means Ollama did not return running-model information. Checking the list and choosing a tag never load a model or generate a reply. Changing the tag keeps your draft, temperature, and Thinking preference. Existing chats save the selection immediately. New chats save it on the first send.

Set **Temperature** between 0 and 2 to adjust how predictable the output is. Lower values favor likely wording and higher values encourage variety. A blank field uses the model default. Each conversation saves its own temperature. Direct requests accept an optional top-level field such as `"temperature": 0.2`. Some models restrict custom temperatures.

## Save and resume chats

The gateway creates `~/.direct-llm-gateway/history.sqlite` the first time a browser uses history. Set `CHAT_HISTORY_DB_PATH` in your environment or `.env` to choose a different file. Run one gateway per database file. Direct requests to `POST /v1/chat/completions` do not open the database or save messages.

To permanently remove a saved conversation and its messages, open it, choose **Delete chat**, and confirm.

Reload to resume the last chat selected in that browser. To resume from a fresh browser profile or after restarting on another port, open the gateway URL and choose a title in the sidebar. On narrow screens, open **Chat history** first. The SQLite file holds the shared transcripts and per-chat model settings. Each browser origin remembers its own selection.

### Retry or branch a chat

- **Retry** resends the last message if its reply failed, stopped, or was interrupted. The new reply replaces the old one under the same prompt. Expand **Previous attempts** to inspect earlier statuses, partial text, and saved context. The model receives the prompt once with eligible completed history.
- **Retry in branch** opens a copy through an older unsuccessful reply and immediately retries it there.
- **Branch from here** opens a copy through the selected completed reply.
- **Edit in branch** copies the history before the selected user message. Edit the prefilled message and choose **Send** when ready. Editing the first message starts with an empty transcript.

The highlighted chat receives the next reply. A branch appears as **Branch · Original title** and starts with the current model, Temperature, and Thinking settings. You can continue, change settings, or delete either chat independently. **View context sent** stays available for copied replies that had a saved dispatch record.

See the [saved chat API](docs/architecture.md#retry-and-branch-requests) for the request fields and branch modes.

### Compare model replies

Once a reply ends, choose **Try another model** if **View context sent** is available. This also works for failed, stopped and interrupted replies under **Previous attempts** or in the main chat. Only the recorded input is needed, so a partial answer stays out of the replay. Pick a provider and enter a model ID or select an installed Ollama model. **Compare** sends the exact recorded messages to that provider, including any historical summary. Check the context before sending local chat content to a cloud provider.

The new answer streams beside the original, or below it on a narrow screen. **Stop** saves the partial answer. The newest comparison appears first. Use **Saved comparisons** to revisit others. If the recorded input is too large, the panel shows its estimated size and the target’s input budget. Choose **Try another model** again to select a larger window. The gateway rejects oversized input before generation because shortening or summarizing it would give the second model a different prompt.

Comparisons use the chat’s latest saved Temperature and, for Ollama, Thinking. These can differ from the original settings if you changed them on a later turn. They leave the composer draft and chat settings alone. Follow-ups and summaries use the original conversation. A branch gets independent copies of comparisons for the replies it retains. See the [comparison API](docs/architecture.md#comparison-requests).

### Context limits for saved chats

The gateway keeps the full transcript in SQLite. When a request would exceed the selected model’s input budget, the browser shows **Summarizing earlier messages…** while that same model summarizes the oldest completed exchanges. The next reply uses the saved summary, recent pairs in their original wording, and your new message. Expand **View context sent** under a reply to see its ordered messages, effective window and source, input budget, and reply allowance. The estimated input before compaction and at dispatch shows why the gateway generated or reused a summary. These figures stay available after a model unloads, settings change, or the gateway restarts. Older dispatch records still show their messages with a notice that historical budget information is unavailable.

Set `CHAT_CONTEXT_LIMITS` in `.env` to a JSON object of provider-prefixed model IDs and positive integer context windows, for example `CHAT_CONTEXT_LIMITS='{"ollama/llama3.2":8192,"openai/gpt-5.4-mini":32768}'`. Choose values that fit your deployment. The built-in window is 16,384 tokens for OpenAI and Gemini and 4,096 for Ollama. Older `.env` files can remove `CHAT_CONTEXT_DEFAULT`. Use `CHAT_CONTEXT_LIMITS` for any model that needs a different window. The gateway estimates one token per UTF-8 byte plus eight per message and reserves half of the window for the reply. A 16,384-token window allows 8,192 estimated input tokens and up to 8,192 output tokens. A switch of model recalculates the budget on the next send. If a message alone is too large, shorten it or select a larger window.

For saved Ollama chats, set **Thinking** in **Model settings** to **Model default**, **Enabled**, or **Disabled**. The choice is saved with the conversation and applies to replies and summarization. For models with an on/off control, **Enabled** turns thinking on and **Disabled** turns it off. Models with named effort levels use Ollama’s mapping. If Qwen 3.5 spends its entire reply allowance on thinking, select **Disabled** to get visible output.

For Ollama, the gateway queries the running model’s allocated context and applies any smaller per-model cap. For an unloaded model or an unavailable lookup, set its entry to the allocation you configured in Ollama’s settings or with `OLLAMA_CONTEXT_LENGTH` when starting Ollama. Check the loaded allocation with `ollama ps`. The gateway setting controls its request budget and does not allocate Ollama memory. [Ollama context length](https://docs.ollama.com/context-length)

## Evaluate summary quality

Run an opt-in evaluation against an installed Ollama model or a configured cloud route. This command reads `.env`, sends synthetic data to the selected provider and may incur usage charges. It needs no running gateway and uses a separate in-memory SQLite database for each scenario.

```sh
npm run eval:summary -- --model ollama/qwen3.5:4b
```

The runner replays the [archive and workshop conversations](eval/fixtures.ts) through the saved-chat history code. Fixed replies and routine editing turns push the facts out of recent history. After **one and three saved compactions**, the runner checks that all fact-bearing turns have left the verbatim suffix. A single compaction may take several summary calls. The number of routine turns needed depends on summary length.

For each question, the same model sees the full transcript and the saved summary plus recent turns in separate requests. Probe answers never enter history. Both requests use temperature zero, a 64-token reply limit and disabled Thinking on Ollama. Only probes disable Thinking. Summaries use the model defaults for temperature and Thinking, as in a saved chat with no overrides. Live results can vary. Use `--window 4096` to increase the compaction window from 2,048. The runner resolves the model window separately at startup using the [saved-chat limits](#context-limits-for-saved-chats). A probe whose estimated input plus 64 exceeds that window is marked unavailable and skipped.

Open `reports/summary-quality/<run-id>/report.md` for paired recall and lost facts or `report.json` for individual questions, answers, input estimates and settings. Each checkpoint scores up to eight pairs. A lost fact had a correct baseline and an incorrect compacted answer. Provider errors and unavailable answers exclude the pair from both recall denominators. A probe cut off at the 64-token limit counts as a miss and the report includes its partial answer. If summarization fails, the runner records the scenario and failed compaction, keeps completed checkpoints and continues with the next scenario. Probe provider errors and failed compactions set a nonzero exit code after both reports are written.

Identifiers must match exactly after trimming surrounding whitespace. Other answers ignore case, repeated whitespace and trailing periods, question marks or exclamation marks. An exact normalized match to a superseded decision counts as stale and incorrect. Any other mismatch counts as missed, including paraphrases and answers that give both decisions. Review the raw answers when interpreting scores. `npm test` uses loopback mocks and has no live quality threshold.

## Try a request

**Ollama, streaming.** Run `ollama list` and substitute an installed model if needed. The default upstream is `http://localhost:11434/v1`. Override it with `OLLAMA_BASE_URL`.

```sh
curl -N http://127.0.0.1:3000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"ollama/gemma4:12b","messages":[{"role":"user","content":"Say hello in one sentence."}],"stream":true}'
```

**OpenAI.** Set `OPENAI_API_KEY` before starting the gateway. Set `OPENAI_MODEL` to the model ID you want to use.

```sh
OPENAI_MODEL=gpt-5.4-mini
curl http://127.0.0.1:3000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d "{\"model\":\"openai/${OPENAI_MODEL}\",\"messages\":[{\"role\":\"user\",\"content\":\"Say hello in one sentence.\"}]}"
```

**Gemini.** Set `GEMINI_API_KEY` before startup. Google lists standard input and output for the example model as free-tier eligible. Change the shell variable to try another text model. [Google Gemini API pricing](https://aistudio.google.com/docs/pricing#gemini-3.5-flash-lite)

```sh
GEMINI_MODEL=gemini-3.5-flash-lite
curl http://127.0.0.1:3000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d "{\"model\":\"gemini/${GEMINI_MODEL}\",\"messages\":[{\"role\":\"user\",\"content\":\"Say hello in one sentence.\"}]}"
```

Ordinary responses contain `choices[0].message.content`. With `stream: true`, read SSE events and append each `choices[0].delta.content` when present. A successful stream ends with `data: [DONE]`. Treat a stream that closes before this marker as incomplete.

## Follow the implementation

Start with request validation and SSE decoding in `src/protocol.ts`. Follow the selected route into `src/providers.ts` to see provider-specific authentication, Gemini message translation, and finish reasons. The HTTP handler in `src/server.ts` connects client disconnects and the two-minute request timeout to upstream cancellation. For the history routes, SQLite transactions, and stream recovery, see the [architecture guide](docs/architecture.md).

Install the browser test runtime once with `npx playwright install chromium`. Run `npm test` for offline HTTP tests against loopback mock providers, and `npm run typecheck` for the strict TypeScript check. The streaming test makes the mock wait until the client reads its first event before sending the second.

## CI and releases

GitHub Actions installs the locked dependencies, type-checks, and runs the offline tests on Node.js 24 for branch pushes and pull requests into `main`.

To publish a source release, push a version tag such as `v0.1.0` on a commit in `main`. After the checks pass, the workflow creates a GitHub release with generated notes and downloadable source archives.

## License

This project is licensed under the [MIT License](LICENSE).
