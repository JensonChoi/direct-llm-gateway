# Direct LLM Gateway architecture

The gateway is a single Node.js process. A local client sends text messages to `POST /v1/chat/completions` and chooses an upstream with a model name such as `ollama/llama3.2`. The gateway makes one provider request and returns a single choice as JSON or as a sequence of server-sent events (SSE). Direct clients supply the messages for each request. The browser chat uses same-origin history routes that assemble the conversation from SQLite.

## Process and module boundaries

```mermaid
flowchart LR
    Env["Environment variables"] --> Main
    Client["Local HTTP client"] -->|POST| Server
    Browser["Browser chat"] -->|/api/conversations| Server
    subgraph Gateway["Node.js gateway"]
        Main["main.ts<br/>Build Config and bind listener"] -->|createGateway| Server["server.ts<br/>Read body, manage deadline, write response"]
        Server -->|parseRequest| Protocol["protocol.ts<br/>Validate input and decode SSE frames"]
        Server -->|callProvider, completion, streamChoices| Providers["providers.ts<br/>Route, authenticate and normalize"]
        Server --> History["history.ts<br/>Store exchanges and assemble context"]
        Providers -->|events| Protocol
    end
    History --> DB[(SQLite)]
    Providers -->|Bearer token| OpenAI["OpenAI API"]
    Providers -->|Google API key| Gemini["Gemini API"]
    Providers -->|Keyless HTTP by default| Ollama["Ollama OpenAI-compatible API"]
```

[main.ts](../src/main.ts) binds to `127.0.0.1` on `PORT` (default `3000`). It sets the upstream deadline to 120 seconds. [server.ts](../src/server.ts) accepts configuration and a log function through `createGateway`. This lets the [HTTP tests](../test/gateway.test.ts) exercise the listener against loopback providers.

## Cloud model discovery

Model settings calls same-origin `GET /api/gemini/models` or `GET /api/openai/models`. Each entry in the `models` array contains `id`, nullable `inputTokenLimit` and `outputTokenLimit`, and `compatibility`. These routes share the gateway deadline and disconnect signal, reject redirects, and send only the selected provider’s credentials. They never open SQLite or request a completion.

The [Gemini Models API](https://ai.google.dev/api/models) supplies page tokens. The gateway encodes each token as a query parameter on the configured endpoint, rejects repeated tokens, keeps models advertising `generateContent`, and strips the `models/` prefix. Compatibility is `generateContent`. Token counts are for display only. The [OpenAI Models API](https://developers.openai.com/api/reference/resources/models/methods/list) lacks endpoint capability and limit information. The endpoint defines no pagination parameters. If a compatible server signals more results with `has_more: true`, discovery fails without displaying or caching the partial list. Manual entry remains available. The gateway excludes known incompatible families and marks remaining IDs `unverified` with null limits.

Each gateway caches a complete successful catalog for five minutes per provider, invalidating it when the base URL or key changes. `?refresh=1` bypasses the cache. A request version prevents an older lookup from overwriting a newer refresh. Failed requests leave any unexpired successful entry intact. Browser responses use `no-store`. Errors and logs omit upstream bodies and pagination URLs.

Search runs locally. Switching tabs, providers or chats aborts the pending fetch and the picker ignores late results. Choosing a result saves the same settings as manual entry. The separate comparison dialog continues to offer discovery only for Ollama.

## Ollama model discovery

The same-origin `GET /api/ollama/models` route requests `/api/tags` and `/api/ps` concurrently from the configured Ollama base URL after stripping a trailing `/v1`. These read-only requests use the gateway deadline and disconnect signal. They send no cloud credentials, open no history database, and never invoke generation.

The response is `{ models: [{ name, loaded, contextLength }] }` in installed order. The picker and saved-chat budget prefer exact matches and treat a missing tag as `:latest`. Other tags stay distinct. The picker preserves the installed name for display and generation. If the running-model lookup fails or exceeds 1.5 seconds, `loaded` is `null` for every tag. The allocation is `null` whenever a positive integer context length is unavailable. If inventory fails, Model settings offers a retry and keeps manual entry available.

The browser refreshes on opening Ollama settings and cancels pending discovery when leaving the tab, changing providers or opening another conversation. Selecting a tag uses the same settings save as editing Model ID.

## Browser chat history

The browser stores the selected conversation ID in local storage. Transcripts and model settings live in SQLite, so another browser profile or a gateway on a different port can reopen the same chats when it uses the same database file. The gateway opens the database on the first history request and takes an exclusive lock. The default path is `~/.direct-llm-gateway/history.sqlite`, configurable with `CHAT_HISTORY_DB_PATH`.

| Route | Behavior |
| --- | --- |
| `GET /api/conversations` | List conversations by most recent message activity. |
| `GET /api/conversations/{id}` | Read model settings and exchanges in transcript order. |
| `PATCH /api/conversations/{id}` | Save the provider-prefixed model and optional temperature and Thinking settings. |
| `POST /api/conversations/{id}/exchanges` | Submit `message`, `model`, `exchangeId` and optionally `temperature`, `thinking` and `retryOf`. The first regular send creates the chat. |
| `POST /api/conversations/{id}/branches` | Create an independent snapshot and return the saved conversation with HTTP 201. |
| `GET /api/conversations/{id}/exchanges/{exchange}/context` | Return `{ messages, budget }` for this reply in dispatch order. Older records return `budget: null`. Missing or unrecorded contexts return HTTP 404. |
| `POST /api/conversations/{id}/exchanges/{exchange}/comparisons` | Replay the recorded messages with a fresh `comparisonId` and provider-prefixed `model`. |
| `DELETE /api/conversations/{id}` | Delete the chat and its exchanges in one transaction. Retain its ID to prevent a stale tab from recreating it. |

### Comparison requests

Send same-origin JSON such as `{"comparisonId":"alt-1","model":"ollama/llama3.2"}`. The reservation transaction checks that the conversation is idle, reads the source through the context inspector and snapshots the current temperature and, for Ollama, Thinking. Inspection follows the dispatch record’s summary version and ordered source IDs, even after later compaction or retries. Missing records return HTTP 404 `context_unavailable`. Reusing an ID returns HTTP 409 `duplicate_comparison`. Active comparisons block other generations, branching and deletion in that chat.

The gateway resolves the target’s current window using the same allocation, cap and fallback rules as a saved send. It counts UTF-8 bytes plus eight per message against half the window rounded down. Overflow returns HTTP 422 with `error.code` set to `comparison_too_large` and numeric `error.estimatedInput` and `error.inputBudget` fields. The failed attempt remains visible. No summarization, truncation or generation occurs. Otherwise the stream starts with the `dispatching` event and uses the remaining window as the output limit. The usual provider translation, credentials, deadline, SSE deltas, errors and completion marker apply.

Each exchange in a conversation read includes a `comparisons` array in creation order. Entries contain `id`, `model`, `sampling`, `assistant`, `status`, nullable `error` (code and message) and nullable `budget` (window, source, optional loaded allocation, estimated input, input budget and reply allowance). SQLite stores deltas before delivery. Stop aborts the upstream stream and the browser checks the saved outcome. On restart active rows become interrupted. Only exchanges participate in context assembly, compaction and retry selection. Branches copy comparisons with fresh IDs and remapped exchange references. Deleting an exchange cascades to its comparisons.

### Retry and branch requests

Use same-origin requests with `Content-Type: application/json`. To retry, submit a fresh `exchangeId` and set `retryOf` to the final exchange ID in that chat. The gateway checks the ID, exact message text and status (`failed`, `stopped` or `interrupted`) in the transaction that reserves the new exchange. It uses the chat’s saved model and sampling settings. Each retry stores its predecessor in `exchanges.retry_of` and returns it as `retryOf` when reading the chat. The browser displays one prompt with the latest reply and groups earlier attempts under **Previous attempts**. Those attempts contribute no messages to the new request. Ordinary sends and legacy rows without this link remain separate even when their text matches. A stale or mismatched retry returns HTTP 409. After Stop, the browser reads the saved transcript until the active exchange settles. When an acknowledgement is lost, resubmitting the same request reuses its original IDs so a duplicate can reopen the saved result.

To branch, post a body such as `{"conversationId":"new-chat","exchangeId":"source-turn","mode":"after"}` to the source chat’s `/branches` route. The destination ID must be unused, including by deleted chats.

| Mode | Last exchange copied | Browser action after creation |
| --- | --- | --- |
| `after` | Selected completed exchange | Focus the empty composer. |
| `edit` | Exchange before the selected prompt, if any | Prefill the selected prompt and wait for Send. |
| `retry` | Selected unsuccessful exchange | Submit a separate retry using the last copied exchange ID. |

The branch request itself makes no provider call. One SQLite transaction copies the current settings and the transcript prefix with fresh IDs, including historical models, statuses and partial replies. A checkpoint qualifies when its last covered exchange is inside the prefix, even if a later message triggered summarization. The transaction remaps retry links, sequence boundaries, summary versions and ordered context source IDs while preserving historical budgets. A missing reference rolls back the copy. Neither chat depends on the other for subsequent dispatch, context inspection or deletion.

### Saved exchange dispatch

On submission, the gateway starts a transaction, reserves the active exchange, and records the new user message and model. A duplicate exchange ID or a second send while a reply is active returns HTTP 409. The gateway commits before acknowledging the send with the SSE comment `: saved`. Before dispatch it loads the latest versioned summary and completed exchanges beyond its sequence boundary. Earlier databases acquire the summary and context tables on open.

For each saved send, the model’s configured window or the provider’s fallback (16,384 tokens for OpenAI and Gemini, 4,096 for Ollama) determines the budget. For Ollama the gateway checks `GET /api/ps` for the loaded model’s `context_length`, limited by any explicit per-model cap. Each message costs its UTF-8 byte length plus eight framing tokens in the local estimate. Up to half of the window goes to input and the remainder caps every saved reply, including short chats.

If the messages overflow, the gateway emits a summarizing status event and targets 75% of the input budget. It retains a suffix of whole exchanges and folds the older prefix and prior summary into a replacement. The summarizer receives a separate system instruction and labeled historical data. Each non-streaming batch budgets its instruction, prior output, labeled source chunks and reply. Oversized sources split on UTF-8 character boundaries. The provider caps each summary output at one eighth of the effective window, up to 1,024 tokens. The prompt also requests a compact UTF-8 byte target. A normally finished, nonblank summary may exceed that target if its full text fits the next batch or final generation request, including message framing. All batches and generation share the original deadline and disconnect signal.

The gateway commits a successful replacement and its covered sequence together with the dispatch record in one short transaction. Partial batches stay in memory. Each record refers to a summary version and an ordered list of verbatim source exchange IDs. Its nullable `budget` JSON stores the effective window and its source (including the original loaded allocation when capped), input budget, reply allowance, framed input estimates before compaction and at dispatch, and summary outcome (`none`, `generated`, or `reused`). Inspection reads the saved figures and reconstructs the request from these references and the submitted user message. The summary is a labeled user-role message, including on Gemini. Deleting the conversation removes its summaries and dispatch records. Direct completions bypass this workflow.

The gateway persists each text delta before forwarding it and marks the exchange complete before emitting `[DONE]`. A disconnect stops the exchange. A provider failure leaves a partial reply marked interrupted, or marks the exchange failed if no text arrived. Errors after acknowledgement reach a connected browser as an SSE error payload. When the database next opens, recovery marks any remaining active exchanges interrupted.

## Routing and translation

The server matches the HTTP method and URL exactly, then reads up to 1 MiB before parsing JSON. [protocol.ts](../src/protocol.ts) splits the model at the first slash and validates the provider and nonblank model ID. It requires a nonempty message array, a supported role (`system`, `user`, or `assistant`), and string content for each turn. For direct completions, the optional boolean `stream` defaults to false. Both completion paths accept a finite temperature from 0 through 2. The adapter sends it as `temperature` to OpenAI and Ollama and as `generationConfig.temperature` to Gemini. Omitting it uses the model default.

[providers.ts](../src/providers.ts) constructs credentials scoped to the selected model route and rejects redirects. Only the selected cloud route requires its key.

| Prefix | Upstream destination | Authentication | Request mapping |
| --- | --- | --- | --- |
| `openai/` | `https://api.openai.com/v1/chat/completions` | Bearer token from `OPENAI_API_KEY` | Send the stripped model ID, messages and stream flag. |
| `ollama/` | `OLLAMA_BASE_URL` plus `/chat/completions`. The base defaults to `http://localhost:11434/v1`. | No gateway-supplied key | Same body as OpenAI. |
| `gemini/` | `https://generativelanguage.googleapis.com/v1beta/models/{id}:generateContent` or `:streamGenerateContent?alt=sse` on the same model path | `x-goog-api-key` from `GEMINI_API_KEY` | URL-encode the model ID. Collect leading system messages in `systemInstruction.parts`. Map user and assistant turns to `contents` with roles `user` and `model` and one text part per turn. |

Gemini requires at least one conversation turn and rejects a system message after a conversation turn. On the return path, the adapter reads the first candidate, concatenates text parts in order, skips parts marked as thoughts, and maps `STOP` to `stop` and `MAX_TOKENS` to `length`. A complete Gemini answer requires visible text and a recognized finish reason.

## Direct completion lifecycle

```mermaid
sequenceDiagram
    participant C as Client
    participant S as HTTP server
    participant V as Request validator
    participant A as Provider adapter
    participant U as Selected upstream
    C->>S: POST model, messages and optional stream
    S->>S: Register disconnect handler and read bounded JSON body
    S->>V: parseRequest
    V-->>S: Provider, model ID, messages and stream flag
    S->>S: Start upstream deadline
    S->>A: callProvider with abort signal
    A->>U: POST translated body and route-specific headers
    U-->>A: HTTP response headers
    A-->>S: Response after status check
    alt Buffered completion
        S->>S: Read complete JSON body
        S->>A: completion with parsed payload
        A-->>S: Assistant message and finish reason from first choice or candidate
        S-->>C: HTTP 200 JSON with one choice
    else Streaming completion
        S->>A: Iterate streamChoices over response body
        loop Each emitted choice
            A-->>S: Normalized delta and finish reason
            S-->>C: SSE data event with one choice
        end
        S-->>C: Final DONE event on successful termination
    end
    S->>S: Clear timer, abort remaining upstream work and log outcome
```

## Streaming and cancellation

```mermaid
flowchart TD
    Bytes["Upstream body chunks"] --> Decode["TextDecoderStream preserves split UTF-8 characters"]
    Decode --> Frame["Buffer partial lines, accept LF or CRLF,<br/>join data fields on blank line"]
    Frame --> Route{"Provider"}
    Route -->|OpenAI or Ollama| Choice["Read first choice delta<br/>Keep assistant role, text and finish reason"]
    Route -->|Gemini| Candidate["Read first candidate<br/>Track visible text and terminal finish reason"]
    Choice --> Emit["Write normalized choice as one SSE event"]
    Candidate --> Emit
    Emit --> Capacity{"Write buffer has capacity?"}
    Capacity -->|Yes| Next["Request next choice"]
    Capacity -->|No| Drain["Wait for drain with abort signal"]
    Drain --> Next
    Route -->|OpenAI or Ollama DONE marker| End["End client stream with DONE"]
    Candidate -->|Valid finish followed by clean EOF| End
    Close["Client disconnect or deadline"] --> Abort["Abort upstream fetch and interrupt drain wait"]
```

For direct streams, the server commits HTTP 200 when it has the first choice to emit, or when a stream completes successfully with no choices. This preserves the ability to send a JSON error for an invalid first event. OpenAI and Ollama require an upstream `[DONE]` marker. Gemini requires a recognized finish, some visible text by that finish, and no subsequent data event. An incomplete SSE frame at end of input fails decoding.

## Failure handling and observability

| Condition before response headers are sent | Client HTTP status and error code |
| --- | --- |
| Unknown endpoint or missing conversation | 404 `not_found` |
| Missing branch point | 404 `not_found` |
| Active chat, reused destination or exchange ID, incompatible reply status or stale retry | 409 `conversation_busy`, `duplicate_conversation`, `duplicate_exchange`, `invalid_branch` or `invalid_retry` |
| Unsupported history operation | 405 `method_not_allowed` |
| History storage failure | 500 `storage_failure` |
| Malformed JSON, invalid chat fields or invalid Gemini conversation order | 400 `invalid_request` |
| Unsupported provider prefix | 400 `unknown_provider` |
| Body exceeds 1 MiB | 413 `request_too_large` |
| Selected provider key is unset | 503 `missing_credentials` |
| Gemini reports a blocked prompt or recognized blocking finish reason | 422 `blocked_response` |
| Provider returns HTTP 429 | 429 `rate_limited` |
| Gateway deadline expires or provider returns HTTP 408 or 504 | 504 `timeout` |
| Other unsuccessful provider status, fetch failure or malformed upstream response | 502 `upstream_failure` |

Errors before headers use the JSON envelope `{ "error": { "code": "...", "message": "..." } }`. After streaming headers have been sent, a failure closes the stream without the success marker. A premature client close aborts the upstream operation. The upstream deadline starts after request validation and covers response consumption, including waits for the client's write buffer to drain.

For requests matching the endpoint, the server logs one JSON record with `provider`, the stripped `model`, `elapsed_ms`, and `outcome`. Timing includes body reading. Routing fields remain null if parsing fails. Outcomes include `success`, gateway error codes, and `client_disconnected` when a disconnect leads to an error.

See the [endpoint contract](prompts/001-mvp.md) and [runnable examples](../README.md).
