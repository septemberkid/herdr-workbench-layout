# Workbench layout for Herdr

A three-part window for [Herdr](https://herdr.dev): a sidebar with spaces and agents, tabs and panes in the middle, and a footer with the focused pane's folder and git state.

Built against `herdr-app` 0.1.21 on Linux. The preview image is dark only.

## What is in it

- **Sidebar:** search, spaces, agents, an optional Claude plan usage panel, and the footer with machines and settings.
- **Spaces in folders:** make your own folders and move spaces into them. Folders fold, rename and delete.
- **Agents:** grouped by space with a status label (Running, Idle, Done, Needs you) next to the status icon.
- **Center:** tab bar, panes, and a fixed 28px footer.
- **Footer:** folder (click to copy), pane count, machine, branch (click to copy), and git state: `✓` clean, `●N` changed files, `↑N` to push, `↓N` to pull.

## Files

```
workbench.json              the layout
workbench.svg               the preview shown in Settings
mods/workbench-side/        sidebar parts, with folders
mods/workbench-tabs/        tab bar without the Files and Changes buttons
mods/workbench-usage/       Claude plan usage panel
mods/workbench-footer/      footer
mods/workbench-files/       file browser panel
mods/workbench-git/         git changes panel and the center Review view
scripts/                    check-partial-commit.sh, a throwaway-repo check for the partial commit steps
```

The five `workbench-side`, `workbench-tabs`, `workbench-usage`, `workbench-files` and `workbench-git` mods are clones of Herdr's `sheet-side`, `sheet-tabs`, `claude-plan-usage`, `files` and `changes`. Herdr does not update clones, so they stay as they are here.

## License

MIT, see [LICENSE](LICENSE). It covers `workbench.json`, `workbench.svg`, `mods/workbench-footer`, `mods/workbench-files/menu.js`, `scripts/` and my changes to the clones.

The clones come from Herdr's own mods. The `LICENSE` file shipped with herdr-app 0.1.21 is Apache-2.0, and the modified clone files say so in a header comment. I could not confirm that this license covers the bundled mods, so check it before you redistribute them, and keep Herdr's license text with them if it does.

## Install

Copy the files into the Herdr home folder (`~/.config/herdr-app`, or `$HERDR_APP_HOME`):

```sh
cp workbench.json workbench.svg ~/.config/herdr-app/layouts/
cp -r mods/* ~/.config/herdr-app/mods/
```

Then switch to it:

```sh
herdr-app do layout.switch '{"name":"workbench"}'
```

`ctrl-shift-l` cycles through layouts too. Switch back with `{"name":"main"}`.

### Install with an agent

Herdr writes an `AGENTS.md` into its home folder that tells an agent how the app is built. Give your agent this one line and it can install the layout from GitHub:

```text
Read ~/.config/herdr-app/AGENTS.md, then add this layout: https://github.com/septemberkid/herdr-workbench-layout
```

The layout is in the repo root: `workbench.json`, `workbench.svg`, and the `mods/` folder. The agent has to copy the mods too, and it must run commands on the machine where Herdr runs. Review what it copies before you accept it.

## Options

Settings > Look, in the Workbench card:

- **Space marks:** `Initial` (a colored square with the first letter) or `Color dot`. Default is `Initial`.
- **Claude plan usage:** shows or hides the usage panel. Default is on.

## Files panel

A file browser for the focused pane's folder, on the right of the panes. It is hidden at start. Two buttons at the right end of the tab bar, next to the window buttons, show the Files or the Git view in it. Clicking the active button hides the panel. There is no setting for it.

- **Git marks:** files show `?` (untracked), `A` (staged as new), `M`, `D` or `U`. The Git panel uses the same letters. A folder shows a `●` in the color of the most urgent mark inside it, so changes show while the folder is folded.
- **Search:** matches file names across the whole folder (all words must match, case-insensitive). Clicking a result opens the preview. Search needs `sh` and uses `git ls-files` when it can, so it does not work on Windows without WSL. Outside a git repo it looks eight folders deep and skips `node_modules` and `.cache`.
- **Right-click menu:** a folder gets Open folder (for the root folder, click the folder icon in the header, or right-click the header or the empty space below the tree), a file gets Open plus the apps registered for its type. Remote spaces get no menu, because the app would open on this computer. How it works per system:
  - Linux: `xdg-open`, and `gio` and `gtk-launch` for the app list.
  - macOS: `open`. No app list, since macOS has no command for it.
  - Windows: `explorer`, `start`, and the system's Open with dialog. Not available when Herdr uses WSL.
  - Only Linux was tested.
- **Editing:** Save with `ctrl-s` (or `cmd-s`) or the Save chip. Saving is refused when the file changed on disk since it was opened, and a Reload button shows up. Files from remote machines and files over 400 KB are read-only, and so is anything that `writeTextFile` cannot write. Leaving a file with unsaved edits asks you to press the back arrow twice. If focus moves to a pane in another folder, the edits are kept and come back when you return, unless the file changed on disk in the meantime.
- **Open in the center:** while a file is open, the expand button at the right of the panel header moves the editor to the whole center and hides the terminal panes until you press Close. The panel keeps its tree, so you can pick the next file there. Save, Read-only and the unsaved-edits rules are the same. With unsaved edits, clicking another file in the tree asks you to click it again before it drops them. Close returns the editor to the panel with the edits kept. Opening Review closes the editor and the other way round. The editor belongs to the Files panel, so keep that panel on Files: if you switch it to Git, the center keeps the last state and Close still works.

## Git panel

The second view of the same side panel, for the focused pane's repo: changed files as a folder tree (folders fold, and a chain of single folders shows as `a/b`) with status and `+`/`-` counts, the diff of the selected file (the list and the diff start at 40/60, drag the line between them to resize, double-click it to reset), and a commit box with a multi-line message (Enter adds a line, only the Commit button commits). Every file and folder has a checkbox (a folder is checked when all its files are, and the one in the header does all of them). Tracked changes start checked and untracked (`?`) files start unchecked. With everything checked, Commit runs `git add -A` and `git commit`. With some unchecked it runs `git add -A -- <checked files>` and `git commit --only -- <checked files>`, so other staged changes stay out of the commit. The first commit of a repo needs every file checked, so check the untracked files first. The header has icon buttons for Pull and Push, with the label and commit count in the tooltip. The first one is a smart button: it runs `git fetch` while the branch is not behind its upstream (the icon is two arrows in a circle), and `git pull --ff-only` once it is (arrow down), so it never merges or rebases. Push runs a plain `git push` (never forced) and is enabled when there are commits ahead. **Suggest message with agent** sits above the Commit buttons. It lists the running agents, and the one you pick gets a prompt with the repo path and the checked files, asking for a Conventional Commits message. The agent writes the message to `.git/herdr-commit-msg`, and the panel fills the message box with it (replacing what was there), waiting up to 2 minutes. It uses `hc send <agent> <prompt>` and only for an idle or done agent, so a busy one is refused and a toast says why. If the agent is not allowed to write inside `.git`, nothing arrives and the toast says so. The cleanup uses `rm -f`, so this does not work on Windows without WSL. Every commit, fetch, pull and push posts a toast with the result, and failures also show git's own message under the diff. **Commit and Push** commits and then pushes. If the push fails, the commit is kept and the message says so. A branch without an upstream fails with git's own message. The header has two tabs, **Changes** and **History**. History lists the last 100 commits of `HEAD` (subject, short hash, author, age), with a Load more row for older ones. Click a commit to open its files as the same folder tree with `+`/`-` counts, then click a file to see its diff in the lower area. Click again to close. The list loads when you switch to the tab, so a new commit or pull shows after you switch away and back. A merge commit shows no files, and History covers the current branch only.

The expand button in the Git panel header opens **Review**: the diff of the selected file (or history commit file) takes the whole center and the terminal panes are hidden until you press Close. It shows a **Split** view (removed lines on the left, added on the right, each side cut at its edge) or a **Unified** one, which scrolls sideways for long lines. Pick files in the panel on the right as usual. Review reads the panel's diff, so keep the Git panel open: if you hide the panel or switch it to Files, Review keeps the last diff and Close still works. The Review node and the `main` pane area swap through `layout.show` and `layout.hide`, so the choice is saved with the layout.

History has a search box above the list. It matches the subject, author and the start of the hash, ignoring case, and filters the latest 2000 commits of `HEAD` (the list says so when it hits that limit). **Ask agent about this commit** appears under the list once a commit is open. It shows the agents that are running, and picking one sends it a prompt with the repo path, the commit's hash, subject and author, and a request to run `git show`, explain the change and flag risks. The diff is not pasted, so the agent needs access to the repo. It runs `hc send <agent> <prompt>` and only for an idle or done agent, so one that is working or waiting on a dialog is refused and a toast says why.

## Claude plan usage panel

The panel reads `~/.claude/state/herdr-usage.json`. Claude Code has to write that file, through a status line command:

1. Copy `mods/workbench-usage/herdr-usage-statusline.py` to `~/.claude/hooks/herdr-usage-statusline.py`.
2. Set it as the `statusLine` command in your Claude Code settings.

The mod also needs `python3`. Until Claude has answered once, the panel says "Waiting for a Claude response…".

The panel block is hidden by default in the layout file and the option turns it on. If `mods/workbench-usage` is missing, the Herdr docs say a hidden block with an absent mod is optional, so the layout should still load without it. This was not tested.

## Using folders

- **New folder:** the folder icon next to the plus in the Spaces heading.
- **Move a space:** right-click the space and choose Move to folder, or drag it onto a folder header. Dropping it on another space also joins that space's folder.
- **Rename or delete:** right-click the folder header. Deleting a folder keeps its spaces.
- **Fold:** click the header.

Folders are stored in Herdr's shared state under `workbench.folders`. Entries for spaces that were closed are not cleaned up.

## Known limits

- Reordering spaces by drag inside a folder is not tested thoroughly.
- The git status in the footer polls every 4 seconds and runs `git status` in the focused pane's folder, on the pane's machine for remote spaces. Very large repos can make it slow.
- Folders do not show in the narrow rail mode. Spaces are only ordered by folder there.
- Only tested on Linux with the dark theme.
