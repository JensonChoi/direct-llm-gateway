# Compare two models on the same saved context

Add **Try another model** to replies with recorded context. Let me choose a second model and see its answer alongside the original, with both model IDs visible.

## Replay the recorded messages

Use the original dispatch record to reconstruct the exact ordered messages, including the historical summary and the user’s question. Translate those messages for the selected provider using its existing adapter. Check that the recorded input fits the second model’s budget before dispatch. If it is too large, show the estimated input and available budget so I can choose another model.

Keep the comparison attached to its source reply and available after reload. A normal follow-up in the original chat should use its original answer. Support stopping the comparison stream and show provider errors next to the comparison they affect.

## Verification

Compare an older reply after a newer turn has superseded its summary. With loopback mocks, assert the exact replayed messages across providers. Check that selecting a smaller model with insufficient room makes no generation call. In Chromium, verify both answers after reload and inspect the next normal send for context isolation. Run the tests and type check.
