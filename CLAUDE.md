# arcRemote

## Language

- Chat in Vietnamese with full diacritics, technical terms in English. Everything on disk (code, comments, commit messages, docs) is English.

## Scope

- A direct instruction is the go-ahead: do it. An answer to a question you asked while working on an instructed task is the go-ahead to continue that task with the answer. Only when you proposed options unprompted is a pick a decision to record while you wait for "làm đi" / "go".
- A go-ahead covers every open recommendation on the topic, not only the last one named; only "chỉ X" / "only X" narrows it. Before reporting done, check off each item and name anything left undone with the reason.
- Do the task as asked. If it looks mistaken, say so in one sentence, then do it as asked.
- Never write, run or wire e2e tests unless asked.

## Testing

- When running tests, run only the related test files with `bun test <path>`.
- Bare `bun test` runs all files in one process on Bun 1.4.5.
- A change that can't alter behavior (docs, comments, Markdown) runs no build or tests.
- Write a test only where you can name the regression it catches: a fixed bug, an edge case, a contract, an auth deny path. No tests of copied constants, markup, style, or that a call happened.

## Git

- `docs/` belongs to the owner: never stage, commit, reset or revert anything there unless asked for that exact operation.
- The worktree is shared with other sessions. Never run `git stash`, `git reset`, `git revert`, `git checkout --`, `git restore` or `git clean`, and never overwrite a file you didn't edit, unless asked for that exact operation. Don't remark on uncommitted changes you didn't make.
- Stage by explicit path; no `git add -A` or `git commit -a`.

## Commits

- Subject: `type(scopes): summary`, lowercase imperative, no trailing period. Types: `feat`, `fix`, `refactor`, `perf`, `docs` (Markdown and comments only), `test` (tests only), `chore` (tooling, deps, formatting, version bumps). Append `!` to the type for a change that breaks an older client or arcremote.
- Scopes name what is touched, comma-separated: packages first in the order `arcremote,server,client` (`shared` changes go under the package that needs them), then root files by name: `readme`, `claude` (CLAUDE.md, AGENTS.md), `docker`, `ci`. Every commit has a scope.
- Body: a sentence on what changes for the user (for `refactor`, `test`, `chore`: what changes for the developer), then `- ` bullets per area, never prose paragraphs; wrap near 72 columns.
- Group by feature: a few commits per batch of work, not one per file or per small fix. Unrelated changes in the same file go in one commit rather than being split by hunk.

## arcremote releases

- Record every arcremote change in `arcremote/CHANGELOG.md` in the same batch of work, under the next unreleased version. Use `Added`, `Changed` or `Fixed` as appropriate; describe the change, without dates or comparison links.
- A version bump is its own commit: set the version in `arcremote/package.json`, run `bun install` so `bun.lock` records it, and commit exactly those two files as `chore(arcremote): bump version to X.Y.Z`. Never fold a bump into a feature commit.
- Tag the bump commit with an annotated tag `arcremote-vX.Y.Z`, message `arcremote X.Y.Z: <features in this release, comma- or semicolon-separated>`, e.g. `git tag -a arcremote-v1.0.1 -m "arcremote 1.0.1: retry tunnel on DNS failure; faster session list"`.
- The owner bumps and tags when the release is ready; don't bump unless asked.

## Code

- Reuse before writing: something already in the codebase, then the standard library, then a platform feature (CSS over JS, a DB constraint over app code), then an installed dependency, then the minimum new code. Name a new dependency and why before adding it.
- Accessibility is not supported: don't add ARIA attributes, keyboard handlers or roles for a11y, and keep Biome's `a11y` lint group off.
- No speculative structure: no interface with one implementation, no config for a value that never changes, no scaffolding for later.
- Fix the cause once: grep every caller and put the fix in the shared path.
- Never cut input validation at trust boundaries, error handling that prevents data loss, or security to save code.
- No placeholders (`// ...`, `// rest of code`, skeletons); requested code runs as delivered.
- Names are found by grep: exported names carry their object (`validateSmtpConfig`), one spelling per concept, event names, error codes and log keys as whole literals, error messages with a unique literal prefix. Rename a name that no longer fits, except serialized or string contract names.
- Migrations (arcremote, server): change `src/schema.ts`, run `bunx drizzle-kit generate --name <name>` in the package, and import the new `migrations/*.sql` into `MIGRATIONS` in `src/db.ts`. A migration not yet in a tagged arcremote release is regenerated in place (delete `migrations/`, generate again); once in one, only append.
- Migration names: always pass `--name`, never keep drizzle-kit's random name. Write snake_case `<verb>_<table>[_<column>]` naming the schema change, e.g. `add_projects_pinned`, `drop_web_sessions_model`, `create_audit_log`; `init` only for `0000`. No vague words (`update`, `fix`, `changes`, `misc`); one migration covering two unrelated changes is two migrations.

## Writing

- A comment states only what code can't (an invariant, a constraint, a gotcha, a shortcut's ceiling) on one physical line. No multi-line blocks, banners or module-header prose.
- Docs are imperative: what to do, not why it was chosen or what it replaced. No Rationale, Background or Alternatives sections.
- Reader docs (README, setup guides) may add a short clause of context when it helps the reader act: a warning, a consequence, a tip. Cut anything that only narrates internals or history.
