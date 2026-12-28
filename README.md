# pi-pnut-approval

Review what a [pi](https://github.com/earendil-works/pi) agent changed, one change at a time, as an inline diff in your own Neovim. It works like Keep and Undo in Cursor and VS Code Copilot: edits reach the disk at once and the agent keeps working. Keep leaves a change as it is, Undo takes it back.

The review opens in a floating [Rex](https://www.superlogical.com/rex) pane, in the real files, with your config, theme and LSP. The files stay editable.

```sh
pi install git:github.com/mqinville/pi-pnut-approval
```

Needs pi in a Rex pane, and Neovim 0.12.

## Use

`/review` turns it on or off for the session. It is off by default. While it is on, pi shows what is pending, such as `review: 3 changes in 2 files`, and a box above the chat input lists the files with the lines added and removed. `ctrl+alt+r` opens the pane at the first change; in fullscreen mode, clicking a file in the box opens it there.

The box also has **Keep all** and **Undo all** buttons, for fullscreen mode. `/review keep` and `/review undo` do the same anywhere. Undo all asks first. A file that changes in the meantime is left pending. The same goes for turning review off with changes pending: it then stays on, and `/review` asks again.

**Undo all skips files with unsaved edits in the review pane**, even hidden buffers. If Pi can't check the pane, it leaves the changes pending. Save or undo your draft there, then try again. `ctrl+alt+r` also takes you back to unsaved work when nothing is pending, even after review is off.

| Key (review pane only) | Action |
|---|---|
| `]r` / `[r` | next / previous change, across files |
| `<leader>ra` / `<leader>rr` | keep / undo change |
| `<leader>rc` | undo with a comment for the agent |
| `<leader>rA` / `<leader>rR` | keep / undo whole file |
| `<leader>rl` | list pending files |
| `<leader>rq` | minimize the pane and return to the chat |
| `<leader>r?` | help: all these keys, as they are typed with your leader |

A line above the text shows where you are, such as `Change 2/4 · file 1/3`, and the main keys. It counts what is still pending in all files, so the totals go down as you go. It is Neovim's `winbar`, set only in windows with a reviewed file. If you use a winbar yourself, that stays, and the same hint is shown above each change instead.

Keep and Undo act on the change under the cursor, then move to the next one. If you had edited the change, or the agent created the file, that line and the label beside the change say what Undo does there, such as `undo deletes file`. In reviewed files these keys go before mappings of your own.

Undo in the review is not Neovim's `u`: `u` takes back your own typing, see below.

## What to expect

- **The diff is not against git.** It starts from the file as it was just before the agent first touched it, so your uncommitted work is not in it.
- **Your own edits are not reviewed and survive Undo.** Where one overlaps the undone change, your text stays and you get a warning. The whole change then stays as you left it, including lines of the agent around your edit. If the agent then overwrites your text, the diff shows your text as the old lines, and Undo restores it.
- **Nothing happens to text you have not seen.** If the file changed since it was shown, Keep and Undo refuse and show it again.
- **Undoing a file the agent created deletes it**, unless you edited it.
- **Unsaved changes are kept** when the agent edits the same file. If the pane doesn't know what a draft was based on (for example, a file over 10 MB edited before its first review), it leaves the buffer alone and explains how to keep a copy. Keep and Undo **in the pane** also save that file's unsaved changes, without format-on-save.
- **Pi counts changes on disk.** If you manually undo the last change in a buffer, `:w` resolves it on disk. Until then, Pi still counts it, and `u` can bring the diff back.
- **Neovim's own undo (`u`) does not take back the agent's edits.** When the agent edits a file that is open in the pane, undo history starts again from there. After an Undo in the review, `u` does bring the agent's text back, as an unsaved edit of yours.
- **The agent is told what you undid in the review**, with your comment: at its next step while it works, otherwise with your next message. This never starts a turn. Feedback is limited to 16,000 characters, with priority given to comments and a summary of omissions.
- **Pending changes are saved with the session.** They survive `/reload`, closing the pane and restarting pi, and follow a `/fork`.

## Limits

- Only pi's own `edit` and `write` are reviewed. What the agent changes with a shell command counts as an edit of yours, a formatter for example. Subagents are not covered.
- Undoing a new file leaves the folders that were created for it.
- Deleted, renamed and binary files are not reviewed.
- Pending changes do not follow `/wt`.

## Development

`npm test` links the installed pi's packages and runs the tests, which include a real pi session with a scripted model and a real headless Neovim. How the two halves work together is in [docs/protocol.md](docs/protocol.md). Checked with pi 1.11.0, Rex 1.0.1, Neovim 0.12.6 and LazyVim on macOS.
