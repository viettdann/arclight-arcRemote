# Changelog

## 1.0.0

### Added

- arcremote connects to the server over an authenticated WebSocket tunnel with an API key and claims its machine id on first connect.
- Projects and Claude Code sessions on the machine: open a folder, chat, answer permission requests and questions; turns keep running when the browser is closed and resume from the session log.
- Image attachments, `@` file mentions, task list and git panel for each project.
- Release binaries for linux-x64, linux-arm64 and darwin-arm64 download a pinned Claude Code build with size and sha256 checks.
- `install.sh` installs a systemd user unit or a launchd agent, and provides `setup`, `update`, `restart`, `status`, `logs` and `uninstall`.
- Self-update from the server's release, verified by size and sha256, with rollback to the previous binary after repeated failed starts.
