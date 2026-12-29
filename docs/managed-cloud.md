# Blasto Core on Blasto Cloud

Choose **Blasto Cloud** on the signup page or in either installer. The installer opens the browser for this option. Enter a workspace name such as `acme` to get `https://acme.core.blasto.dev`. Every address is supplied by Blasto. A customer domain cannot be attached.

The price shows software, a base hosting fee and one charge per paid person. Include the owner once. An invited user counts when activated. A bot, token or computer does not use a human seat. A full workspace can still deactivate people. Ask the billing owner to approve extra seats before activating new accounts.

After setup, follow the welcome email to choose your password. Your app menu opens the products included in your workspace. Keep using the same Core address when you add a machine, pair an app or change your password. Blasto Node is optional. A no-card trial needs explicit approval to become a paid subscription.

## Deployment contract for operators

Use the private [Admin runbook](https://github.com/blastoinc/admin/blob/main/docs/CLOUD.md) and its reviewed packages. The following contract applies only to a freshly provisioned managed workspace. Do not switch an existing installation into this mode.

- Set `BLASTO_SERVE_FROM=managed`, `BLASTO_DATABASE=hyperdrive_mysql`, `BLASTO_CLOUD_ID` equal to the immutable `LICENSE_TENANT_ID`, the assigned `BLASTO_CLOUD_CLUSTER` and the exact HTTPS `BLASTO_PUBLIC_URL`. Supply `CORE_STATE`, `HYPERDRIVE` and `R2_BUCKET`. Never set local mode. Use a dedicated key and service token set per workspace.
- Terminate public requests at the workspace gateway. Only its private `CORE_SERVICE` binding may send `X-Blasto-Gateway` with the per-workspace `BLASTO_GATEWAY_SECRET`. Do not publish a Core route, preview URL or workers.dev hostname. Unknown origins and requests without the binding proof fail before selecting an object. Keep the public app menu on the signed origins for the same customer.
- During initial setup the operator needs the Core setup token and an active Admin signature binding this owner email, UUID and origin. No global invitation credential belongs on a managed Worker. Configure Cloudflare email sending and the verified `EMAIL_FROM` sender for the activation and recovery flow.
- Apply [the managed schema](../migrations/managed/001_core.sql) as an operator. Each customer has a separate MySQL schema and restricted login on a shared writer. Each gets a private R2 bucket, shared only across its own apps. Core stores its objects under `core`. Customer-side storage changes, license replacement and the legacy cutover routes are unavailable.
- A single dedicated SQLite Durable Object coordinates synchronous handlers. Its working copy is rebuilt from ordered MySQL rows and the license cache. The serving marker, workspace, cluster and revision protect every commit. A nonzero `seat_limit` also caps account activation while signed entitlements refresh. The owner always consumes one seat. A failed or uncertain commit aborts the object so it must restore before serving again.
- For moves, stop new jobs, drain existing ones, lock the old database account, fence writes and verify the copy and its revision before moving traffic. Keep the same immutable ID, origin, file bucket, encrypted secrets and logical account. Never re-enable an old copy after new writes without reconciling it first.

## Local checks

Use a new, empty disposable loopback MySQL database, Miniflare and simulated bindings only. Do not connect tests to AWS or production. Run `npm run test:blasto`, `npm run check`, `npm run check:i18n` and `npm test` from `cloudflare/`. With `MYSQL_TEST_URL` pointing to that disposable database, `node --test test/managed.test.mjs` covers cold recovery, verified owner setup, seat enforcement, revoked placement, wrong host, wrong tenant and wrong cluster. The private operator suite in Admin exercises two shared-server customers and an independent destination.
