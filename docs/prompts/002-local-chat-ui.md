# Build a local chat frontend

Give me a browser-based chat interface for the existing LLM gateway so I can choose a model, ask a question, and send follow-ups without composing curl commands. Read the repository guidelines, README, and [architecture overview](../architecture.md) first. Follow the existing Node.js 24 and npm conventions.

Serve the UI at `GET /` on the gateway’s existing loopback listener. After `npm ci && npm start`, I should be able to open the local URL printed at startup and start chatting. Bundle or serve all UI assets locally. Have the browser call the same-origin `POST /v1/chat/completions` endpoint. Keep provider URLs, API keys, authentication, and Gemini translation in the gateway. Preserve the existing HTTP API and CLI examples.

## Chat workflow

- Provide a selector for Ollama, OpenAI, and Gemini and an editable model ID. Default to Ollama and explain how to find an installed model with `ollama list`. Send the selected prefix and model ID together, preserving IDs such as `gemma4:12b`.
- Show a transcript with clearly identified user and assistant turns, a multiline composer, and Send, Stop, and New chat actions. Support keyboard operation, visible focus, labeled controls, and a narrow browser window.
- Keep the conversation in memory. For a follow-up, send the ordered conversation history with the new user message. New chat clears the transcript and history. Prevent empty submissions and overlapping requests.
- Stream by default. Use fetch to POST the request with `stream: true`, decode SSE incrementally across network reads, and append each available `choices[0].delta.content` to the current assistant turn. Render user and model text safely as text, preserving line breaks.

## Completion, cancellation, and errors

Treat the SSE `[DONE]` marker as successful completion. If the stream closes early, retain the partial reply and visibly mark it incomplete. Stop should abort the active fetch and mark the reply stopped. Keep interrupted replies out of subsequent request history. Ensure late data from an aborted request cannot appear in a new chat.

For an unsuccessful HTTP response, show the gateway’s error message near the affected turn. Distinguish a gateway error from a connection failure and restore the composer so I can correct the model or retry. Keep prompts, replies, and credentials out of logs.

## Verification and handoff

Add offline coverage for the UI’s request construction, follow-up history, incremental display, early stream closure, and Stop behavior. For the incremental case, have a loopback mock send one fragment and wait until the client displays it before releasing the rest. Verify that Stop cancels upstream work and that Ollama remains usable with both cloud keys unset. Exercise the page through its normal startup URL, including one error and recovery.

Update the README with the startup command, browser URL, and steps for a first local Ollama conversation. Run the offline tests and type check, fix failures, and report what was verified with mocks, in the browser, and against any live provider.

## Pull request description

Embed three labeled screenshots directly in the PR description, one each from a live Ollama, OpenAI, and Gemini run through the local UI. For each run, use a non-sensitive prompt and capture the selected provider, model ID, user message, and completed assistant reply. Keep credentials and private data out of view. If a live run is blocked, identify the missing screenshot and the blocker in the PR description. Leave that verification pending until the live screenshot is available.
