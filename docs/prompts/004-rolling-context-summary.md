# Continue long chats with a rolling summary

Let me continue a saved chat as it approaches the selected model’s context limit. Keep the full transcript available in the browser and in SQLite. When the history grows too large to send verbatim, summarize the oldest completed exchanges and keep the newest exchanges in their original wording. Apply this to browser conversations across Ollama, OpenAI, and Gemini. Direct callers of `POST /v1/chat/completions` continue to supply their own context.

## Decide when to compact

Budget each request for the current provider and model, including message formatting, the new user message, and room for a reply. Account for the configured context size of a local Ollama model. Document how the gateway obtains or estimates token counts and limits, and how to configure a budget when the actual limit is unknown. Recalculate when I switch models. A short chat should make a single provider request with its completed history verbatim.

## Build and reuse the summary

When compaction is needed, use the selected provider and model to fold the previous summary and the next oldest completed exchanges into a bounded replacement summary. Preserve user goals, decisions, constraints, important identifiers, and unresolved questions. Treat quoted messages as conversation data. Keep the summary distinct from system instructions and from ordinary transcript turns.

Send the summary, the recent completed exchanges in order, and the new user message. Keep recent user/assistant pairs intact and retain the new message verbatim. Each completed exchange should appear exactly once, either through the summary or as original messages. Exclude stopped, failed, and interrupted exchanges. Budget the summarization requests themselves, processing older history in batches if needed. If the new message alone exceeds the available input budget, explain that in the UI.

Persist the summary and the last exchange it covers together in SQLite. Reuse them across sends and restarts. Advance that boundary only after a usable summary has been saved. Preserve the existing behavior for cancellation, retries, concurrent sends, and chat deletion. A failed or canceled summary request must leave the previous summary usable and the original transcript intact.

## Make the context visible

Show when the gateway is summarizing. Let me inspect the summary and the verbatim messages used for a reply so I can see what context the model received, even after a later turn updates the summary.

## Verification

Use a temporary database, loopback provider mocks, and a small test budget to trigger compaction predictably. Assert the exact messages for a short chat, the first compaction, reuse after a restart, and a later compaction that extends the summary. Verify that the full transcript is still readable and that the context inspection view matches the captured request. Cover switching to a smaller model, an oversized new message, failed or canceled summarization, and isolation between chats. Document the behavior in the README and architecture guide. Run `npm test` and `npm run typecheck`.
