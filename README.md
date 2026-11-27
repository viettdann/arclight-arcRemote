# arcRemote

> All work happens on the `develop` branch.

Drive Claude Code on a remote machine from your phone: pick a machine, open a folder, chat. Turns keep running when the browser is closed.

## Parts

- `server/`: serves the web app and holds a tunnel to every machine
- `arcremote/`: agent that runs on each target machine and runs Claude Code there
- `client/`: React web app
- `shared/`: types and protocol used by both sides

## Quick start

Needs [Bun](https://bun.sh) 1.4.5.

```sh
bun install
bun run dev     # server, client and arcremote in mprocs
bun run check   # lint + typecheck
bun test
```

Setup, environment variables and deployment: [docs/setup.md](docs/setup.md) (on `develop`).

## License

[PolyForm Noncommercial 1.0.0](LICENSE.md): free for noncommercial use; commercial use needs a separate license from the author.
