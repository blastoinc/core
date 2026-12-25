# Blasto Core remote control

The Python dashboard and Cloudflare deployment expose the same authenticated API. Check `GET /api/capabilities` for version `2026-12-22`. The dashboard uses the signed owner session. Programmatic clients use an owner bearer token. Ordinary node tokens cannot administer the vault or control a display.

## Gateway access

Every Blasto Core deployment uses [core-safety](self-hosting.md#core-safety-front-door). Core verifies attestations by default. Use the gateway address for remote commands, worker reports and session streams. The gateway signs fast-path streams and upgrades. Keep the session-specific view token and normal permissions. A `safety_blocked` response cannot be cleared by approving the action.

## Before storing credentials

- Set a high-entropy `BLASTO_MASTER_KEY` in the server environment or Worker secrets. Both servers also accept `CORE_SECRET_KEY`. Without either key, development stores derive a key from the local store path or Durable Object ID. Anyone who knows that identifier can derive the development key.
- Set a separate high-entropy `BLASTO_WORKER_KEY` on the server and trusted display worker for encrypted credential delivery. Keep both keys out of command arguments, job configuration and source control.
- Records are scoped to the owner username and workspace. A workspace defaults to the selected project, then to `default`. Keep the owner name, master key and workspace stable. Changing the name selects a different namespace and changing the key makes earlier records unreadable.
- In Connections & Secrets → Advanced, add a login with the intended domain or configure 1Password. Choose Connect Server for a Connect URL and token. Python can run a locally installed `op` with the service account token in its environment. On Cloudflare, set `ONEPASSWORD_ADAPTER_URL` or supply a trusted adapter URL there. The adapter must accept the service account bearer token and implement the Connect vault, item list and item detail GET routes under `/v1/vaults`. Use HTTPS. The offline `mock` mode accepts fixture arrays named `vaults` and `items`.
- Use `GET /api/secrets?provider=core_secrets` to list only Core records. An unfiltered request also includes legacy connection metadata for older clients. Existing environment credentials remain managed through Connections.

## Connect a display

Install the optional display dependencies on a trusted worker with a local graphical session for desktop use. The command needs the owner bearer token in `CORE_API_TOKEN`. It grants administrative access, so use a machine you trust with that access.

```sh
python3 -m pip install '.[remote]'
python3 -m playwright install chromium
```

In **Connections & Secrets → Advanced → Blasto Remote**, start a browser session with a URL and copy the session ID. Start the foreground worker with the same worker name and project as the session.

```sh
blasto-display https://your-control-plane.example SESSION_ID --worker default --workspace default
```

The browser runs in a dedicated Chromium instance. For desktop or app mode add `--desktop`. This grants control of the entire desktop, including other applications and notifications. App mode focuses a window while streaming the desktop. Display capture, window activation and simulated input depend on OS permissions and support. Stop the worker with Ctrl+C or close the session in Blasto Remote. Only the most recent frame is held in memory, so a server restart clears it.

Sessions start under AI control. Select **Take control** before tapping, dragging or typing. Escape stays local. The stream selector adjusts frame rate, JPEG quality and scale. The built-in display fills standard login inputs only on the configured HTTPS origin. Custom workers can consume fill commands for applications with trusted field mappings. A successful fill API response means the command was queued.

## Worker and security key integration

The worker publishes frames and window lists under `/api/remote-sessions/{id}`. Input positions are fractions of the viewport dimensions. The display maps these to the captured display and clamps the outer edge to its last pixel. Poll `POST /pending` with the assigned `worker` name to drain the queue once. Set `display_only` or `webauthn_only` to leave the other commands queued. A fill's ordered values are inside `sealed`, an AES-GCM envelope using SHA-256 of the UTF-8 worker key and the session ID as associated data. Base64 decoding yields the 12-byte nonce followed by ciphertext and tag. Discard expired fills. Times are Unix milliseconds.

A WebAuthn-capable worker posts options to `/webauthn/challenges`. A client polls that collection and posts its result to `/webauthn/challenges/{challenge_id}/respond`. The worker consumes the resulting resolution through `/pending`. This API transports requests and results. A client with access to the relying party's origin and an authenticator must perform the ceremony. The relying party must verify the result. The bundled display process leaves these messages for that integration.
