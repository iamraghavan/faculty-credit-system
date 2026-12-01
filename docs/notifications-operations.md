# Notification operations

The in-app inbox requires DynamoDB. Browser and mobile push are optional delivery channels; they do not replace the inbox.

## Production storage

Set these variables on the **backend Vercel project** for the production environment, then redeploy. The application's configured AWS account was checked with `npm run db:check` on 2026-12-01: all six tables below were ACTIVE in `ap-south-1` with the expected key schema.

- `AWS_REGION=ap-south-1`, plus `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` with read/write access to the application tables.
- `DYNAMO_DB_USERS=FacultyCreditsUsers`
- `DYNAMO_DB_CREDITS=FacultyCredits`
- `DYNAMO_DB_TITLES=CreditTitles`
- `DYNAMO_DB_SESSIONS=FacultyCreditsUsersSessions`
- `DYNAMO_DB_POLICIES=fcs_credit_policies` (used if the variable is absent).
- `DYNAMO_DB_NOTIFICATIONS=fcs_notifications` (used if the variable is absent).

Both tables must have a string `_id` partition key. An explicitly configured table name always takes precedence over the default; if it is wrong or points to another region/account, correct the Vercel environment variable. `npm run db:check` verifies all six application tables, their key schema, and read access; it also checks scan access for settings and notifications without changing data. `npm run db:provision:application` checks the policies and notifications tables. Run `npm run db:provision:application -- --apply` only after confirming the AWS account, region, and target table names. Never put AWS credentials in the frontend.

Check `GET /api/health` after deployment. A 503 means the backend cannot read one of the required tables. Readiness checks GetItem on all six tables and Scan on policies and notifications, matching the inbox's read path. Server logs identify the failing alias (`users`, `credits`, `titles`, `sessions`, `policies`, or `notifications`) without revealing the table name in the public response. Inbox API failures return `code: STORAGE_UNAVAILABLE`; the website shows a retry state.

On a 503, the response header `X-Storage-Components` lists only the failing aliases, for example `policies,notifications`. Use those aliases to check the corresponding Vercel variables and AWS permissions. The public JSON body remains `{"status":"unavailable"}`.

## Push delivery

Set `FIREBASE_SERVICE_ACCOUNT` on the backend (JSON or base64 encoded JSON) and `FRONTEND_URL` to the HTTPS website origin. On the frontend, configure the matching `NEXT_PUBLIC_FIREBASE_*` values and `NEXT_PUBLIC_FIREBASE_VAPID_KEY`, then rebuild. Firebase Web Messaging requires a secure context. The public Firebase web keys are distinct from the private backend service account.

Users opt in from Notifications or My Account. The browser permission prompt is shown only after clicking Enable. The web client sends its FCM token to `PUT /api/v1/notifications/device-token` with `platform: "web"`; native apps use `android` or `ios`. `DELETE /api/v1/notifications/device-token` removes the current device token before logout. Registration is idempotent, and one account can have up to ten devices. A legacy `fcmToken` continues to receive notifications during mobile migration.

Optional legacy Web Push subscriptions use `/notifications/subscribe` and `DYNAMO_DB_SUBSCRIPTIONS` with VAPID keys. A missing legacy subscription table no longer prevents the in-app record, Firebase delivery, or email.
