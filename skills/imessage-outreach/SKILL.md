---
name: imessage-outreach
description: Run compliant, personal text outreach to new contacts through the imessage-connector. Covers consent, opt-outs, pacing, approvals and reply handling. Use for any first-time texting of prospects, customers or leads, or for sending the same message to several people.
---

# Text outreach without burning the number

The user is texting from their personal Apple ID. Apple suspends iMessage for accounts reported as junk, and in the US business texting falls under rules like the TCPA. Protect both.

## Before sending anything

1. **Consent.** Confirm the people on the list gave the user their number or asked to be contacted. If the user can't say, stop and say why. Never text scraped or purchased numbers.
2. **The list.** Normalize numbers and drop duplicates. Call `search_contacts` to pick up names. The connector refuses anyone who opted out, so note how many were skipped.
3. **The message.** Write 1–3 sentences:
   - who the user is and why they're texting ("Hi {{first_name}}, it's Sam from …"),
   - one clear ask,
   - for business texts, a way out: "Reply STOP to opt out."
   - Personalize with `{{first_name}}` and specifics via `variables`. Never send the identical text to many people; vary the opening line.
4. **Show the user** the message and the recipient count, and get an explicit go-ahead before the first send.

## Sending

- Send one `send_message` per person with `wait: false`. The connector spaces out first-time texts (about every 30 seconds), holds them during quiet hours, and caps new recipients per day. Don't try to work around any of these.
- If sends come back `awaiting_approval`, the user approves each one by text. Tell them to expect those texts.
- Track progress with `list_outbox`. Report delivered, sent, failed, scheduled and awaiting counts.

## Replies

- Watch with `wait_for_messages` (filter by `handle` for one person) or read the threads later.
- **STOP, UNSUBSCRIBE, CANCEL, END, QUIT:** the connector records the opt-out automatically. Don't reply unless the user configured a confirmation, and never text that person again.
- **Interested:** hand it to the user with the thread summarized, or draft a reply for approval.
- **Not interested or wrong number:** call `opt_out` for that handle so no one texts them again.

## Hard limits

- No texting outside the quiet-hours window, even if asked to rush.
- No more than two follow-ups to anyone who hasn't replied.
- If failures spike (several `failed` in a row), stop and tell the user; the Apple ID or iPhone relay may be in trouble.
