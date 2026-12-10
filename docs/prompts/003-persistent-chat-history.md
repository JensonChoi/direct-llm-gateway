# Save and resume local conversations

Extend the existing chat UI so I can close the browser, come back later, and continue a previous conversation from a ChatGPT-style sidebar. Have the gateway persist chat history in a local SQLite file. Expose same-origin HTTP routes for the UI to save, list, and reopen conversations. Preserve the existing POST /v1/chat/completions contract and CLI workflow. Save conversations for clients that explicitly use the history feature.

## Find and resume chats

Use the current Connection sidebar for New chat and the conversation list. Give each conversation a stable ID and a short title derived locally from its first user message. Sort by most recent message activity and highlight the selected chat. Opening a chat restores its transcript in order, including the provider and model that produced each reply. Reloading restores the last selected chat. New chat opens a fresh composer and preserves previous chats. Add the new conversation to the list when the user first sends a message.

Move provider selection, the editable model ID, and the Ollama model hint into a separate Connection tab. Keep the active provider and model visible near the composer so I can tell where my next message will go. Restore each chat’s connection selection when I reopen it. Switching to Connection and back preserves my draft and transcript. Make the history list accessible from a collapsible panel on narrow screens, with labeled controls and keyboard navigation.

## Context and persistence

Build each outgoing request from the selected conversation’s completed exchanges followed by the new user message. Keep chats isolated even if they use the same model. Persist stopped, failed, and incomplete turns with their visible status, and exclude those exchanges from future model context. If I open another chat or start a new one during streaming, cancel the old request and keep its partial reply in its original conversation. Late chunks must never land in the newly selected chat. On reload, treat an unfinished turn as interrupted.

Store conversation metadata, ordered turns, turn status, and per-chat provider/model selections in SQLite. Create the database and schema on first use, choose a stable default file location, and allow the path to be overridden for tests and local configuration. Keep database files outside version control. Write related changes transactionally so an interrupted save leaves the transcript consistent. Keep API keys on the server and chat content out of logs. Handle storage failures visibly so the user can tell when a chat has not been saved. Browsers connecting to the same gateway database share the conversation list. Clearing browser data or changing the listening port must preserve saved chats. Keep the last selected chat specific to each browser so navigating in one browser does not change another browser’s view.

## Verification

Add offline browser tests with loopback provider mocks and a temporary SQLite file. Create two chats, reload, and verify the selected chat is restored. Restart the gateway on another port using the same file, open it in a fresh browser profile, reopen the older chat, and send a follow-up. Assert the exact messages received by the mock so the test proves that the other chat’s content was excluded. Cover ordering, selection restoration, switching chats midstream, and the Connection tab at desktop and mobile widths. Update the README with the database location, how to override it, and how to find and resume a chat from another browser. Run the tests and type check and report the results.
