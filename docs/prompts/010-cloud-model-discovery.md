# Pick an available Gemini or OpenAI model

In **Model settings**, let me search and select models available to my configured Gemini or OpenAI account. Reuse the keyboard-accessible Ollama picker and keep manual Model ID entry available for every provider.

## Discover cloud models

Add same-origin `GET /api/gemini/models` and `GET /api/openai/models` routes. Fetch the selected provider’s catalog using only its server-side credentials. Follow pagination, honor timeouts and cancellation, and never send a generation request to test availability. Cache successful results briefly per provider and credential configuration. **Refresh** should bypass the cache.

For Gemini, filter for `generateContent` support and show advertised input and output token limits when available. Strip the leading `models/` resource prefix before saving the ID. For OpenAI, exclude models known to be incompatible with Chat Completions. Make clear when compatibility is uncertain. Leave unavailable limits blank. Keep the gateway’s context budgets unchanged and show loaded status only for Ollama.

## Search and select models

Let me search by model ID and select an exact match with the keyboard. Show an inline explanation for missing credentials, failed discovery, empty catalogs, or no search results. Ignore stale responses after switching providers or conversations. Save selections through the existing per-chat settings workflow. Preserve my draft, temperature, and any applicable Thinking preference.

## Verification

Use loopback mocks to check pagination, filtering, token limits, credential isolation, cache expiry, refresh, and failure recovery. Verify discovery never triggers generation. In Chromium, exercise keyboard search and selection, manual entry, provider and chat switches during discovery, and persistence after reload. Assert the exact model sent to each provider and check that the Ollama picker still works. Update the README and architecture documentation. Run the tests and type check.
