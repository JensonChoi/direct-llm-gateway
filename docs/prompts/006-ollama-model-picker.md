# Pick an installed Ollama model

In **Model settings**, let me choose an installed Ollama model by its exact tag. Show which models are loaded and their allocated context windows so I can decide which one to use for the next send.

## Discover and select models

Use the gateway’s configured Ollama server to read installed and running models through a same-origin gateway route. Match by model tag so different sizes or versions have separate entries. Opening or refreshing the picker should only read the inventory. Keep manual model entry available for custom endpoints, empty inventories, and connection failures.

Save the selected tag using the existing per-chat model setting. Preserve my draft while I use the picker. Make the list keyboard accessible and let me refresh it after installing or unloading a model.

## Verification

Use loopback mocks with two tags from the same family and only one loaded. Check that the displayed allocation belongs to the correct tag and that a send uses the exact selection. Cover refresh, an empty list, an unreachable server, and restoring the selection after reload. Run the tests and type check.
