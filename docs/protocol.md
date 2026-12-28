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
pending change it goes into that change's `mine`. If there is text of yours in `mine` already that the agent has since
overwritten, the new edit replaces only the parts of it that it overlaps.

A change is dropped when the file has the baseline again, for example because you undid it by hand. If the *agent* puts
the baseline back over text of yours, the change stays, with the same lines in `base` and `last`: accepting it keeps the
baseline, rejecting it restores `mine`. Both ranges can even be empty, when the agent removes a line that you had edited.

The changes are carried along with each edit. Comparing `base` with the file again could pair the lines differently and
show a line of yours as the agent's.

The state is saved in `artifacts/<session id>/review/state.json` beside the pi session. It belongs to the files on
disk, not to a branch of the conversation, so `/tree` does not change it.

A `state.json` that can't be read is moved to `state.json.bad`, or `state.json.bad.1` and so on if that exists, and the
warning says where. These files are never removed or replaced, and stay there on a `/fork`. If the move fails, nothing
is saved over the old file. The same goes for a link, a folder or a file of another user with the name `state.json` or
`state.json.new`: pi does not read, replace or remove it, and warns that the review is not saved. An empty review removes its own
`state.json`, and the folder only if nothing else is in it.

## Keep all, Undo all and turning off

- What gets settled is what was pending when the question was asked (`snapshot`), for Keep all without a question when it
  was pressed. Every edit makes a new record, so a file whose record is another one by then has changed: it is left
  pending, and so is a file that was added. Before the question of `/review`, pi reads the files once more, so edits of
  yours made until then are part of it.
- Review stays on while the answer is carried out. It goes off only if nothing is pending after that: pi waits for writes
  that have begun, checks, and switches off in the same synchronous step. So an edit is either recorded with review on,
  or made after it went off. If something is left, review stays on and says so.
- Rejecting leaves files alone that have unsaved text in the pane, see "Unsaved text and Undo all".
- If writing a file fails halfway, pi puts the old text back. If that fails too, what is missing counts as an edit of the
  agent, so rejecting still restores it.
- A pending file that can't be read is not settled. The exception is Keep all, if it was already unreadable when `/review`
  asked: keeping it does not touch it, and otherwise review could never go off.
- Baselines of missing files are dropped when review goes off.
- `/reload` and ending the session wait for a settlement that has begun, and for writes, views and actions under way,
  before the last save. They do not wait for a question; its answer does nothing any more.

## Messages

JSON lines over a Unix socket in the temporary folder. pi is the server; its path stays the same across `/reload`, and
Neovim reconnects. After a restart of pi the saved review still has the path of its pane. If nobody listens there any
more, pi does, so that a pane that stayed open with unsaved text connects again.

Neovim → pi. Each request has an `id`, which the reply repeats.

| Message | |
| --- | --- |
| `{t:"view", path, disk, text?}` | Ask for the changes in a file. `disk` is the SHA-256 of the disk content the buffer is based on; `text` is the buffer if it has unsaved changes. |
| `{t:"act", path, token, action, scope, change?, text?, comment?}` | `action` is `accept` or `reject`, `scope` is `change` or `file`, `change` is an index into the view. |
| `{t:"hide"}` | Minimize the pane and focus pi. |
| `{t:"dirty"}` | Reply to `close`: there are unsaved changes, so Neovim stays. |
| `{t:"checked", check, dirty}` | Reply to `check`, with its number. |
| `{t:"drafts", files:[{path, reverted?}]}` | The buffers with unsaved text, on connecting and when that changes. `reverted`: that text has none of the pending changes of the file any more. Only for display. |

pi → Neovim.

| Message | |
| --- | --- |
| `{t:"state", files:[{path, label, changes}]}` | On connecting and after every change to the review. |
| `{t:"open", path?}` | Go to the first pending change, or to the first one in that file. |
| `{t:"open", draft:true}` | Go to a buffer with unsaved text. Sent when nothing is pending. |
| `{t:"check", check, path?}` | Is there unsaved text of this file, or of any? The number is not called `id`, because Neovim would take that for the reply to a request of its own. |
| `{t:"close"}` | Quit, unless there are unsaved changes. |
| reply to `view` | `{token, changes, created, onDisk, disk?, missing?, error?}`. `onDisk` is the number of changes without the unsaved text. `disk` is the file's text, sent when the hash differs. |
| reply to `act` | `{ok, disk?, missing?, kept?, stale?, error?}`. `kept`: text of yours overlapped the rejected change and was kept. |

A change is `{start, count, old, mine, keeps?}`: `count` lines from `start` (0-based), which a reject replaces with the
text `old`. That is the baseline, or your text if `mine` is true. `keeps` is true if your text is what the file has there
already: a reject then changes nothing, so the pane draws no removed lines. The label of a change with `mine` says which
of the two it is. For a new file without edits of yours `old` is empty, and a reject deletes the file.

`old` is always what a reject leaves, not what the agent replaced. Where the two differ, the baseline is not shown.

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
then goes back to the reloaded file at most, so it never takes back an edit of the agent. If the agent converted a whole
file between LF and CRLF and the draft still uses the original endings, the merge uses the new disk line endings.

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

### Unsaved text and Undo all

The Undo all button, `/review undo` and turning off with Undo all ask the pane about each file, inside the file's mutation queue
and right before the file is read for the last time. Neovim looks at all loaded buffers of the file: hidden ones, those
opened through a link, and those marked as unmodified whose text differs from the file. A file with unsaved text stays
pending. Nothing is saved for the user. Keep all does not ask, because it does not write.

| The pane | A reject |
| --- | --- |
| Every connected pane answers `dirty: false` | goes on |
| One answers `dirty: true` | leaves the file pending |
| No answer within a second, a wrong one, or the connection closes | leaves this file and the rest pending |
| Not connected, but Rex finds its block or can't say | the same, after waiting up to 2 seconds for it to connect |
| Not connected, and Rex says that the block does not exist in any session | goes on |
| There never was one | goes on |

A pane from before an update does not know `check`, so it counts as not answering. Text typed between the answer and the
write, some milliseconds later, is not seen by pi, but it is still in the buffer.

A pane with unsaved text, or one that does not answer, is never forgotten: it stays in the saved review when review goes
off, over `/reload` and when pi quits, and pi keeps listening for it. With nothing pending, the shortcut shows it if it
has unsaved text or does not say, and never starts a new one. While review is off it is closed when it is minimized
without unsaved text.

### Changes that are undone by hand

If the unsaved text has none of the changes of a file any more, there is nothing to draw, but the file on disk still has
them. They stay pending. The pane says so when it happens, when it goes to the file and instead of accepting or
rejecting, and the box above the chat input marks the file. Saving resolves the changes, and undoing the edit draws them
again.
