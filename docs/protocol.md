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
| `base` | The baseline: what the file would be with every pending change rejected. |
| `last` | The content pi last saw on disk. |
| `changes` | The pending changes: which lines of `base` became which lines of `last`. |
| `mine`, in a change | Your text, where an edit of yours overlaps the change. Rejecting leaves that text. |
| `created` | The agent created the file. It is one change, and rejecting it deletes the file. |

An edit by the agent is added to `changes`. When the file on disk differs from `last`, someone other than the agent's
tools edited it. That edit goes into `base` as well, so it is not reviewed and survives a reject. If it overlaps a
pending change it goes into that change's `mine`.

The changes are carried along with each edit. Comparing `base` with the file again could pair the lines differently and
show a line of yours as the agent's.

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
| `{t:"open", path?}` | Go to the first pending change, or to the first one in that file. |
| `{t:"close"}` | Quit, unless there are unsaved changes. |
| reply to `view` | `{token, changes, created, disk?, missing?, error?}`. `disk` is the file's text, sent when the hash differs. |
| reply to `act` | `{ok, disk?, missing?, kept?, stale?, error?}`. `kept`: text of yours overlapped the rejected change and was kept. |

A change is `{start, count, old, mine}`: `count` lines from `start` (0-based) replaced the lines `old`.

## Stale views

`token` is a hash of `base`, `changes`, the disk content and the unsaved text. pi computes it again for an `act`, from the
file as it is at that moment. If it differs, nothing is done, the reply is `stale` and Neovim refreshes. Neovim itself
refuses when the buffer changed since it was last drawn.

## Unsaved changes

`text` in an `act` is treated as an edit of yours made just before the action, and pi writes the result. So resolving a
change also saves the buffer, without running format-on-save.

When the file changes on disk while the buffer has unsaved changes, Neovim reloads it and puts the unsaved changes back
with a three-way merge. Where the two overlap, the buffer keeps your text, still unsaved, and you get a warning. Undo
then goes back to the reloaded file at most, so it never takes back an edit of the agent.

### Unsaved changes from before the review

A file can be open in the pane, with unsaved changes, before the agent first touches it. By the time its review starts,
the file on disk may contain edits of the agent, so neither the buffer nor the disk says what the unsaved changes are
based on. Neovim therefore remembers the text of every buffer when it reads or writes the file, until the buffer is
unloaded or its review starts. That text is the base of the merge, and `disk` in the first `view` is its hash. This is a
second copy of each open file in memory; files over 10 MB are not remembered.

- Writing a copy (`:w other`), or a read or write event that a plugin repeats, does not count: the buffer is still
  modified. A buffer that becomes unmodified without a write event is compared with its file first.
- An unmodified buffer is its own base, as before.
- If the base of a modified buffer is not known, for example because it was modified before the pane's script ran,
  nothing is guessed. The buffer is not reloaded or reviewed, no `view` is sent, and a message says how to go on: keep a
  copy with `:w <other file>`, load the file with `:e!`, open the review again.
- While the review itself goes to such a buffer, Neovim's question about the changed file (W12) is held back, because
  the merge or the message above answers it. Anywhere else Neovim still asks.
