# pi-pnut-approval

Review what a [pi](https://github.com/earendil-works/pi) agent changed, one change at a time, as an inline diff in your own Neovim. It works like Keep and Undo in Cursor and VS Code Copilot: edits reach the disk at once and the agent keeps working; accepting keeps a change, rejecting reverts it.

The review opens in a floating [Rex](https://www.superlogical.com/rex) pane, in the real files, with your config, theme and LSP. The files stay editable.

```sh
pi install git:github.com/mqinville/pi-pnut-approval
```

Needs pi in a Rex pane, and Neovim 0.12.

## Use

`/review` turns it on or off for the session. It is off by default. While it is on, pi shows what is pending, such as `review: 3 changes in 2 files`, and a box above the chat input lists the files with the lines added and removed. `ctrl+alt+r` opens the pane at the first change; in fullscreen mode, clicking a file in the box opens it there.

The box also has **Keep all** and **Undo all** buttons, for fullscreen mode. `/review keep` and `/review undo` do the same anywhere. Undo all asks first. A file that changes in the meantime is left pending. The same goes for turning review off with changes pending: it then stays on, and `/review` asks again.

| Key (review pane only) | Action |
|---|---|
| `]r` / `[r` | next / previous change, across files |
| `<leader>ra` / `<leader>rr` | accept / reject change |
| `<leader>rc` | reject with a comment |
| `<leader>rA` / `<leader>rR` | accept / reject whole file |
| `<leader>rl` | list pending files |
| `<leader>rq` | minimize the pane and return to the chat |

Accept and reject act on the change under the cursor, then move to the next one.

## What to expect

- **The diff is not against git.** It starts from the file as it was just before the agent first touched it, so your uncommitted work is not in it.
- **Your own edits are not reviewed and survive a reject.** Where one overlaps the rejected change, your text stays and you get a warning. The whole change then stays as you left it, including lines of the agent around your edit. If the agent then overwrites your text, the diff shows your text as the old lines, and a reject restores it.
- **Nothing happens to text you have not seen.** If the file changed since it was shown, accept and reject refuse and show it again.
- **Rejecting a file the agent created deletes it**, unless you edited it.
- **Unsaved changes are kept** when the agent edits the same file. Accepting or rejecting in a file with unsaved changes also saves them, without format-on-save.
- **Undo (`u`) does not take back the agent's edits.** When the agent edits a file that is open in the pane, undo history starts again from there. After a reject, `u` does bring the text back, as an edit of yours.
- **The agent is told what you rejected**, with your comment: at its next step while it works, otherwise with your next message. A rejection never starts a turn.
- **Pending changes are saved with the session.** They survive `/reload`, closing the pane and restarting pi, and follow a `/fork`.

## Limits

- Only pi's own `edit` and `write` are reviewed. What the agent changes with a shell command counts as an edit of yours, a formatter for example. Subagents are not covered.
- Rejecting a new file leaves the folders that were created for it.
- Deleted, renamed and binary files are not reviewed.
- Pending changes do not follow `/wt`.

## Development

`npm test` links the installed pi's packages and runs the tests, which include a real pi session with a scripted model and a real headless Neovim. How the two halves work together is in [docs/protocol.md](docs/protocol.md). Checked with pi 1.11.0, Rex 1.0.1, Neovim 0.12.6 and LazyVim on macOS.
