# Changelog

## 1.9.2

### Changed

- Built with Bun 1.5.0.

### Fixed

- A `HEAD` request to a streaming route (`GET /events`, a session's event stream, file downloads) no longer leaves the stream running on the machine; hono is upgraded to 5.0.5.
- Pictures in an earlier part of a compacted session load at once after that part is opened, instead of rereading the whole transcript for each one, and pictures sent there as queued attachments no longer answer `image_not_found`.

## 1.9.1

### Added

- `POST /projects/:pid/deploy/generate` has Claude write the deploy script, or update the one sent with it, from the `prompt` in the request, in the background and without creating a session. Claude can only read files. `GET /projects/:pid/deploy` reports it as `generation`, with the script or the error when it ends. The script file changes only when the result is saved with `PUT`.
- `DELETE /projects/:pid/deploy/generate` stops Claude and discards what it wrote. Saving a script or removing the project does the same.

## 1.9.0

### Added

- Each project can hold one deploy script, kept in `data/deploy/` and never in the project. `GET /projects/:pid/deploy` returns the script, the folder it runs in and the result of the last run; `PUT` saves the script and the folder, and answers `not_a_directory` when that folder does not exist.
- `POST /projects/:pid/deploy/run` runs the script with `bash` in its folder, and `POST /projects/:pid/deploy/stop` stops it with everything it started. Only the exit code is kept, not the output. The script does not see arcremote's own `ARCREMOTE_*` settings.
- `DELETE /projects/:pid` also deletes the project's deploy script, its folder setting and its last result, and answers `deploy_running` while the script runs.

## 1.8.8

### Fixed

- A web session keeps its place in the session list when its idle process closes, or when it is renamed, tagged or archived. `lastModified` in `GET /projects/:pid/sessions` is now the time a turn was last sent or finished; it follows the transcript file only for terminal sessions and ones continued outside the app.

## 1.8.7

### Fixed

- arcremote deletes, on start, the settings, thinking summaries and task events it stored for sessions whose transcript is gone, such as those Claude Code cleaned up. Sessions used within Claude Code's `cleanupPeriodDays` (30 by default) are kept, and nothing is deleted when the transcripts cannot be read.

## 1.8.6

### Changed

- Machines run Claude Code 2.1.358 (Claude Agent SDK 0.3.358) and download it on start.

### Fixed

- A session reports its model as soon as its process starts. One whose model was changed while it was stopped no longer shows the previous model until its first turn begins.

## 1.8.5

### Added

- `PUT /projects/:pid/files/upload?path=&size=` saves the request body as a file of up to 2 GiB. The bytes go to a temporary file first, so an upload that breaks off answers `upload_incomplete` and leaves the project as it was. A taken name answers `file_exists` unless `overwrite=true`, which keeps the replaced file's mode.
- `POST /projects/:pid/files/create` makes an empty file or a folder, and `POST /projects/:pid/files/move` renames or moves one. Neither replaces an existing entry; both answer `file_exists` instead.
- `DELETE /projects/:pid/files?path=` deletes a file, or a folder with everything in it. A symlink is removed without touching what it points to.

## 1.8.4

### Added

- `GET /projects/:pid/files/page/<path>` serves any project file with its type set from the extension, so an HTML file opens as a page in the file browser together with the styles, scripts, fonts, images and pages it links by relative path.

## 1.8.3

### Added

- `GET /projects/:pid/sessions/:sid/events?imageRefs=1` and `GET …/history?imageRefs=1` send each PNG, JPEG, WebP or GIF as `{ type: 'ref', message, index }` instead of inline base64, and cut `tool_use_result` to its patch. `GET /projects/:pid/sessions/:sid/images/:message/:index` returns the image, cacheable for good; one that is gone answers `image_not_found`.
- `GET /projects/:pid/sessions/:sid/events?tail=1` replays about the last 128 KB of a longer conversation, with the session's current state, and names the first event it sent in `reset.earlierBefore`. `GET /projects/:pid/sessions/:sid/events/earlier?before=<earlierBefore>` returns `{ events }`, everything before it with images as references; it answers `events_gone` once a compaction or a new log replaced them.
- `GET /projects/:pid/git/status` returns `prefix`, the project folder's path from the repository root, so the file browser can mark changed files.

### Changed

- A session read back from disk replays its subagents and tasks before the main thread instead of after it.

### Fixed

- A session compacted while its Claude Code process is running replays from that compaction on, as one read back from disk already did, instead of sending everything before it again on every open. Kept messages, messages still waiting for an answer, open requests, running tasks and the session's settings stay in the replay; a viewer that was disconnected across the compaction gets a `reset` first. Read the earlier part with `GET /projects/:pid/sessions/:sid/history`.

## 1.8.2

### Added

- Claude Opus 5.6 (`claude-opus-5-6`) and Claude Sonnet 5.6 (`claude-sonnet-5-6`) in the model picker. Sessions on `default`, `opus` or `sonnet` move to them at their next start and begin at `medium` effort; a session pinned to `claude-opus-5-5` or `claude-sonnet-5-5` stays on it (Claude Code 2.1.354).

### Changed

- Machines run Claude Code 2.1.354 (Claude Agent SDK 0.3.354) and download it on start.
- The model list a machine remembers is dropped when Claude Code changes version, so the first picker after an update asks the new Claude Code instead of showing the old models until a session starts.

### Fixed

- A session resumed after an empty message or a background job's report keeps its earlier conversation (Claude Agent SDK 0.3.352).
- Listing models or commands no longer risks signing the machine out when a login token refresh was in progress as the probe process closed (Claude Agent SDK 0.3.352).
- Stopping a turn ends a running Bash command even after a queued message had interrupted that turn (Claude Agent SDK 0.3.353).
- `@`-mentions and `ultrathink` in queued messages are no longer ignored when one of them carries an image (Claude Agent SDK 0.3.354).
- Restarting a session no longer misses the prompt cache because of a chart hint that came and went in the system prompt (Claude Agent SDK 0.3.354).

## 1.8.1

### Changed

- @-mention suggestions reuse one project listing for 10 s instead of walking the project on every keystroke, so a file created meanwhile appears once that window ends. Projects over 500,000 files keep listing per keystroke.
- Runs on Hono 5 instead of Hono 4; routes, request validation and error responses are unchanged.
- Machines run Claude Code 2.1.351 (Claude Agent SDK 0.3.351) and download it on start. In `default` (Ask) and `acceptEdits` modes, a Bash command containing `$`, brackets, comments, assignments, several lines or non-ASCII letters now shows an approval card instead of running; in `dontAsk` mode such a command is refused (Claude Agent SDK 0.3.347).
- Dropping a live turn's typing-preview events after each reply now costs the same however long the session's stored history is.

### Fixed

- A session's history read back from disk keeps every turn after a question or permission prompt left unanswered, such as one waiting when the session closed (Claude Agent SDK 0.3.347).
- Forking a session from a message before a compaction, or after a very long message, keeps the earlier conversation in the copy (Claude Agent SDK 0.3.341, 0.3.349).

## 1.8.0

### Added

- `GET /projects/:pid/sessions/:sid/history?before=<uuid>` returns `{ messages }`: the stored transcript between the compaction `before` and the one before it, with the subagents and `task_*` messages its calls started and saved thinking summaries, starting with that earlier compaction when there is one. Messages a compaction kept are left in the later stretch. An id that names no compaction starting a stretch is refused with `compaction_not_found`.

### Changed

- A compacted session read back from disk replays only what came after its last compaction, with the compaction marker first, instead of its whole transcript; read the earlier stretches with `GET /projects/:pid/sessions/:sid/history`. Subagents and tasks whose call came before that compaction are left out with it; a task no call started is kept.

## 1.7.1

### Added

- `GET /projects/:pid/files/download?path=` saves a file as is, or a folder as a zip streamed while it is read, both with `Content-Disposition: attachment`. A folder zip leaves out `.git` and `node_modules` (a `node_modules` asked for by path keeps its nested ones), skips symlinked folders and links out of the project, and is refused with `folder_too_large` past 50,000 entries or 2 GiB of files, before any byte is sent. An unreadable file inside refuses the whole folder with `permission_denied`.

### Fixed

- A response the browser reads slower than the machine sends it, such as a large download on a slow connection, no longer gets cut off once 8 MB sat unread on the server. When a tunnel `req` carries `window`, arcremote sends at most that many body bytes ahead of the server's `credit` messages, which grant more as the browser reads. An event stream is exempt.

## 1.7.0

### Added

- Read-only file browsing inside an open folder. `GET /projects/:pid/files?path=` lists one folder, folders first, without `.git`, up to 2000 entries with `truncated` past that. `GET /projects/:pid/files/text?path=` returns a UTF-8 file up to 512 KB, refusing larger files with `file_too_large` and binary or non-UTF-8 ones with `binary_file`. `GET /projects/:pid/files/raw?path=` streams an image (png, jpg, gif, webp, avif, bmp, ico, svg) with its type set from the extension and refuses every other file with `unsupported_file`. Paths are relative to the folder; one that leaves it through `..` or a symlink is refused with `path_outside_project`.

## 1.6.1

### Fixed

- A compacted session read back from disk, after arcremote or its Claude Code process restarts, shows its whole transcript with a marker at each compaction, instead of only what came after the last one. The subagents it ran before that compaction show under their calls again instead of filling the main thread.
- A question or approval still waiting when its session is closed, as an update or restart of arcremote does, is left unanswered instead of being recorded as refused with an instruction to stop, so Claude asks again when the session continues. Claude Code is stopped with SIGTERM in that case; if it has not exited after 2 seconds, it is closed the old way.

## 1.6.0

### Added

- `GET /projects/:pid/sessions/:sid/events` takes a `lastEventId` query parameter and resumes from it like the `Last-Event-ID` header, so a client that reopens the stream itself gets only the events it missed instead of the whole log behind a `reset`. The header wins when both are sent.

### Changed

- `GET /events` and the session event stream send `retry: 1000`, so a browser reconnects a dropped stream after 1 second instead of its own default.
- The idle heartbeat on both streams is a named `stream_ping` event (data `{}`) instead of a comment, so a client can tell a dead connection from an idle one. A resumed session stream sends its first bytes at once.

## 1.5.1

### Added

- Web sessions keep a reasoning effort (`low`, `medium`, `high`, `xhigh` or `max`). `POST /projects/:pid/sessions` takes an `effort` field, `POST /projects/:pid/sessions/:sid/effort` with `{ "effort" }` changes it on a running session or stores it for the next start, and `null` goes back to the model's default. The session list returns it with the stored mode and model. A change is logged as a `status` event carrying `effort`, and a fork keeps the source's effort. `POST /projects/:pid/sessions/:sid/model` takes an optional `effort` (a level or `null` for the new model's default) and returns the effort in effect; without it the session keeps its effort. While no effort is chosen, the level Claude Code ran a turn on is logged as a `status` event carrying `defaultEffort` with `model` and `level`.

### Changed

- `GET /projects/:pid/mentions` also lists files in the project's top-level `docs`, `plans`, `notes` and `specs` folders when `.gitignore` hides them. `.ignore` and `.rgignore` still apply there, and `node_modules` inside them stays out.
- A session blocked by the updated Consumer Terms, or by resuming a conversation that no longer exists, shows what to do instead of a `failed to start` code.
- In `auto` permission mode, a turn with an action that auto mode could not check now ends as failed instead of carrying on (Claude Agent SDK 0.3.337). Set `CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR=1` in arcremote's environment to keep the old behavior.

### Fixed

- hono is updated to 4.13.23, so a request without a Host header is routed by its full path instead of with its first segment dropped. The update also brings hono's router and middleware security fixes.
- Subagent history now shows every tool call and result when a subagent ran tools in parallel (Claude Agent SDK 0.3.335).
- A session that fails after a background agent reports back shows the error's text instead of only an exit code (Claude Agent SDK 0.3.336).

## 1.5.0

### Added

- `arcremote check-upgrade` exits non-zero when this binary cannot open the machine's database because a newer arcremote migrated it. A self-update and `install.sh update` run it on the new binary before installing it, and refuse the update when it fails (`upgrade_refused`). The automatic rollback runs it on the previous binary and keeps the failing build when the previous one cannot open the database.
- A session's log reports MCP servers that failed to start or are still connecting 30 seconds after the session starts (`mcp_failures` event).
- `POST /update` takes `{ "force": true }`. Without it, a machine with sessions in the middle of a turn answers `turns_running` and does not update.
- `GET /projects/:pid/commands` returns the `/` commands a session in that folder offers (built-ins, user and project commands and skills, plugin skills), without the terminal-only ones, so a new chat can list them before its first message. Claude Code is started in the folder just to ask, and the answer is kept for 5 minutes or until a session there reports a newer list. Terminal-only names are known once a session on the machine has sent a message.
- `GET /events` streams a `sessions_changed` SSE event with `{ "projectId" }` whenever that project's session list would read differently: a session starts, exits, changes run state, opens or settles a permission request, finishes a turn, or is forked, renamed, tagged, archived, deleted or given a new permission mode or model. A comment heartbeat is sent every 15 seconds.
- `GET /projects` gives each folder an `activity` of `requires_action` when one of its sessions waits on the user, else `running` when one is mid-turn; it is absent while every session there is idle. A change to it is announced by that folder's `sessions_changed` event.

### Changed

- Claude Code and every tool it runs no longer inherit arcremote's `ARCREMOTE_*` environment, the server key among it.
- Claude Code processes carry `ARCREMOTE_CLAUDE_OWNER`, and every process they start inherits it. When a session's Claude Code crashes, arcremote stops whatever it left running (background shells, MCP servers): SIGTERM first, then SIGKILL after 3 seconds. On start, arcremote stops every process still carrying this machine's tag from an earlier run, including ones a session started with `nohup`.
- `rate_limit_event` messages from live sessions update the cached plan usage and its history between probes, and the 5-minute usage probe is skipped while live sessions are reporting them (but runs at least every 30 minutes). A session log shows a refused turn's limit and its reset time.
- A turn that was cut off because its process was stopped, by arcremote restarting or the session being closed, ends with an error result in the session log, and the session shows that error again when it is reopened after a restart.
- An interrupt that Claude Code does not honor within 5 seconds closes the session and answers `interrupt_timeout`, instead of leaving the request hanging.
- The database uses `busy_timeout = 5000` and `synchronous = NORMAL`.
- `POST /projects/:pid/git/push` also pushes the annotated tags that point at the pushed commits, whatever the repository's `push.followTags`. Lightweight tags and tags on commits outside the pushed branch stay local.

## 1.4.0

### Changed

- `POST /projects/:pid/git/commit` without `paths` commits the index as staged, like `git commit`: changes made to a file after it was staged and untracked files stay out of the commit. A request with `paths` still stages and commits those files alone.

## 1.3.0

### Added

- A session read back from disk includes each subagent's own messages, scoped to the call that started it, and the last `task_started`, `task_progress`, `task_updated` and `task_notification` message of each task, so a reopened session still shows how its subagents, workflows and background commands ended; arcremote keeps those task messages per session, copies them with a fork and drops them with the session.
- `GET /usage/history` returns the plan usage reads of the last five weeks (5-hour and weekly percent and reset time); arcremote reads usage every 5 to 10 minutes by itself and keeps a read only when a percent moved.

## 1.2.0

### Added

- `GET /dirs/search?root=&q=` finds folders under `root` whose path fuzzily matches `q`, using ripgrep and the `@` mention ranking; hidden folders are skipped and the walk stops at depth 8 or after 8 seconds.
- `GET /usage` reports the Claude plan's rate-limit windows (percent used and reset time) from a one-off Claude Code probe, cached for 5 minutes; a failed read is reported as unavailable instead of an error.
- `POST /projects/:pid/git/stage` and `/git/unstage` add files to the index and take them out again; unstaging also works before the first commit.
- `POST /projects/:pid/git/checkout` switches to a branch, creating it from the remote branch of the same name when there is no local one.
- `POST /projects/:pid/git/fetch`, `/git/pull` (`rebase` optional) and `/git/push` (`mode`: `normal`, `set-upstream`, `force-with-lease`, `force-with-lease-no-includes`, `force`) talk to the remote with the machine's own credential helpers and SSH agent; git never prompts, and a remote that wants a login fails with a message saying so.
- `POST /projects/:pid/git/init` runs `git init` in a folder that is in no repository (`branch` optional) and sets `origin` when `remoteUrl` is given.
- `GET /projects/:pid/git/commit-detail?hash=` returns a commit's author, message, changed files with their added and deleted line counts, and patch against its first parent; `GET /projects/:pid/git/head-message` returns the last commit's whole message.
- `POST /projects/:pid/git/commit` accepts `amend`, which rewrites the last commit; with no `paths` it rewrites the message alone.
- `GET /projects/:pid/git/status` reports `remoteUrl`, the URL of `origin`.

### Changed

- `GET /dirs` and `POST /projects` accept a path starting with `~`.
- `GET /projects/:pid/git/branches` also lists branches that exist only on a remote, marked `remote`.
- Git commands override every program the repository's own config names (merge drivers, transport and signing programs) with git's default; a repository that sets a filter or a `remote.<name>.vcs` helper is still refused.
- A failed git command reports the `fatal:` or `error:` line of git's output instead of its first line.

## 1.1.0

### Added

- `GET /models` lists the models a session can pick, from the last Claude Code process or a one-off probe, and is kept in the database.
- `priority=now` on a sent message cuts the running turn and runs the message next, as Enter does in the CLI: running tools move to the background first, and the turn is interrupted instead when background tasks are disabled or a permission request is open.
- Answers to a question can carry `annotations`: a note per question and the preview of the picked option, passed on to Claude.

### Changed

- New sessions, and forks of terminal sessions, start in bypass permissions mode.

### Fixed

- A permission mode or model changed on a running session is written to its event log, so a viewer that reconnects shows the new value.
- Starting a session in bypass permissions mode no longer logs a `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` warning.

## 1.0.0

### Added

- arcremote connects to the server over an authenticated WebSocket tunnel with an API key and claims its machine id on first connect.
- Projects and Claude Code sessions on the machine: open a folder, chat, answer permission requests and questions; turns keep running when the browser is closed and resume from the session log.
- Image attachments, `@` file mentions, task list and git panel for each project.
- Release binaries for linux-x64, linux-arm64 and darwin-arm64 download a pinned Claude Code build with size and sha256 checks.
- `install.sh` installs a systemd user unit or a launchd agent, and provides `setup`, `update`, `restart`, `status`, `logs` and `uninstall`.
- Self-update from the server's release, verified by size and sha256, with rollback to the previous binary after repeated failed starts.

### Changed

- The local database is defined with a Drizzle ORM schema, and its migrations are generated by drizzle-kit and embedded in the binary.
