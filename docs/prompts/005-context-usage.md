# Explain the context budget for a saved reply

When I open **View context sent**, show how much context the selected model had for that reply and why the gateway summarized earlier messages. Let me answer this from the saved chat after the model has unloaded or the gateway configuration has changed.

## Record the decision

Save the effective window, its source, the input budget, and the reply allowance alongside the existing dispatch record. Distinguish a loaded Ollama allocation, a per-model setting, and the default fallback. If a configured cap reduced a loaded allocation, show both values. Reuse the estimates used to make the actual decision, including message framing.

Show the estimated input before compaction and the input actually dispatched, with units. Label estimates clearly. Distinguish reusing an earlier summary from generating a new one for this turn. For replies saved before this feature, keep any recorded messages inspectable and explain that historical budget information is unavailable.

## Verification

Use a temporary database and loopback mocks to exercise a short send, a send that triggers compaction, and a send that reuses a summary. In Chromium, reopen an earlier reply after changing the configured window and restarting the gateway. Verify the original figures and source. Run the tests and type check.
