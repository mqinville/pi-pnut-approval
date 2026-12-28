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

## Telling the agent

Rejections wait until a request to the model happens anyway: the next step of a running turn, or the next message of the
user. They never start a turn. The message is kept until it is seen in the session, and otherwise sent again together
with what was rejected since. The saved review holds the full rejections; only the message is shortened.

The message has at most **16,000 characters** (UTF-16 code units, as in `String.length`), however much was rejected. That
includes the introduction, headings, paths, comments, diffs, their fences and the closing instruction to read the files
again. The numbers are at the top of `src/notes.ts`.

If everything fits, every change is told with its path, line, outcome, diff (the first 40 lines) and comment. If not, the
message says that it is shortened and how many changes in how many files there are in all, and the room goes to:

1. Comments, up to 8,000 characters with their headings, wherever they are in the order. If they don't fit, long ones are
   cut to the same length. If that is not enough, the latest are kept and the message counts the changes whose comment is
   missing.
2. Diffs: of the changes with a comment, then of the last change of every file, then of the others in order. Lines are
   cut at 500 characters, and long diffs show the start of both the removed and the added lines.
3. What is not shown, up to 2,500 characters: the number of changes per file and whether they were undone, deleted, or kept
   as the user's version. Files that don't fit are counted, and the agent is told to read any file again before editing it.
   Paths over 500 characters lose their start.

The changes that are shown stay in the order in which they were rejected. Text that is cut says how much is missing.

No text can open a Markdown block that swallows the rest of the message: a fence is longer than any run of backticks in
its diff, further lines of a comment are indented by four spaces, line breaks in a path become spaces, and a path that
starts with a backtick, `~` or `<` gets `./` in front.

## Unsaved changes

`text` in an `act` is treated as an edit of yours made just before the action, and pi writes the result. So resolving a
change also saves the buffer, without running format-on-save.

When the file changes on disk while the buffer has unsaved changes, Neovim reloads it and puts the unsaved changes back
with a three-way merge. Where the two overlap, the buffer keeps your text, still unsaved, and you get a warning. Undo
then goes back to the reloaded file at most, so it never takes back an edit of the agent.
