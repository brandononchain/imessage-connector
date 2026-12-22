---
name: imessage-inbox-triage
description: Triage the user's iMessage and SMS inbox with the imessage-connector tools. Sorts recent conversations into needs-a-reply, FYI and ignore, then drafts replies for approval. Use when asked to go through texts, catch up on messages, or "what did I miss".
---

# iMessage inbox triage

Goal: tell the user what needs them, fast, and get replies out with as little effort from them as possible.

## Steps

1. **Collect.** Call `list_chats` with `limit: 30`. For each chat whose `last_message_at` is in the window the user cares about (default: the last 24 hours), call `read_messages` with that `chat_id` and `limit: 15`.
2. **Sort each conversation** into one bucket:
   - **Needs a reply:** the last message is from them (`is_from_me: false`) and asks a question, makes a request, or proposes a time.
   - **FYI:** informational, already answered, or only a tapback.
   - **Ignore:** verification codes, delivery notices, marketing, and anything the user has said to skip.
3. **Report** in this order, one line per conversation: who (`contact_name`, or the number), what they want, and how long ago. Put Needs a reply first, then FYI as a short list, and give Ignore as a count only.
4. **Draft replies** for the Needs a reply items in the user's voice: short, plain, no sign-off. Show every draft and send only the ones the user approves, using `send_message` with the same `chat_id`.
5. **Media:** for photos, call `get_attachment` and describe what's in them. For voice notes, call `transcribe_attachment` and include the transcript.

## Rules

- Never send without the user's go-ahead, even when a reply seems obvious.
- Don't mark anything as handled that you haven't shown the user.
- Read receipts: if a message `is_from_me` has `read_at` and no answer came back, mention it under FYI ("read 2h ago, no reply").
- Quote at most one short line from any conversation in the summary; the user can open the thread for more.
- If `list_chats` errors with Full Disk Access, tell the user the connector's Mac needs that permission and stop.
