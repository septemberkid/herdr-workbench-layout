import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, exec, focused, home, panes, spaces, theme, window } from "herdr";

const short = cwd => {
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
};

// `git status --porcelain=v2 --branch`: "# branch.ab +A -B" for ahead/behind, any other non-# line is a changed path.
const parseStatus = out => {
  let dirty = 0, ahead = 0, behind = 0;
  for (const line of out.split("\n")) {
    if (!line) continue;
    if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) { ahead = Number(m[1]); behind = Number(m[2]); }
    } else if (!line.startsWith("#")) dirty++;
  }
  return { dirty, ahead, behind };
};

// Where the focused pane is: folder, git branch, its machine and how many panes its tab has.
function current() {
  const pane = panes().find(p => p.pane === focused()?.pane);
  if (!pane) return null;
  const machine = spaces().find(s => s.tabs.some(tab => tab.id === pane.tab))?.machine ?? null;
  return {
    cwd: pane.cwd, branch: pane.branch, machine,
    count: panes().filter(p => p.tab === pane.tab).length,
    key: `${machine ?? ""}|${pane.cwd}`,
  };
}

export default class WorkbenchFooter extends View {
  init(_props, cx) {
    this.git = null; // { key, dirty, ahead, behind } for the folder it was read in
    this.copied = null;
    this.busy = false;
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(4000, cx => this.refresh(cx));
  }

  async refresh(cx) {
    if (this.busy || !window()?.visible) return;
    const now = current();
    if (!now?.cwd || !now.branch) {
      if (this.git) { this.git = null; cx.notify(); }
      return;
    }
    this.busy = true;
    try {
      const r = await exec("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch"],
        { cwd: now.cwd, on: now.machine, timeout: 8000 });
      this.git = r.code === 0 ? { key: now.key, ...parseStatus(r.stdout) } : null;
    } catch {
      // A machine that is away or a missing git: the footer falls back to the branch name alone.
      this.git = null;
    } finally {
      this.busy = false;
    }
    cx.notify();
  }

  copy(text, what, cx) {
    cx.write_to_clipboard(text);
    this.copied = what;
    cx.notify();
    cx.timer.after(1200, cx => { this.copied = null; cx.notify(); });
  }

  render() {
    const t = theme();
    const now = current();
    const cwd = now?.cwd;
    const git = now && this.git?.key === now.key ? this.git : null;
    const sep = () => div().w(1).h(12).flex_none().bg(t.border);
    const chip = (id, text, tip, action) => h_flex().id(id).min_w(0).gap(6).items_center().rounded(5).px(4).cursor_pointer()
      .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click(action).child(text);
    return h_flex().size_full().px(8).gap(10).items_center().text_size(12).text_color(t.dim)
      .when(Boolean(cwd), el => el.child(chip("footer-path", h_flex().min_w(0).gap(6).items_center()
        .child(svg("mods/workspace-chrome/folder.svg").size(13).flex_none())
        .child(div().min_w(0).truncate().child(this.copied === "path" ? "Copied" : short(cwd))),
        cwd, (_e, cx) => this.copy(cwd, "path", cx)).flex_1()))
      .when(!cwd, el => el.child(div().flex_1()))
      .when(Boolean(now), el => el.child(h_flex().flex_none().gap(10).items_center()
        .child(div().child(`${now.count} ${now.count === 1 ? "pane" : "panes"}`))
        .child(sep())
        .child(h_flex().gap(6).items_center()
          .child(svg(`mods/workspace-chrome/${now.machine ? "server" : "monitor"}.svg`).size(13).flex_none())
          .child(div().child(now.machine ?? "This computer")))))
      .when(Boolean(now?.branch), el => el.child(sep()).child(h_flex().flex_none().max_w(320).gap(8).items_center()
        .child(chip("footer-branch", h_flex().min_w(0).gap(6).items_center()
          .child(svg("mods/workspace-chrome/git-branch.svg").size(13).flex_none())
          .child(div().min_w(0).truncate().text_color(t.muted).child(this.copied === "branch" ? "Copied" : now.branch)),
          now.branch, (_e, cx) => this.copy(now.branch, "branch", cx)))
        .when(Boolean(git), el => el.child(h_flex().flex_none().gap(7).items_center().text_size(11.5)
          .when(git.dirty === 0, el => el.child(div().text_color(t.done).tooltip("Working tree clean").child("✓")))
          .when(git.dirty > 0, el => el.child(div().text_color(t.blocked).tooltip(`${git.dirty} changed`).child(`●${git.dirty}`)))
          .when(git.ahead > 0, el => el.child(div().tooltip("Commits to push").child(`↑${git.ahead}`)))
          .when(git.behind > 0, el => el.child(div().tooltip("Commits to pull").child(`↓${git.behind}`)))))));
  }
}
