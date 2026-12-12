# LINE Smart Orders (internal development)

This feature is developed on `feature/line-smart-orders` and is not enabled in production.

## Flow
1. LINE webhook signature verification.
2. Store inbound direct-user text events with webhook event ID idempotency.
3. Ask the configured AI provider to match the message against active Supabase products only.
4. Send a reply-message order preview; it is explicitly not a formal order and asks the customer to confirm.
5. Customer confirmation moves the draft to `pending_admin_confirmation`.
6. An authorized admin reviews the draft. Formal order creation and payment/revenue posting are a separate gated step and must not occur automatically.

## Required Edge Function secrets
- `LINE_CHANNEL_SECRET`
- `LINE_CHANNEL_ACCESS_TOKEN`
- `OPENAI_API_KEY`
- Supabase platform secrets: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`
- Optional `LINE_ORDER_AI_MODEL` (defaults to `gpt-4o-mini`)

## Rollout gates
- Apply migration and deploy functions only after internal review.
- Configure the LINE Developers webhook URL to the new webhook endpoint only after test verification.
- Do not replace the existing `line-webhook` function until the new flow passes replay, duplicate-event, ambiguous-product, and non-order-message tests.
- Never create a formal order or count revenue merely because an AI draft or customer confirmation exists. Admin approval and actual payment verification remain required.
