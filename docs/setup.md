# arcRemote setup

Development setup, environment variables, production deployment and machine install.

## Requirements

- [Bun](https://bun.sh) 1.4.5
- On each target machine: Linux x64/arm64 or macOS arm64, a signed-in Claude Code, `git` for the git panel and `rg` (ripgrep) for `@` file mentions
- A reverse proxy that authenticates browsers in front of the server. The server itself checks nothing on browser routes.

## Setup for development

```sh
bun install
```

Copy `.env.example` to `.env` in the repository root; all three processes read it:

```sh
cp .env.example .env
```

`ARCREMOTE_SERVER_KEY` comes from the app: start the server and client first, open Settings, create a key, paste it into `.env`, then start arcremote.

```sh
bun run --cwd server dev      # http://127.0.0.1:3000
bun run --cwd client dev      # http://localhost:5173, proxies /api to the server
bun run --cwd arcremote dev   # logs "tunnel: connected" once the key is set
```

`bun run dev` starts all three in [mprocs](https://github.com/pvolok/mprocs).

Checks:

```sh
bun run check   # biome + typecheck of every workspace
bun test
```

## Environment variables

Source runs read the repository's `.env` (`bun --env-file=../.env`). An installed arcremote reads `$HOME/.arcremote/.env`.

### server

| Variable | Default | Meaning |
| --- | --- | --- |
| `APP_PUBLIC_URL` | required | Origin browsers and machines use to reach the server. Written into the served `install.sh` and shown in the install command. |
| `SERVER_HOST` | `127.0.0.1` | Address to bind. |
| `SERVER_PORT` | `3000` | Port to bind. |
| `SERVER_DATA_DIR` | `./data` | Holds `server.db` (API key hashes and claimed machines). |
| `ARCREMOTE_RELEASES_DIR` | unset | Output of `bun run release:arcremote`. When unset, the release routes answer 404. |

### arcremote

| Variable | Default | Meaning |
| --- | --- | --- |
| `ARCREMOTE_SERVER_URL` | required | Origin of the server. |
| `ARCREMOTE_SERVER_KEY` | required | An API key created in Settings (`arc-rmt-…`). |
| `ARCREMOTE_ID` | random `arc-xxxxxx` | 6-64 characters of `A-Za-z0-9._-`. Stored in the database on first start; a different value afterwards is refused. |
| `ARCREMOTE_NAME` | unset | Display name, at most 60 characters. Sets the name only until someone renames the machine in the app. |
| `ARCREMOTE_DATA_DIR` | `$HOME/.arcremote/data` | Holds `arcremote.db` and the downloaded Claude Code runtime. |
| `ARCREMOTE_CLAUDE_BIN` | unset | Absolute path of a Claude Code binary to use instead of the downloaded one. |
| `ARCREMOTE_SUPERVISED` | unset | `1` when started by `install.sh run`. Enables self-update. |

## Production

The image builds from the repo at `ARCREMOTE_REPO_URL`, not the local tree, so unpushed changes never reach it:

- Server and client come from the head of `develop`.
- arcremote for all three targets comes from the highest `arcremote-vX.Y.Z` tag and is served from `/app/releases`. The build fails without such a tag. The tag lookup reruns only when `develop` gets a new commit, so push a release tag with its bump commit: `git push origin develop arcremote-vX.Y.Z`.

Copy `compose.example.yaml` to `compose.yaml` and `.env.docker.example` to `.env.docker`, fill in `.env.docker`, then:

```sh
docker compose --env-file .env.docker up -d --build
```

The compose file routes the domain through Traefik: browser routes go through `TRAEFIK_AUTH_MIDDLEWARE`, the machine routes listed below bypass it. A plain build takes `docker build --build-arg ARCREMOTE_REPO_URL=<url> .`.

### Passkey login with Pocket ID

The `pocketid` profile adds Pocket ID (passkeys, at `ID_DOMAIN`) and TinyAuth (forwardAuth middleware `arcremote-tinyauth@docker`, at `AUTH_DOMAIN`, 30-day cookie on the parent domain). `APP_DOMAIN`, `ID_DOMAIN` and `AUTH_DOMAIN` must share that parent domain.

1. Set `ID_DOMAIN`, `AUTH_DOMAIN`, `TRUSTED_PROXIES` and `POCKET_ID_ENCRYPTION_KEY` (`openssl rand -base64 32`) in `.env.docker`, then `docker compose --env-file .env.docker --profile pocketid up -d pocket-id`.
2. Open `https://<ID_DOMAIN>/setup`, create the admin and register a passkey.
3. Under Administration → OIDC Clients, add a client with callback `https://<AUTH_DOMAIN>/api/oauth/callback/pocketid`; copy its Client ID and Client Secret into `TINYAUTH_CLIENT_ID` and `TINYAUTH_CLIENT_SECRET`.
4. Under Administration → User Groups, create a group with your account; in the client's Access tab pick Selected user groups and tick it. A new client lets no one in.
5. `docker compose --env-file .env.docker --profile pocketid up -d --build`.

Basic auth instead: define a `basicAuth` middleware in the Traefik dynamic config and set `TRAEFIK_AUTH_MIDDLEWARE` to it (for example `basic-auth@file`); leave out the profile. Mobile browsers re-prompt on every 401 from background requests, so passkeys work better on a phone.

Without Docker:

```sh
bun run build               # client/dist
bun run release:arcremote   # dist/: three tarballs, manifest.json, install.sh
APP_PUBLIC_URL=https://remote.example.com ARCREMOTE_RELEASES_DIR=./dist bun server/src/main.ts
```

### What the reverse proxy must let through

Browser routes need your proxy's authentication. These paths are reached by machines and by `curl`; they authenticate with the API key or are public downloads, so the proxy must pass them without a browser login:

| Path | Used by |
| --- | --- |
| `/arcremote/tunnel` | The machine's WebSocket tunnel (`Authorization: Bearer <key>`). |
| `/install.sh` | The install command. |
| `/arcremote/manifest.json` | Install and self-update. |
| `/arcremote/download/*` | Install and self-update. |
| `/api/health` | Health checks. |

The proxy must allow WebSocket upgrades on `/arcremote/tunnel` and must not buffer or time out `/api/machines/*/events` (server-sent events).

The proxy must also pass the original `Host` header (nginx: `proxy_set_header Host $host;`). Browser routes answer only for the host of `APP_PUBLIC_URL` (and `localhost`), with 421 `host_not_allowed` otherwise, and refuse writes whose `Origin` is another site. Only a short list of request headers is forwarded to a machine, so nothing the proxy adds to identify the user reaches it.

## Installing a machine

Create a key in Settings, then run the command it shows on the target machine:

```sh
curl -fsSL https://remote.example.com/install.sh | ARCREMOTE_SERVER_KEY=arc-rmt-… bash
```

It installs into `$HOME/.arcremote` (`arcremote`, `install.sh`, `.env`, `data/`) and registers a systemd user unit on Linux or a launchd agent on macOS. The first key that connects a machine id claims it; a different key on the same id is refused.

Afterwards, on the machine:

```sh
~/.arcremote/install.sh status
~/.arcremote/install.sh logs
~/.arcremote/install.sh update
~/.arcremote/install.sh restart
~/.arcremote/install.sh uninstall
```

The Update button in Settings does the same as `update`. A new binary that fails to start is rolled back to the previous one.
