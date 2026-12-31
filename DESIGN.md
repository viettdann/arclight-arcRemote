# Design

## Product
- arcRemote drives Claude Code on your own machines from a browser, often a phone. The most frequent task is reading a session and sending the next message; the costliest mistake is deleting a key, which disconnects every machine using it.
- Evidence on hand: none. No customer counts, ratings or logos exist; never show any.
- Anti-references: a marketing landing page, and a dashboard of metric cards. This is a working tool.

## Surfaces, profiles, styles
| Surface | Path/route | Profile | Style |
| --- | --- | --- | --- |
| Machines and onboarding | `client/src/routes/index.tsx` | tool | none |
| Settings | `client/src/routes/settings.tsx` | tool | none |
| Machine, folders, chat session | `client/src/routes/m.*` | tool | none |

## Tokens
- Source: `client/src/index.css` (`@theme inline` over CSS variables). Components use semantic tokens only.
- Themes: light and dark, set by the `dark` class on `<html>` (`client/src/lib/theme.ts`). Settings > Appearance picks System (follows `prefers-color-scheme`), Light or Dark, stored in `localStorage`.
- Palettes: `github` (default, GitHub Primer colors) and `neutral` (greyscale), set by `data-palette` on `<html>` and picked in Settings > Appearance. A palette overrides color tokens only, with the same keys in its light and dark blocks. Take `github` values from `@primer/primitives`.
- Adding a palette: add its light and dark blocks in `index.css`, the `Palette` value in `lib/theme.ts`, the option in `components/settings/appearance.tsx`, and the check in the inline script in `client/index.html`.
- Amounts: `chart-1` to `chart-5`, least to most, one hue (blue in `github`, grey in `neutral`). Diffs: `diff-added`, `diff-removed`, their `-number` cells and `diff-hunk`.
- Syntax colors: Shiki `github-light-default` and `github-dark-default` in every palette.

## Decisions
- Accent: `primary` (blue in `github`, near-black or near-white in `neutral`) fills the one primary action of a view, the current onboarding step, a picked option, the running-tasks count and the Claude usage ring; `ring` (focus) and `link` (link text, lighter than `primary` in dark so it reads on the page) follow it. Nothing else takes the accent.
- Status: `success` is for a machine being online, a deploy that succeeded, and added lines and files, `warning` for modified files, `destructive` for errors, deletion, merge conflicts and removed lines and files. The composer's context ring is the one gauge in status colors: `success`, then `warning`, then `destructive` as the session nears compaction. The usage page's bar and heatmap and the context breakdown take the `chart` ramp. Nothing else is colored.
- Type: Geist Variable at 14px base, weights 400, 500 and 600. Monospace only for keys, ids, paths, commands and output.
- Radius: `--radius` 10px scale; frame panels `rounded-xl`, rows and other panels `rounded-lg`, chips and inline controls `rounded-md`.
- Depth: hairlines and surface value (`border`, `muted`). The sidebar shares the page surface and a hairline separates it; grey fills mark hover and selection, never a region's background. Outline buttons and inputs carry `shadow-xs`; larger shadows only on floating layers (menus, dialogs, toasts).
- Motion: 100 to 200ms, no spring. Collapsibles animate height.
- Icons: lucide, 16px, default stroke.
- **Secrets stay visible.** A key or command the user has to carry elsewhere is shown in full with a copy button, never masked or shown once.
- **Work folds, answers stay.** In a session, thinking and tool calls collapse into one summary line per run; user messages and Claude's text are always open.
- **The sidebar is one level.** A folder is a sticky section header and its sessions are flush rows under it: a title over one muted line of metadata, with no pills, indent or guide lines. A dot marks only a running session or one that needs input. Row actions show on hover, and always on touch.
- **One bar.** `AppShell` puts one bar over the sidebar and the page: sidebar toggle, machine switcher, then the page's title and actions, which a route sets with `PageHeader`. Below `md` the switcher moves into the sidebar sheet. Settings has the bar and no sidebar.
- **Lists sit in a frame.** A page-level list (machines, folders, API keys) is one bordered `FramePanel` inside a `Frame`; the `FrameHeader` above it sits on the page with the page's `h1` and its one action, so the bar carries only the page name. The panel is the only box: no rim, fill or shadow around it, and no card inside a card. Page content is a `max-w-7xl` column padded `p-4 md:p-6`. No metric cards.
- **One primary per view.** Rows use outline and ghost buttons; only the view's main action is filled.

## Behavior conventions
- Destructive actions: confirm in an `AlertDialog` that says what is lost and what stays. It opens with focus on Cancel: keep `AlertDialogCancel` before `AlertDialogAction` and no other control above them.
- Never use `window.confirm`, `alert` or `prompt`; ask in an `AlertDialog` or `Dialog`.
- Toasts: bottom right, for failures and for results the page does not show by itself.
- Forms: one field with its submit button beside it; the button is disabled while the field is empty. Validate on submit, then on change for fields already flagged.
- Live data comes from stream events; poll only data that no event announces.
- Inline edit: Enter and blur commit, Escape cancels.
- Controls are 40px tall on touch and 32px from `md` up (`h-10 md:h-8`).

## Layout
- A grid or flex cell holding ids, paths or URLs gets `min-w-0` and `wrap-anywhere`. Wrap instead of `truncate` when the end of the text tells items apart (paths).
- A fixed side column beside the main one is sized with `minmax(<floor>,…)`, `clamp()` or `fit-content()`, never a bare `minmax(0,<max>)` next to `1fr`, which grows to its max and starves the main column.

## Components
- Library: shadcn on Base UI in `client/src/components/ui`. Compose these before writing a new one; a value to copy uses `CopyField` or `CopyButton` from `components/copy-field.tsx`; a framed list uses `Frame`, `FrameHeader` and `FramePanel` from `components/ui/frame.tsx`.

## Don'ts
- No ARIA attributes, roles or keyboard handlers added for accessibility (see `CLAUDE.md`).
- Tool output is cut by lines with a "show more" control, not put in its own scroll area inside the chat scroll.
