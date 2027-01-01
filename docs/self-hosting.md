# Self-hosting Blasto Core

## Choose how to install

Most people should use the [Blasto stack installer](https://github.com/blastoinc/stack-installer).
It installs the whole Blasto stack from a graphical or command-line interface.
You need at most your domain name. The installer handles the technical setup,
including the database, so you do not paste keys or edit configuration files.

The rest of this guide covers `install.sh` and the settings behind it. Use it
to run Core by hand or to automate an installation.

## Install with Docker

Blasto Core is free. There is no account, license key or usage tracking. Model
providers, Cloudflare or a MySQL host may still charge you for their services.

Every image is on GitHub at `ghcr.io/blastoinc`. You need no sign-in to download
one once the images are public.

### Core alone

You need Docker. This starts Core on your own computer:

```sh
docker run -d --name blasto-core --restart unless-stopped \
  -p 127.0.0.1:8765:8765 -v blasto-core:/data \
  -e BLASTO_LOCAL_MODE=true -e CORE_SECRET_KEY="$(openssl rand -hex 32)" \
  ghcr.io/blastoinc/core:latest
```

Open http://localhost:8765 and create the owner. The volume `blasto-core` holds
your data. Save the value of `CORE_SECRET_KEY` with your backups, because Core
needs the same one to read its saved keys. This shows it:

```sh
docker exec blasto-core printenv CORE_SECRET_KEY
```

### The whole stack

You need Bash, OpenSSL and Docker with Compose v2. Get this repository from
GitHub and run its installer:

```sh
git clone https://github.com/blastoinc/core.git
cd core
./install.sh --local
```

Run `./install.sh` for interactive setup. For unattended setup, supply the
settings in the environment or a private `.env` file. Use `.env.example` for the
available settings. None is required. The installer preserves generated secrets
on subsequent runs. It downloads the images from GitHub and runs
`docker compose up -d`. Set `BLASTO_TAG` to use one version instead of `latest`.

By default ./install.sh (and ./install.sh --local) uses the local HTTPS subdomain layout, the same layout as the hosted stack. Open https://core.localhost if your browser does not open automatically. Bots is https://bots.localhost, Pulse https://pulse.localhost, Command Center https://command.localhost and Vibe https://vibe.localhost. Run ./install.sh --trust once so the browser trusts the local Caddy certificate.

Use ./install.sh --local-ports for the older loopback port layout. Then open http://localhost:8765 if your browser does not open automatically.
Complete owner setup promptly. Bots, Pulse, Command Center and Vibe
listen on loopback ports 8082 through 8085 respectively. Set `BLASTO_PORT`
to change Core's port.

Only use local mode on a trusted machine. It accepts credentialed browser
requests from localhost, 127.0.0.1 and subdomains of localhost. Every local
web server on those hosts is inside that trust boundary. HTTP relaxes Secure
cookies only on those hosts. Keep public traffic behind TLS.

### Build the images yourself

```sh
docker build -f docker/core.Dockerfile --target core -t ghcr.io/blastoinc/core:latest .
docker build -f docker/core.Dockerfile --target worker -t ghcr.io/blastoinc/core-worker:latest .
```

Docker Compose then uses your images. Run `docker compose up -d` afterwards,
since `./install.sh` downloads the published ones again.

### The setup code

The first person to open a new Core creates its owner. On an address that other
people can reach, that takes a code you choose. Core accepts either setting:

| Setting | Use |
| --- | --- |
| `BLASTO_SETUP_CODE` | Only creates the owner. Choose a long random value. |
| `CORE_API_TOKEN` | Also gives full access to the API. An older install that has one can keep using it as the code. |

If neither is set, Core refuses setup with `SETUP_CODE_NOT_CONFIGURED`. Set one
and restart Core. On `localhost` with `BLASTO_LOCAL_MODE=true` no code is needed
unless you set one. A wrong code returns `SETUP_CODE_INVALID`. After 10 attempts,
wait 15 minutes. The code has no use once the owner exists.

### Settings from earlier versions

Core ignores `BLASTO_LICENSE_KEY`, `LICENSE_*`, `BLASTO_ADMIN_URL`, `ADMIN_*` and
`BLASTO_INVITE_*`. You can delete them from `.env`. Core leaves license records
from earlier versions where they are and no longer reads them. Blasto Admin is no
longer part of the stack. An Admin container and its `admin-data` volume that you
already have stay as they are until you remove them.

### Database

| Choice | Setting | What it needs |
| --- | --- | --- |
| Hyperdrive with MySQL (recommended) | `hyperdrive_mysql` | Nothing. The installer creates the server, databases and password. |
| D1 (Core only) | `d1` | A Cloudflare account ID, a D1 database ID and an API token |

We recommend Hyperdrive with MySQL because it is more reliable than D1. D1 is
fine for many deployments.

Interactive setup asks new installs for a database and recommends
`hyperdrive_mysql`. For unattended setup, pass `--database hyperdrive_mysql`
or `--database d1`, or set `BLASTO_DATABASE`. An existing install without a
choice keeps its storage until you make one. For an install that already uses
MySQL, read [Update an install that uses MySQL](#update-an-install-that-uses-mysql).

* **`hyperdrive_mysql`** - Hyperdrive runs only on Cloudflare, so self-hosted
  services connect to MySQL directly. The installer starts a bundled MySQL
  server with one database per service. To use your own server, set
  `CORE_MYSQL_URL=mysql://USER:PASSWORD@HOST:3306/core` and the matching
  `BOTS_`, `PULSE_`, `COMMAND_CENTER_` and `VIBE_MYSQL_URL` values
  before installation, with the options below. The installer uses the bundled
  server for every URL you leave empty. Back up the `mysql-data` volume.
* **`d1`** - Set `CF_ACCOUNT_ID`, `CF_API_TOKEN` and `CORE_D1_DATABASE_ID`.
  Without a terminal, `install.sh` exits with status 2 if one is missing.
  Outside Cloudflare only Core can use D1. A new install runs the other
  services on the bundled MySQL server unless you set their URLs. In an
  existing install, services without a URL keep their current storage.

Compose passes each service the settings it reads:

| Service | Settings in the container | Your own server with verified TLS | Your own server without TLS |
| --- | --- | --- | --- |
| Core | `BLASTO_DATABASE`, `MYSQL_URL` (for D1 `CF_ACCOUNT_ID`, `D1_DATABASE_ID`, `CF_API_TOKEN`) | `?ssl_ca=/etc/ssl/certs/ca-certificates.crt` | No options |
| Bots | `STORAGE_BACKEND=mysql`, `DATABASE_URL` | `?ssl=true` | `?ssl=false` |
| Pulse, Command Center | `STORAGE_BACKEND=mysql`, `DATABASE_URL` | `?sslmode=verify-full` | `?sslmode=disable` |
| Vibe | `VIBE_DATABASE=mysql`, `VIBE_DATABASE_URL` | `?ssl=%7B%22verifyIdentity%22%3Atrue%7D` | `?allowPublicKeyRetrieval=true` |

On your own server, create the databases named in the URLs first.
Percent-encode special characters in the user name and password, for example
`%24` for `$`. Use a host name that containers can reach, not `localhost`.
Verified TLS needs a certificate for that host name from a public certificate
authority, because this Compose file does not mount a private one. The
[stack installer](https://github.com/blastoinc/stack-installer) also supports
Amazon RDS certificates. Connect without TLS only on a private network.

A service without a `<SERVICE>_MYSQL_URL` keeps its storage under `/data`.
The installer does not move existing data. When Vibe first starts with an empty
MySQL database, it copies its workspace from `/data`. For the other services,
expect an empty database unless their release documentation describes an import.
Earlier data stays in each service's `/data` volume.

Core applies the choice at startup and saves it once the database works. A
saved choice, including one from the dashboard, takes priority over
`BLASTO_DATABASE` and `--database`. To switch Core later, use
**System → Storage & recovery**.

Automation such as the stack installer can set these values in the environment
or `.env` and run `install.sh` without prompts. The names are defined in
[the database contract](../spec/database.blasto.blastospec).

#### Update an install that uses MySQL

Earlier versions of this Compose file passed the MySQL URLs to Bots, Pulse, Command Center and Vibe under names that those services did not read, so
they kept their data in `/data`. With this version, each service that has a
`<SERVICE>_MYSQL_URL` in `.env` switches to MySQL at the next start.

1. Back up the volumes and `.env`.
2. If you use your own server, add the options from the table to its URLs in
   `.env`. The installer does not change URLs for your own server.
3. Run `./install.sh` with your usual options instead of only
   `docker compose up -d`. It adds the options to the bundled server's URLs.

Installs that use D1 for Core and have no service URLs do not change.

### Local HTTPS

```sh
./install.sh --local-https
./install.sh --trust
```

The local-https profile uses Caddy's internal CA for https://localhost,
app.localhost, core.localhost, bots.localhost, pulse.localhost,
command.localhost and vibe.localhost. The trust helper copies only the
public root from the running proxy and adds it to the macOS or Debian-style
Linux host trust store. Trust only a CA you control. Other browsers may
require importing that certificate separately. With a native Caddy instance
run `caddy trust` on the host. Trust inside a container affects only that
container. Preserve the Caddy volume to retain the CA.

### Blasto Node

The installer registers a worker named `local` using a dedicated node token.
It uses the worker profile unless it detects Claude, Codex or Grok locally.
Use `--host-worker` to run under your own account with existing CLI sign-ins,
keychain, Git configuration and environment. Install the current Blasto CLI
or provide Python 3.11+ with venv support for the installer's private environment.
Set `BLASTO_WORKER_REPO` to your trusted checkout or use the empty default at `~/.blasto/checkout`. The host process logs to `.blasto-worker.log`. Rerun the installer after reboot.
Use only trusted jobs on a host with private CLI sessions.

Use `--docker-worker` for the container runner. It shares Core's network
namespace and connects over loopback. Explicit Docker mode grants the worker
read access to existing Claude, Codex and GitHub CLI configuration directories.
File-based credentials must be readable by UID 1000. Native keychains and
interactive token refresh may require host mode. The default container starts
with an empty Git repository and clones the GitHub repository a job selects. Connect
a GitHub account to the project for private ones, or use a checkout matching the
job repository.

Export API keys before installation. Host mode inherits the shell environment.
Compose forwards configured keys including `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, `XAI_API_KEY` for Grok, and `GEMINI_API_KEY` to the worker.
Check the advertised providers in Workers. Use `--no-worker` or
`BLASTO_ENABLE_LOCAL_WORKER=false` to disable local registration. Rerun
with an explicit worker flag to enable it again.

## Docker, Node services, VPS and AWS

Point the apex and all subdomains above at the server, including any IPv6
records. Allow inbound TCP 80 and 443 in the firewall and AWS security group.
Restrict initial access until the owner is set up. Run
`./install.sh --domain example.org --docker-worker` with your real domain
or set `BLASTO_DOMAIN` and run non-interactively. Caddy requests Let's Encrypt
certificates and renews them automatically. To create the owner, use the setup code that the installer
saved as `BLASTO_SETUP_CODE` in `.env`. Bots and Pulse use the same code, and Vibe uses it as its
setup code. Keep the Caddy admin API private.

Core runs Python in Docker. Companion images under `ghcr.io/blastoinc/` must support
port 8080, `CORE_URL`, `CORE_PUBLIC_URL` and persistent storage under `/data`.
Use matching release tags with `BLASTO_TAG`. Configure Node services with the
same public URL and send all Core mutations through its authenticated API.
Configure the companion services' own authentication settings according to
their release documentation. Blasto desktop and mobile apps need no client
registration, because Core has [built-in clients](SSO_BROKER.md#built-in-desktop-and-mobile-clients) for them.

Self-hosted Core uses the `local` object backend by default and stores files in
the persistent `/data` volume. Files survive a Core restart. Optional
`file_server` nodes (`blasto-node file-server`) can back the `node` object backend
on the internal network.

Enable optional infrastructure with
`docker compose --profile postgres --profile minio up -d`. Configure clients
to use postgres:5432 and minio:9000 on the internal network. Point Core S3
storage at `http://minio:9000` only after setting `"allow_http_endpoint": "true"`.

The `minio` profile runs [Silo](https://silo.pigsty.io/docs/), an open source
continuation of MinIO. MinIO no longer publishes its own images. Settings,
commands and saved files stay the same. The installer writes the password to
`.env`. The user name is `blasto` unless you set `MINIO_ROOT_USER`. Use both as
`S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`. Make a bucket once before Core
uses it:

```sh
docker compose exec minio sh -c 'MC_HOST_local="http://$MINIO_ROOT_USER:$MINIO_ROOT_PASSWORD@127.0.0.1:9000" mc mb --ignore-existing local/backup'
```

If you already have files from an older MinIO, stop the service and back up its
volume first. The new version can update the data in place, and going back to
the old one is not guaranteed. Set `MINIO_ROOT_USER` to the user name you used
before.

Enabling a profile does not migrate data. Back up volumes and secrets before
updates. Keep `.env` private. Run `docker compose down` without volume removal
to stop containers. Disable a host worker separately with the installer.

For Kubernetes, run one Python Core replica with persistent storage at
`/data`, a Secret for credentials, internal Services for the companion
applications and TLS ingress for the same hosts. Run workers with scoped
tokens and persistent checkouts. Use HTTPS between pods. Only a sidecar
sharing Core's loopback can use the local worker HTTP configuration.

## Scheduled tasks

Schedule work from a bot in Blasto Bots or from a project in Blasto Vibe.
Blasto Core keeps the schedules and starts the tasks.
The Python server checks for due tasks every five seconds while running.
Keep the server running and its state directory persistent. Daily schedules
use the system IANA time zone database. The Core image includes `tzdata`.
Cloudflare uses the existing Durable Object alarm. Neither deployment needs
a separate cron service.

Missed runs coalesce into one attempt on the next check. Core skips missing
local times during spring clock changes and runs once at the first occurrence
of a repeated time.

A schedule can run every 5 minutes or more, daily, on chosen weekdays or
monthly. It can end on a date or after a number of runs. An interval skips a
turn while its last task is still waiting or running. See the [schedules API](../spec/schedules.blasto.blastospec)
for trigger formats and history.

## Cloudflare Workers

Deploy the Worker with its Durable Object binding and migrations. Configure
the setup code as a Worker secret with `npx wrangler secret put BLASTO_SETUP_CODE`,
and leave local mode disabled. Bundles are minified and source map uploads are
disabled.

## Publish the images

Maintainers start the **Release image** workflow by hand on GitHub and enter the
version. It builds `docker/core.Dockerfile`, checks that the images hold compiled
output only and publishes `ghcr.io/blastoinc/core` and
`ghcr.io/blastoinc/core-worker` with that version and `latest`. All Python images
ship bytecode without source files. Bytecode and bundled JavaScript can still be
inspected.

## What Core contacts

Core sends nothing to Blasto. The check for a new version reads the public
[GitHub Releases](https://github.com/blastoinc/core/releases) of Core on github.com
and sends nothing that identifies your installation. Everything else goes to the
services you connect, such as an AI provider, your mail service or your database.
Reports that your own apps send to Core stay in Core.

Report problems and ask for features at https://github.com/blastoinc/bugs.

## Dashboard app switcher

Set the public origins for installed apps in the Core environment or Worker variables.
Use `BLASTO_PUBLIC_URL` or `CORE_PUBLIC_URL` for Core, plus `COMMAND_CENTER_PUBLIC_URL`,
`VIBE_PUBLIC_URL`, `PULSE_PUBLIC_URL` and `BOTS_PUBLIC_URL`.
Use HTTPS without credentials, paths, queries or fragments. With `BLASTO_LOCAL_MODE=true`,
HTTP also works on localhost and 127.0.0.1. An app without a valid address is not listed.
When Core is served on `*.blasto.dev` or `*.dev.blasto.dev` and an explicit URL is
unset, the switcher falls back to the sibling origin on the same environment,
including `https://command.blasto.dev` for Command Center.

Password managers match this Core address when the sign-in form uses username and current-password fields. Core also serves `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json`. Override the Apple app IDs with `BLASTO_APPLE_APP_IDS`, and the Android package names and certificate fingerprints with `BLASTO_ANDROID_PACKAGES` and `BLASTO_ANDROID_SHA256`.

The dashboard reads `GET /api/app-switcher` on sign-in, after MFA and on foreground
resume. Core or Command Center `product_scopes` can narrow the list for a user. The 9-dot
switcher at the top left lists those apps in canonical order with a short
description of each. On phones, the menu button at the top left opens the same
list. On your own address, the sign-in page, an expired session and an empty list show
only Core. A user who can only open Core sees no switcher. With two or more destinations, use
Cmd/Ctrl + K. Press Cmd/Ctrl + Enter to open the selection in a new tab. The
destination handles sign-in through SSO. Sign out stays at the far right of the
56px top bar.

## Update an installed stack

When Blasto was installed with the Blasto Stack installer, **System** shows the version of the whole stack with **Update now**, **Go back to version** and **Install updates automatically**. The buttons work after **Allow updates from Core** was chosen in the installer, on the computer that installed the stack.

Core never connects to that computer. A small program there sends `POST /api/update/stack/report` every 30 seconds with the installation token. The answer holds the last request, which is only the word `update`, `undo` or `check`, and the automatic switch. An emergency stop drops a waiting request and holds automatic updates back. The installer decides what it may install and only accepts releases that Blasto signed. A request that nobody picks up expires after an hour. Automatic updates are off until somebody turns them on.

## AI for Pulse and Command Center

Blasto Pulse research and Command Center's Chief of Staff call `POST /api/v1/ai/route` on Core. They hold no AI key. Set `OPENAI_API_KEY` on Core or save an OpenAI key under Connections & Secrets. Research falls back to Anthropic when an Anthropic key is present. Command Center requires OpenAI.

- Pulse sends its existing `CORE_API_TOKEN`. Usage counts against the installation owner.
- Command Center sends its existing `CORE_SSO_CLIENT_ID` and `CORE_SSO_CLIENT_SECRET` with the signed-in person's Core session. Usage counts against that person, and their own AI key applies first.

Core chooses the provider, model and address. Daily and monthly Trust caps apply. Without a key, Core returns 503 `AI_NOT_CONFIGURED`.
