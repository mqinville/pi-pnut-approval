# How the two halves work together

pi (TypeScript, `src/`) owns the review. Neovim (Lua, `nvim/review.lua`) shows it and asks for actions.

## Who writes files

- The agent's `edit` and `write` go through pi's own tools. Their last step, writing the file, is wrapped so the text
  before and after is recorded inside pi's per-file mutation queue.
- Accept and reject are also carried out by pi, inside the same queue. Reading the file, comparing it with what the
  pane showed and writing it happen in one synchronous step.
- Neovim writes a file only when you save it (`:w`). It never writes on behalf of the review.

## State, per file

| Field | Meaning |
| --- | --- |
| `base` | The baseline: what the file would be with every pending change rejected. `null` if the agent created the file. |
| `last` | The content pi last saw on disk. |
| `mine` | Parts of the baseline where an edit of yours overlaps a pending change, with your text. Rejecting leaves that text. |

The pending changes are `diff(base, last)`. When the file on disk differs from `last`, someone other than the agent's
tools edited it. That edit goes into `base` as well, so it is not reviewed and survives a reject. If it overlaps a
pending change it goes into `mine`.

The state is saved in `artifacts/<session id>/review/state.json` beside the pi session. It belongs to the files on
disk, not to a branch of the conversation, so `/tree` does not change it.

## Messages

JSON lines over a Unix socket in the temporary folder. pi is the server; its path stays the same across `/reload`, and
Neovim reconnects.

Neovim → pi. Each request has an `id`, which the reply repeats.

| Message | |
| --- | --- |
| `{t:"view", path, disk, text?}` | Ask for the changes in a file. `disk` is the SHA-256 of the disk content the buffer is based on; `text` is the buffer if it has unsaved changes. |
| `{t:"act", path, token, action, scope, change?, text?, comment?}` | `action` is `accept` or `reject`, `scope` is `change` or `file`, `change` is an index into the view. |
| `{t:"hide"}` | Minimize the pane and focus pi. |
| `{t:"dirty"}` | Reply to `close`: there are unsaved changes, so Neovim stays. |

pi → Neovim.

| Message | |
| --- | --- |
| `{t:"state", files:[{path, label, changes}]}` | On connecting and after every change to the review. |
| `{t:"open"}` | Go to the first pending change. |
| `{t:"close"}` | Quit, unless there are unsaved changes. |
| reply to `view` | `{token, changes, created, disk?, missing?, error?}`. `disk` is the file's text, sent when the hash differs. |
| reply to `act` | `{ok, disk?, missing?, kept?, stale?, error?}`. `kept`: text of yours overlapped the rejected change and was kept. |

A change is `{start, count, old, mine}`: `count` lines from `start` (0-based) replaced the lines `old`.

## Stale views

`token` is a hash of `base`, `mine`, the disk content and the unsaved text. pi computes it again for an `act`, from the
file as it is at that moment. If it differs, nothing is done, the reply is `stale` and Neovim refreshes. Neovim itself
refuses when the buffer changed since it was last drawn.

## Unsaved changes

`text` in an `act` is treated as an edit of yours made just before the action, and pi writes the result. So resolving a
change also saves the buffer, without running format-on-save.

When the file changes on disk while the buffer has unsaved changes, Neovim reloads it and puts the unsaved changes back
with a three-way merge. Where the two overlap, the buffer keeps your text, still unsaved, and you get a warning.
