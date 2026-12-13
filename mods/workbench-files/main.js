// Based on Herdr's files mod 0.1.21 (Apache-2.0). Modified: workbench styling, search, editor, open menu, folder button. A lazy file browser for the focused pane's folder, with bounded read-only previews.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input } from "gpui-base";
import { EntryMenu, openMenu, launch, menuAvailable } from "./menu.js";
import { spaces, panes, focused, exec, readTextFile, writeTextFile, watchFolder, theme, settings, window, props, run, layout } from "herdr";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();
// The editor block in the center is a second copy of this view: it renders the panel copy's editor through here.
const hub = globalThis[Symbol.for("herdr.workbenchFiles.hub")] ??= { panel: null };
const findNode = (node, id) => node?.id === id ? node : (node?.children ?? []).reduce((hit, child) => hit ?? findNode(child, id), null);
const chipEl = (t, id, label, color, action) => div().id(id).flex_none().h(20).px(7).flex().items_center().rounded(6).text_size(11).font_medium()
  .text_color(color).bg(color + "24").when(Boolean(action), el => el.cursor_pointer().hover(s => s.bg(color + "38")).on_click((_e, cx) => action(cx))).child(label);

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;
const EDIT_MAX = 400000;
const INDEX_MAX = 50000, RESULTS_MAX = 200;
// Outside a git repo `git ls-files` fails, so fall back to find. Unreadable dirs make find exit 1, hence the `true`.
const INDEX_SCRIPT = 'git ls-files -z --cached --others --exclude-standard 2>/dev/null || { find . -maxdepth 8 \\( -name .git -o -name node_modules -o -name .cache \\) -prune -o -type f -print0 2>/dev/null; true; }';

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    // The same mod is the right-click popup for a row.
    if (props()?.menu === "entry") { this.entryMenu = new EntryMenu(cx); return; }
    if (props()?.part === "editor") {
      this.editorView = true; this.handle = cx.focus_handle();
      // Identity check on the panel's state: the panel owns the editor, this copy only draws it.
      cx.timer.every(200, cx => {
        const p = hub.panel, seen = [p, p?.file, p?.code, p?.dirty, p?.saving, p?.saveError, p?.fileError, p?.editable, p?.switchTo];
        if (!this.seen || seen.some((v, i) => v !== this.seen[i])) { this.seen = seen; cx.notify(); }
      });
      return;
    }
    hub.panel = this;
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.query = ""; this.index = null; this.indexing = false; this.indexError = null; this.indexLimited = false;
    this.searchFocused = false;
    this.search = InputState.new({ placeholder: "Search files" });
    this.search.on("change", (_e, cx) => { this.query = this.search.value(); cx.notify(); });
    this.search.on("focus", (_e, cx) => { this.searchFocused = true; cx.notify(); });
    this.search.on("blur", (_e, cx) => { this.searchFocused = false; cx.notify(); });
    this.refresh(cx);
    cx.timer.every(500, cx => {
      this.refreshIfDue(cx);
      // The center editor can be opened or closed from the layout: redraw when it flips.
      const wide = this.expanded();
      if (wide !== this.wideSeen) { this.wideSeen = wide; cx.notify(); }
    });
  }

  // A shown node may carry no `hidden` key at all, so test for a node that is not hidden.
  expanded() { const node = findNode(layout(), "editor"); return Boolean(node) && !node.hidden; }

  toggleEditor() {
    const opening = Boolean(findNode(layout(), "editor")?.hidden);
    // Review and the editor share the center, so opening one closes the other.
    if (opening) run("layout.hide", { id: "review" });
    run(opening ? "layout.show" : "layout.hide", { id: "editor" });
    run(opening ? "layout.hide" : "layout.show", { id: "main" });
  }

  // With the tree beside an open file, a click on another file would drop unsaved edits: ask once first.
  pickFile(path, cx) {
    if (this.expanded() && this.dirty && path !== this.file && this.switchTo !== path) { this.switchTo = path; cx.notify(); return; }
    this.show(path, cx);
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        // Unsaved edits ride along, so clicking a pane in another folder does not throw them away.
        const draft = this.dirty && this.code ? { text: this.code.value(), disk: this.disk } : null;
        this.saved.set(this.context.key, { folders: this.folders, file: this.file, draft });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0 }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.error = null; this.limited = false;
      this.loading = false;
      this.index = null; this.indexError = null; this.indexLimited = false; this.results = null;
      if (this.query) { this.query = ""; this.search.set_value(""); }
      if (saved?.file) this.show(saved.file, cx, saved.draft);
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.trim();
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[under(root, entry.slice(3))] = xy === "??" ? "?" : xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        // Files were added or removed, so the search index is stale.
        if (dirtyAtListing) this.index = null;
        this.marks = marks; this.error = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  show(path, cx, draft = null) {
    this.code?.release(); this.code = null; this.file = path; this.fileError = null;
    this.disk = null; this.dirty = false; this.editable = false; this.saveError = null; this.confirmBack = false; this.switchTo = null;
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(under(root, path), { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
        // Remote files and truncated previews stay read-only: writeTextFile is local only, and a truncated save would eat the tail.
        this.editable = !on && text.length <= EDIT_MAX;
        this.disk = text;
        this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: !this.editable,
          value: text.length > EDIT_MAX ? text.slice(0, EDIT_MAX) + "\n… (file truncated)" : text,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
        // Put the draft back only if the file is as we left it, or saving would overwrite someone else's change.
        if (draft && this.editable) {
          if (draft.disk === text) { this.code.set_value(draft.text); this.dirty = true; }
          else this.saveError = "Your unsaved edits were dropped because the file changed on disk";
        }
        this.code.on("change", (_e, cx) => {
          const dirty = this.editable && this.code.value() !== this.disk;
          if (dirty !== this.dirty) { this.dirty = dirty; this.confirmBack = false; this.switchTo = null; cx.notify(); }
        });
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  save(cx) {
    if (!this.editable || !this.dirty || this.saving || !this.code) return;
    const path = this.file, context = this.context, text = this.code.value(), expected = this.disk;
    this.saving = true; this.saveError = null;
    cx.spawn(async cx => {
      try {
        // expected makes the write fail if the file changed on disk since we read it.
        await writeTextFile(under(this.root, path), text, expected);
        if (this.file === path && this.current(context)) { this.disk = text; this.dirty = this.code.value() !== text; }
      } catch (e) { if (this.file === path) this.saveError = `Not saved: ${String(e).replace(/^Error:\s*/, "")}`; }
      finally { this.saving = false; cx.notify(); }
    });
  }

  back(cx) {
    if (this.dirty && !this.confirmBack) { this.confirmBack = true; cx.notify(); return; }
    this.show(null); cx.notify();
  }

  loadIndex(cx) {
    const context = this.context;
    if (!context?.cwd || this.indexing) return;
    this.indexing = true;
    cx.spawn(async cx => {
      try {
        const r = await exec("sh", ["-c", INDEX_SCRIPT], { cwd: context.cwd, on: context.on });
        if (!this.current(context)) return;
        if (r.code !== 0) throw new Error(r.stderr || "Cannot list files");
        const paths = r.stdout.split("\0").filter(Boolean).map(f => f.startsWith("./") ? f.slice(2) : f);
        this.indexLimited = paths.length > INDEX_MAX;
        this.index = paths.slice(0, INDEX_MAX);
        this.indexError = null;
      } catch (e) { if (this.current(context)) this.indexError = String(e); }
      finally { this.indexing = false; cx.notify(); }
    });
  }

  matches() {
    const q = this.query.trim().toLowerCase();
    if (!q || !this.index) return [];
    if (this.results?.index === this.index && this.results.q === q) return this.results.list;
    const terms = q.split(/\s+/), found = [];
    for (const path of this.index) {
      const low = path.toLowerCase();
      if (!terms.every(term => low.includes(term))) continue;
      const base = low.slice(low.lastIndexOf("/") + 1);
      found.push({ path, rank: terms.every(term => base.includes(term)) ? 0 : 1 });
    }
    found.sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path));
    const list = found.slice(0, RESULTS_MAX).map(f => f.path);
    this.results = { index: this.index, q, list, total: found.length };
    return list;
  }

  resultRows(t) {
    return this.matches().map(path => {
      const cut = path.lastIndexOf("/"), name = path.slice(cut + 1), dir = cut >= 0 ? path.slice(0, cut) : "";
      const mark = this.marks[under(this.root, path)];
      return h_flex().id(`found-${path}`).h(28).flex_none().px(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.rowMenu(path, false)?.(); })
        .on_click((_e, cx) => this.pickFile(path, cx))
        .child(svg("mods/workbench-files/file.svg").size(14).flex_none().text_color(t.muted))
        .child(div().flex_none().max_w(160).truncate().child(name))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(dir))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : mark === "?" ? t.muted : t.blocked).child(mark)));
    });
  }

  // A folder carries the most urgent mark of anything below it, so changes show while it is folded.
  dirMarks() {
    if (this.dirMarkCache?.marks === this.marks) return this.dirMarkCache.map;
    const rank = { U: 4, D: 3, M: 2, A: 1, "?": 0 }, map = new Map();
    for (const [path, mark] of Object.entries(this.marks)) {
      for (let cut = path.lastIndexOf("/"); cut > 0; cut = path.lastIndexOf("/", cut - 1)) {
        const dir = path.slice(0, cut);
        if ((rank[map.get(dir)] ?? -1) < rank[mark]) map.set(dir, mark);
      }
    }
    this.dirMarkCache = { marks: this.marks, map };
    return map;
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path);
      const abs = under(this.root, path), mark = entry.dir ? this.dirMarks().get(abs) : this.marks[abs];
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().when(!entry.dir && this.wideSeen && this.file === path, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.rowMenu(path, entry.dir)?.(); })
        .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.pickFile(path, cx))
        .child(entry.dir ? svg(`mods/workbench-files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/workbench-files/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : mark === "?" ? t.muted : t.blocked).child(entry.dir ? "●" : mark))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  rowMenu(path, dir) {
    if (this.on || !this.root || !menuAvailable()) return null;
    return () => openMenu({ path: path ? under(this.root, path) : this.root, dir }).catch(e => { this.error = String(e); });
  }

  openRoot(cx) {
    if (this.on || !this.root || !menuAvailable()) return;
    cx.spawn(async cx => {
      try { await launch(cx, { path: this.root, dir: true }); }
      catch (e) { this.error = String(e).replace(/^Error:\s*/, ""); cx.notify(); }
    });
  }

  renderEditor(cx) {
    const t = theme(), p = hub.panel, font = settings();
    const chip = (id, label, color, action) => chipEl(t, id, label, color, action);
    const notice = p?.saveError || (p?.switchTo ? "Unsaved changes. Click the file again in the panel to discard them." : null);
    return v_flex().id("editor").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .rounded(12).bg(t.surface).border_1().border_color(t.border).track_focus(this.handle)
      .on_key_down((e, cx) => { if (p?.file && e.key === "s" && (e.modifiers.control || e.modifiers.platform)) { cx.stop_propagation(); p.save(cx); } })
      .child(h_flex().h(38).flex_none().px(14).gap(8).items_center().text_size(12.5).border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_color(p?.file ? t.foreground : t.dim).child(p?.file ?? "Pick a file in the Files panel"))
        .when(Boolean(p?.file) && Boolean(p?.code) && !p.editable, el => el.child(chip("editor-ro", "Read-only", t.dim)))
        .when(Boolean(p?.dirty), el => el.child(chip("editor-save", p.saving ? "Saving…" : "Save", t.accent, cx => p.save(cx))))
        .child(chip("editor-close", "Close", t.foreground, () => (p ?? this).toggleEditor())))
      .when(Boolean(p?.file) && Boolean(notice), el => el.child(h_flex().flex_none().mx(6).my(4).px(10).py(6).gap(8).items_center().rounded(7)
        .bg((p.saveError ? t.ansi1 : t.blocked) + "1f").text_size(11.5).text_color(p.saveError ? t.ansi1 : t.blocked)
        .child(div().flex_1().min_w(0).child(notice))
        .when(Boolean(p.saveError), el => el.child(chip("editor-reload", "Reload", t.foreground, cx => p.show(p.file, cx))))))
      .child(p?.file
        ? (p.code ? Editor.new(p.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
          : div().p(12).text_color(t.dim).child(p.fileError || "Loading file…"))
        : div().p(12).text_color(t.dim).child("No file open"));
  }

  render(cx) {
    if (this.entryMenu) return this.entryMenu.render();
    if (this.editorView) return this.renderEditor(cx);
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme();
    const font = this.code ? settings() : null;
    const bare = props()?.bare === true;
    // Beside the center editor the panel keeps its tree, so the editor is drawn once.
    const wide = this.expanded(), peek = Boolean(this.file) && !wide;
    this.wideSeen = wide;
    const searching = !peek && this.query.trim() !== "";
    if (searching && !this.index && !this.indexing && !this.indexError) this.loadIndex(cx);
    const found = searching ? this.matches() : [];
    const chip = (id, label, color, action) => chipEl(t, id, label, color, action);
    return v_flex().id("files").size_full()
      .on_key_down((e, cx) => {
        // The editor has the keyboard, so its key events bubble up to here.
        if (this.file && e.key === "s" && (e.modifiers.control || e.modifiers.platform)) { cx.stop_propagation(); this.save(cx); }
      }).min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .when(bare, el => el.rounded(12).bg(t.surface).border_1().border_color(t.border))
      .child(h_flex().id("files-head").h(bare ? 38 : 42).flex_none().px(14).gap(8).items_center()
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); if (!peek) this.rowMenu("", true)?.(); })
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .when(peek, el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => this.back(cx)).child("←")))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12.5 : 12).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""))
        .when(!peek && Boolean(this.root) && !this.on && menuAvailable(), el => el.child(div().id("files-open-root").flex_none().size(24).flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Open folder")
          .accessibility_label("Open folder").on_mouse_down("right", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => this.openRoot(cx))
          .child(svg("mods/workbench-files/folder.svg").size(14))))
        .when(Boolean(this.file) && Boolean(this.code) && !this.editable, el => el.child(chip("files-ro", "Read-only", t.dim)))
        .when(this.dirty, el => el.child(chip("files-save", this.saving ? "Saving…" : "Save", t.accent, cx => this.save(cx))))
        .when(peek, el => el.child(div().id("files-expand").flex_none().size(24).flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Open in the center")
          .accessibility_label("Open in the center").on_click(() => this.toggleEditor())
          .child(svg("mods/workbench-files/expand.svg").size(14)))))
      .when(Boolean(this.file) && (this.saveError || this.confirmBack || this.switchTo), el => el.child(h_flex().flex_none().mx(6).mb(4).px(10).py(6).gap(8).items_center().rounded(7)
        .bg((this.saveError ? t.ansi1 : t.blocked) + "1f").text_size(11.5).text_color(this.saveError ? t.ansi1 : t.blocked)
        .child(div().flex_1().min_w(0).child(this.saveError || (this.switchTo ? "Unsaved changes. Click the file again to discard them." : "Unsaved changes. Press ← again to discard them.")))
        .when(Boolean(this.saveError), el => el.child(chip("files-reload", "Reload", t.foreground, cx => this.show(this.file, cx))))))
      .when(!peek, el => el.child(h_flex().flex_none().h(28).mx(6).mb(4).px(8).gap(6).items_center().rounded(7).border_1()
        .border_color(this.searchFocused ? t.accent : t.border).bg(t.background)
        .child(Input.new(this.search).flex_1().min_w(0).text_size(12.5).text_color(t.foreground))
        .when(this.query !== "", el => el.child(div().id("files-search-clear").flex_none().cursor_pointer().text_color(t.dim)
          .hover(s => s.text_color(t.foreground)).on_click((_e, cx) => { this.search.set_value(""); this.query = ""; cx.notify(); }).child("×")))))
      .when(searching, el => el.child(v_flex().id("files-found").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(this.resultRows(t))
        .when(!found.length, el => el.child(div().p(8).text_size(12).text_color(t.dim)
          .child(this.indexError || (this.index ? "No matching files" : "Searching…"))))
        .when(this.results && this.results.total > RESULTS_MAX, el => el.child(div().p(8).text_size(11).text_color(t.dim).child(`Showing the first ${RESULTS_MAX} of ${this.results.total} matches`)))
        .when(this.indexLimited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child(`Search covers the first ${INDEX_MAX.toLocaleString("en-US")} files only`)))))
      .when(!peek && !searching, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6)
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.rowMenu("", true)?.(); }).children(this.rows("", 0, [], t))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(peek, el => el.child(this.code
        ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
        : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")));
  }
}
