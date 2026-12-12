# Runbook: Stripe billing (ADR-027)

**Status (2026-09-10): code complete, deployed to dev, verified end to end in test mode, and
fail-closed. Prod requires a Stripe account opened by a human and a reviewed production legal identity.** Until
a stage's SSM billing parameters exist, every money route answers 503, the entitlement read reports
`billing: null`, and the app shows its labelled no-payment preview (dev) or "not available" (prod).

| Piece                             | Where                                                           |
| --------------------------------- | --------------------------------------------------------------- |
| Hosted Checkout and portal routes | `packages/cloud-fns/src/app-api/handler.ts` (`/billing/*`)      |
| Webhook Lambda (only paid writer) | `packages/cloud-fns/src/billing/webhook.ts`, `infra/app-api`    |
| Runtime config and secrets loader | `packages/cloud-fns/src/billing/runtime.ts` (SSM, cached 5 min) |
| Entitlement write rules           | `packages/cloud-fns/src/billing/entitlements.ts`                |
| Web client (web build only)       | `apps/gm-react/src/cloud/billing.ts`, `screens/Upgrade.tsx`     |
| One-shot Stripe + SSM setup       | `pnpm billing:bootstrap -- --stage <dev\|prod>`                 |
| Dev end-to-end proof              | `pnpm billing:verify` (`infra/verify-billing.sh`)               |

Cost: Stripe has no monthly fee and test mode is free; live charges 2.9% + 30¢ per successful card
payment (Canadian account). AWS adds $0 idle: one pay-per-request Lambda, one log group, three SSM
parameters, and in prod one alarm.

## 1. Open the Stripe account (human, ~15 minutes)

1. Register at `https://dashboard.stripe.com/register`; the account starts in test mode.
2. **Activate** (business type, legal name and address, website `https://lamplight.click`, product
   description, bank account, statement descriptor `LAMPLIGHT`).
3. Settings → Customer emails: turn on successful-payment and refund receipts. Settings →
   Subscriptions: keep Smart Retries on and cancel after the final failed retry.
4. **Decide tax handling before going live.** The account defaults to Stripe **Managed Payments**
   (Stripe is the merchant of record and remits tax for a higher fee); it refuses any Checkout line
   whose product has no tax code, which is why the bootstrap sets `txcd_10103001` on both products.
   Alternatives: turn it off and enable Stripe Tax (you remit; the code would need
   `automatic_tax: { enabled: true }` in `createCheckoutSession`), or handle tax yourself. Test mode
   works with any of these.
5. Developers → API keys: copy the secret key. It is used once, by the bootstrap, from your shell.
   Never write it into the repo; `pnpm security:secrets` blocks live keys and webhook secrets.

Launch prerequisite: the privacy policy and terms pages exist at `/#/legal/privacy` and
`/#/legal/terms`. In `apps/gm-react/src/screens/legal/legalContent.ts`, replace
`PROD_IDENTITY`'s `DEV_IDENTITY` value with a complete reviewed object containing `entityName`,
`mailingAddress`, `contactEmail`, `governingLaw`, `effectiveDate`, and `cloudRetention`.
These are public legal details, not secrets. Leave `DEV_IDENTITY` unchanged: dev keeps the
original six bracketed placeholders and its component tests enforce that checklist.
`LEGAL_IDENTITY` selects the production override only when `VITE_CLOUD_STAGE=prod`.
Until that override is supplied, production deliberately retains placeholders and fails the gate.

Build and check locally before tagging:

```sh
VITE_CLOUD_STAGE=prod pnpm build
pnpm check:legal-placeholders
```

The check scans emitted web assets (including nested chunks) for any `[LEGAL …]` token and
all five other legacy tokens. Missing or incomplete build output also fails. An optional
positional directory checks an alternate build: `pnpm check:legal-placeholders /path/to/dist`.
Ordinary dev builds do not run this production-only check. The promotion workflow sets the
production stage and checks the preflight bundle before the deploy job can start, then checks
the rebuilt production web app again before uploading assets. A rollback release must also
include the guard script and resolved identity; older tags fail closed.

## 2. Bootstrap a stage (idempotent)

```sh
STRIPE_SECRET_KEY=sk_test_… pnpm billing:bootstrap -- --stage dev --dry-run
STRIPE_SECRET_KEY=sk_test_… pnpm billing:bootstrap -- --stage dev
STRIPE_SECRET_KEY=sk_live_… pnpm billing:bootstrap -- --stage prod \
  --privacy-url https://lamplight.click/#/legal/privacy --terms-url https://lamplight.click/#/legal/terms
```

The script creates only what is missing (two products, four prices by `lookup_key`, a portal
configuration, a webhook endpoint for `<app-api-url>/billing/webhook` subscribed to the seven
events the webhook handles: `checkout.session.completed`, `customer.subscription.created`,
`.updated`, `.deleted`, `charge.refunded`, `charge.dispute.created` and
`charge.dispute.funds_withdrawn`) and writes three SSM
parameters under `/dndtools/<stage>/billing/`: `stripe-secret-key` (SecureString),
`stripe-webhook-secret` (SecureString), and `config` (`{version, livemode, prices, portalConfigurationId}`).
The Lambdas re-read them within five minutes; no redeploy. An existing endpoint whose event list
is missing events is updated in place, keeping its signing secret, so re-running the bootstrap after
a release that handles a new event (as this one does for refunds and disputes) is all a stage needs.
A key whose mode disagrees with the stage
is refused by the script and by the runtime loader. Prices are immutable in Stripe; edit the
catalogue in the script and run with `--rotate-prices`.

## 3. Verify

`pnpm billing:verify` (dev, test mode, ~2 minutes) mints a throwaway Cognito user and proves:
billing configured → Checkout URL on `checkout.stripe.com` → portal URL on `billing.stripe.com` →
forged webhooks rejected → a real test subscription lands as Lantern via the webhook → cancelling
lands as Hearth → `DELETE /account` deletes the Stripe customer. The refund and dispute paths are
covered by the contract tests in `packages/cloud-fns/src/billing/billing.test.ts`; to see one live in
test mode, subscribe in the dev web app and fully refund that charge in the Dashboard: the plan
drops to Hearth and the subscription shows as canceled. Then click through once in the dev
web app with card `4242 4242 4242 4242`: the return to `/#/upgrade?checkout=success` confirms
within seconds and Settings › Subscription shows the renewal date and Manage billing.

Prod smoke test, once: subscribe yourself with a real card, confirm, then fully refund the charge
from the Dashboard. The plan should drop to Hearth within seconds and the subscription should show
as canceled (Stripe keeps its fee on refunds).

## 4. Go live

1. Promote a tag that includes this work through `promote-production.yml`; the routes are inert
   without parameters, so order relative to the bootstrap does not matter.
2. Run the prod bootstrap with the live key and the legal URLs.
3. In the Dashboard (live) → Developers → Webhooks, confirm the endpoint is enabled, lists the
   seven events in § 2, and returns 200.
4. Run the prod smoke test.

## 5. Operating it

- **Alarm `dndtools-prod-app-api-BillingWebhookErrorsAlarm`** (prod only) fires when the webhook
  fails to apply an event; Stripe retries for up to three days, so a fix inside that window heals
  itself. Expected causes: a subscription created by hand without `metadata.cognito_sub`, or a
  granting subscription on a price missing from `config` (re-run the bootstrap).
- A 400 on the Dashboard's webhook deliveries means the SSM webhook secret no longer matches;
  re-run the bootstrap, which recreates the endpoint and writes the new secret.
- Refunds, disputes, invoices, and tax live in the Dashboard; entitlements follow the subscription,
  and money coming back ends the subscription it paid for (`billing/reversals.ts`):
  - A **full refund of the current period's invoice** (the latest invoice, or a proration invoice
    from inside the current period) cancels the subscription immediately, with no proration credit
    and no final invoice, and the plan drops to Hearth within seconds.
  - A **partial refund** keeps the plan (treat it as a goodwill credit). So does refunding an
    **earlier period's** invoice: the period paid for since stays paid. To end the plan in either
    case, cancel the subscription in the Dashboard as well.
  - A **dispute** (chargeback) on any of the subscription's charges cancels it when the dispute
    opens. An inquiry (`warning_…` status, no money moved) ends nothing, and a dispute you later
    win does not bring the plan back; the customer subscribes again if they want it.
  - The webhook re-reads the charge, dispute, invoice and subscription from Stripe and skips the
    cancel when the subscription has already ended, so a refund issued with "cancel subscription"
    ticked, a redelivery, or the dispute's `funds_withdrawn` follow-up cancel nothing twice.
  - A restricted runtime key (if you move to one) needs read on charges, disputes and invoices and
    write on subscriptions for this to work.
- Rotate the API key by rolling it in the Dashboard and re-running the bootstrap.
- Turn billing off by deleting the three SSM parameters; every route fails closed within five
  minutes. Existing paid rows stay until you cancel their subscriptions (re-enable the webhook first
  or set rows to `hearth` by hand).

## 6. How the entitlement is protected

The client can never grant itself a paid plan: `POST /account/entitlements` refuses paid plans on
prod and refuses to touch a row bound to an active subscription. Only the webhook writes paid rows;
it verifies the signature over the raw body, refuses events whose `livemode` disagrees with the
stage, and re-reads the subscription from Stripe rather than trusting the payload. An older Stripe
read never overwrites a newer one (`billingSyncedAt`), and an ended subscription downgrades only the
account it is bound to. `DELETE /account` deletes the Stripe customer first and fails closed if
billing is unreachable. The web client navigates only to `https://*.stripe.com`; desktop informs
("Subscribe at lamplight.click") and links nowhere. The Android (Google Play) build is
consumption-only: it shows the account's plan and its status read-only, with no prices, no plan
cards, no Plans & cloud screen (`/upgrade` redirects to Settings → Subscription) and no wording that
points to another place to buy (`billingShowsPlanOffers` in `apps/gm-react/src/cloud/billing.ts`).
A web subscription still works there through the shared account.

## 7. Cloud copy after a plan ends (RC-CLD-2.9)

The Terms promise that the encrypted cloud copy of a vault is kept for 30 days after a paid plan
ends and then deleted, unless the account subscribes again or is deleted first. The account, its
login and every local vault stay. The number is `CLOUD_RETENTION_DAYS` in
`packages/core/src/sync/cloud-retention.ts`; the Terms print it from there, so changing it changes
the Terms (move `effectiveDate` with it).

| Piece                                   | Where                                                               |
| --------------------------------------- | ------------------------------------------------------------------- |
| Lapse recorded on the entitlement write | `packages/cloud-fns/src/billing/lapse.ts` (webhook and dev preview) |
| Daily sweep Lambda                      | `packages/cloud-fns/src/billing/lapse-sweep.ts`, `infra/sync-api`   |
| Physical purge (shared with deletion)   | `packages/cloud-fns/src/sync/vault-purge.ts`                        |
| Date shown in Settings › Subscription   | `cloudDeletionAt` on the entitlement read's `billing`               |
| Logs                                    | CloudWatch `/dndtools/<stage>/lambda/lapse-sweep`                   |
| Alarm (prod)                            | `dndtools-prod-sync-api-LapseSweepErrorsAlarm…` → the alerts topic  |

How it works: when an entitlement row stops granting a paid plan, it gets `cloudLapsedAt` (Stripe's
`ended_at`, or now) and a record in the app table's `cloud-lapse` partition. Resubscribing clears
both. Once a day (09:17 UTC) the sweep reads the records at least 30 days old, re-reads each
account's entitlement row, and deletes the primary vault's index rows and every S3 version only if
the row is still on the free plan, not deleted, and names the same lapse time. Accounts that never
paid have no record and are never read.

Deletion of a vault begins in one step that cannot race a resubscription: the sweep first fences the
vault (backup writes refused), then a single DynamoDB transaction re-checks the entitlement row and
marks the fence `deletionStartedAt`. If the customer subscribed again before that transaction, the
purge is called off, the fence is lifted and nothing is deleted. Once deletion has begun it is
always finished, so a half-deleted copy is never reopened; the account then syncs into an empty
vault from its local vaults. Each fenced vault also has an in-flight record in the sync table
(`cloud-lapse-purges` partition), and every run resolves those first: it resumes a purge that is
still due, and for an account that subscribed again (or lapsed again later, or was deleted) it lifts
a fence on which deletion had not begun, or finishes one that had. An account deletion's own fence
is never touched.

**Modes** (`LapsePurgeMode` on the sync-api stack):

| Mode      | What happens                                                      | Default for |
| --------- | ----------------------------------------------------------------- | ----------- |
| `off`     | Schedule disabled; an invocation does nothing at all              | prod        |
| `dry-run` | Runs daily, logs `lapse sweep WOULD delete…` for each due account | dev         |
| `enforce` | Deletes                                                           | none        |

`infra/deploy.sh` resolves the mode from `DNDTOOLS_LAPSE_PURGE_MODE`, then the SSM parameter
`/dndtools/<stage>/sync/lapse-purge-mode`, then the stage default above, and prints the result. A
merge to main therefore runs dev as a dry run, and production stays off until you set it.

**Turn it on for production** (before taking money, since the Terms already promise it):

1. Let it run as a dry run first, for at least a day:
   ```sh
   aws ssm put-parameter --name /dndtools/prod/sync/lapse-purge-mode --type String \
     --value dry-run --overwrite --region ca-central-1 --profile dndtools-prod
   ```
   Then promote (or redeploy sync-api), and read the `lapse sweep finished` summary in the log
   group. With no lapsed accounts yet it reports `due: 0`.
2. Switch to deleting: same command with `--value enforce`, then promote again. To try it by hand
   without deleting, invoke the function with the payload `{"dryRun": true}`; that is always
   read-only, whatever the mode.
3. To stop it: set the parameter to `off` and redeploy, or run `DNDTOOLS_LAPSE_PURGE_MODE=off
infra/deploy.sh sync-api prod`.

**Safety limits.** More than `LapsePurgeMaxAccountsPerRun` (default 25) accounts due on one day
makes an enforcing run delete nothing and fail, which fires the alarm: check for a mass downgrade
(for example a wrong price config) before raising the parameter. Each purge stops with a minute of
the five-minute budget to spare and resumes the next day, with writes to that vault refused in
between. If the customer subscribes again during that pause, the next run finishes the purge and
lifts the fence, so a newly paid account's backups can be refused for up to a day while the sweep
enforces. Switching the mode to `off` or `dry-run` with a purge in flight leaves its fence in place
until the sweep enforces again. A vault whose account is being deleted is left to the
account-deletion flow. The sweep's role can read entitlement rows and lapse records, check a
condition on an entitlement row, and delete lapse records, and nothing else in the app table, so it
can never change a plan.

Cost: one scheduled Lambda run a day and, in prod, one more alarm ($0.10/month past the free ten).

Related: [ADR-027](../adr/027-stripe-web-billing-and-entitlement-write-path.md), `infra/README.md`
§ Stripe billing parameters.
