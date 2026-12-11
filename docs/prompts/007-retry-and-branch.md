# Retry a turn or branch a saved chat

Let me retry a failed, stopped, or interrupted turn and start a separate conversation from an earlier point in a transcript. Make it clear which chat will receive the next reply.

## Retry and branch behavior

For the latest unsuccessful turn, offer **Retry** using its original user message and a fresh exchange ID. Keep the earlier attempt and its status visible. Dispatch the new message once with the eligible completed history. If later turns already exist, let me retry from that point in a branch.

Let me branch after a completed reply to continue from it, or from a user message to edit and resend it. Open the branch as a separate saved chat. Include only the history through the chosen point. Use a summary checkpoint only if all exchanges it covers belong to that history. Each chat should remain usable after the other is continued or deleted.

## Verification

In Chromium, stop a reply partway, retry it, and check the exact upstream messages. Branch from a point older than the latest summary, edit the prompt, and verify that later facts and the original answer to the edited prompt stay out of the request. Reopen both chats after a restart and check their transcripts independently. Run the tests and type check.
