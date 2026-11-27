# arcRemote

Drive Claude Code on a remote machine from your phone: pick a machine, open a folder, chat. Turns keep running when the browser is closed.

## How it works

Each target machine runs `arcremote`, which connects to the server over a WebSocket tunnel with an API key and runs Claude Code locally. The browser talks only to the server, which relays to the machine.

| Folder | Role |
| --- | --- |
| `server/` | Serves the web app, holds the API keys and a tunnel to every machine |
| `arcremote/` | Agent on each target machine: runs Claude Code, sessions and the git panel |
| `client/` | React web app |
| `shared/` | Types and protocol used by all three |

## Requirements

- [Bun](https://bun.sh) 1.4.5
- Target machines: Linux x64/arm64 or macOS arm64 with a signed-in Claude Code
- A reverse proxy that authenticates browsers: the server has no login of its own

## Development

```sh
bun install
cp .env.example .env
bun run dev     # server, client and arcremote in mprocs
```

Create an API key in Settings, put it in `ARCREMOTE_SERVER_KEY` in `.env`, then restart arcremote.

```sh
bun run check   # biome + typecheck
bun test
```

## Deployment

Images are published to `ghcr.io/viettdann/arclight-arcremote`:

| Tag | Contents |
| --- | --- |
| `release` | The latest arcremote release |
| `arcremote-vX.Y.Z` | A pinned release |
| `develop` | The head of `develop` with the latest arcremote release |

`compose.example.yaml` runs the server behind Traefik with passkey login through Pocket ID.

## Installing a machine

Create a key in Settings and run the command it shows on the target machine:

```sh
curl -fsSL https://remote.example.com/install.sh | ARCREMOTE_SERVER_KEY=arc-rmt-… bash
```

## Documentation

- [docs/setup.md](docs/setup.md): environment variables, deployment, reverse proxy rules, machine install
- [arcremote/CHANGELOG.md](arcremote/CHANGELOG.md): arcremote releases

## License

[PolyForm Noncommercial 1.0.0](LICENSE.md): free for noncommercial use; commercial use needs a separate license from the author.
