# Runbook: AI response reports

Google Play's AI-generated content policy asks apps with generative AI to let people report
offensive output without leaving the app. Each assistant response in Settings > AI & tools has a
**Report** button. This runbook covers where those reports go and how to read them.

## What the app does

| Situation                                                                    | What happens                                                                                                                           |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Signed in to a Lamplight account and online                                  | The report is sent from inside the app to `POST /ai-reports` on the app API, and also saved on the device.                             |
| Signed out, offline, a build without the account service, or the send failed | The dialog shows an email draft to the support address (open in the mail app, or copy on desktop), and saves the report on the device. |
| The email path in a dev build with a placeholder support address             | The report is only saved on the device.                                                                                                |

The device keeps the newest 50 reports in its preferences (`dndtools.ai.output-reports`).

## What a sent report contains

Validated on both ends by `parseAiOutputReport` in `packages/core/src/diagnostics/ai-output-report.ts`:

| Field                    | Content                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------- |
| `feature`                | Which AI feature produced the response. Today only `assistant`.                       |
| `reason`                 | One of `offensive`, `sexual`, `harmful`, `other`.                                     |
| `note`                   | What the DM typed, up to 500 characters. Omitted when empty.                          |
| `text`                   | The reported response, cut to 1,500 characters (`truncated: "true"` when it was cut). |
| `provider`               | The AI provider's name (for example `anthropic`), when known. Never a key.            |
| `model`                  | The model's name, when known.                                                         |
| `appVersion`             | The app version, for example `0.4.7`.                                                 |
| `platform`               | `web`, `desktop`, `android` or `ios`.                                                 |
| `reportId`, `receivedAt` | Added by the server.                                                                  |

Not stored: the account's Cognito `sub`, username, name or email, the IP address, a device id, the
prompt, or any API key. Bearer tokens and JWT-shaped strings in `text` and `note` are replaced with
`[redacted]` before storage. The request needs a signed-in account only so the rate limits below
can be charged to it.

## Storage, retention and limits

- Table: the app API's existing single table (stack output `AppTable`), partition `pk = ai-reports`,
  sort key `report#<receivedAt>#<reportId>`. No new resource and no new IAM permission: the route
  runs on `AppFn`, which already has `DynamoDBCrudPolicy` on that table.
- Retention: each row carries `expiresAt` 180 days after it arrived, and the table's TTL deletes it
  (TTL deletion can lag by a day or two). Point-in-time recovery on the table keeps 35 days of
  history, so a deleted report can still exist in a backup for that long.
- Account deletion and export do not touch reports, because no report names an account.
- Limits per account: the shared 20 writes per minute, plus 20 reports per UTC day (HTTP 429 after
  that). The request body is refused above 16 KB.
- Nothing is emailed. A report reaches the owner only when someone reads the table.

## Reading reports

With the operator profile for the stage:

```sh
export AWS_PROFILE=dndtools-prod AWS_REGION=ca-central-1
TABLE=$(aws cloudformation describe-stacks --stack-name dndtools-prod-app-api \
  --query "Stacks[0].Outputs[?OutputKey=='AppTable'].OutputValue" --output text)
# Newest 25 reports first
aws dynamodb query --table-name "$TABLE" \
  --key-condition-expression 'pk = :pk' \
  --expression-attribute-values '{":pk":{"S":"ai-reports"}}' \
  --no-scan-index-forward --max-items 25 \
  --query 'Items[].{at:receivedAt.S,reason:reason.S,model:model.S,note:note.S,text:text.S}'
```

The text is model output that someone found offensive, so treat it with care and don't paste it
into tickets or chat. A report whose content needs to be kept beyond 180 days must be copied out
deliberately; record why.

## What to do with a report

- Repeated reports against one provider or model: consider noting it in the assistant guidance
  (`apps/gm-react/src/ai/`) or the help text.
- Since the assistant uses the DM's own provider key, Lamplight cannot change that provider's
  output. What it can change is the system prompt and which providers it offers.
- Play may ask how reports are handled. The answer: reported in the app, stored for 180 days,
  reviewed by the owner.
