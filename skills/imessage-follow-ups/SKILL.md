---
name: imessage-follow-ups
description: Find iMessage/SMS conversations where the user texted last and got no reply, then draft polite follow-ups and schedule them with the imessage-connector. Use for "who hasn't gotten back to me", chasing leads or quotes, or nudging people.
---

# Follow-ups that don't annoy people

## Find who owes a reply

1. Call `list_chats` with `limit: 50`.
2. Keep 1:1 chats (`is_group: false`) where the newest message is from the user and is older than the threshold (default: 2 days, ignore anything over 30 days unless asked). Confirm with `read_messages` on each candidate, `limit: 10`.
3. Skip a conversation if:
   - the last message closed the topic ("thanks!", "sounds good", a tapback only), or
   - the other person said they'd get back on a later date that hasn't arrived, or
   - `send_message` would be refused because they opted out.
4. Note `read_at` on the user's last message: "read, no reply" and "not read" call for different nudges.

## Draft the follow-up

- One or two sentences. Reference the specific thing ("the Silverado EV quote"), not "just checking in".
- Give them an easy out or an easy yes: "Still interested, or should I close this out?"
- Use `{{first_name}}` in the text so the connector fills names from Contacts. If someone isn't in Contacts, pass `variables: {"first_name": "…"}` or write the text without it.

## Send

- Show the list (who, last message, days waiting, draft) and get the user's approval.
- Send the approved ones with `send_message`. To land at a good time, pass `send_at`, for example tomorrow at 10:00 in the user's time zone. Use `wait: false` when sending several, then check results with `list_outbox` or `get_send_status`.
- If the connector holds a send for approval (`status: "awaiting_approval"`), tell the user they'll get a text asking them to reply Y with the code.

## Never

- Follow up more than twice without a reply in the same thread.
- Follow up with anyone who said no, asked you to stop, or opted out.
