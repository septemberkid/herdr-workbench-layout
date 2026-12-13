// Based on Herdr's changes mod 0.1.21 (Apache-2.0). Modified: tree, checkboxes, fetch/pull/push, toasts, workbench styling.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, Scrollbar, v_virtual_list } from "gpui-base";
import { agents, hc, spaces, panes, focused, notify, exec, readTextFile, watchFolder, theme, settings, window, props, run, layout } from "herdr";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();
// The review block is a second copy of this view: it reads the diff from the panel copy through here.
const hub = globalThis[Symbol.for("herdr.workbenchGit.hub")] ??= { panel: null };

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
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
const key = () => JSON.stringify(location());
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

// Keep room for spacing marks and give wide glyphs at least two columns.
function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

// The diff was laid out for 11px text: 20px rows, 7px characters.
const rowHeight = size => Math.ceil(size * 1.8), charWidth = size => size * 0.64;

// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

const PAGE = 100;
// Search reads this many recent commits in one call and filters them here.
const SEARCH_SCAN = 2000;
const clip = (line) => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line;
// Compact age: 5m, 3h, 2d, 4w, 6mo, 1y.
function ago(sec) {
  const s = Date.now() / 1000 - sec;
  for (const [n, u] of [[31536000, "y"], [2592000, "mo"], [604800, "w"], [86400, "d"], [3600, "h"], [60, "m"]]) if (s >= n) return `${Math.floor(s / n)}${u}`;
  return "now";
}

// "done" is an agent that finished its turn and waits for input, so it takes a prompt like "idle".
// Working and blocked agents are refused: typing into them would interrupt a turn or answer a dialog.
async function sendToAgent(agent, prompt) {
  if (agent.status !== "idle" && agent.status !== "done") throw new Error(`The agent is ${agent.status}, try again when it is idle`);
  const r = await hc(["send", agent.address, prompt]);
  if (r.code === 0) return;
  const raw = (r.stderr || r.stdout).trim();
  let message = raw;
  try { message = JSON.parse(raw).error?.message ?? raw; } catch { message = raw; } // hc prints plain text for some errors.
  throw new Error(message);
}

// Numbers each diff line once, so a frame only draws the rows on screen.
function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line }; }
    const kind = line[0];
    if (kind === "-") return { kind, number: old++, text: untab(line.slice(1)) || " " };
    if (kind === "+") return { kind, number: next++, text: untab(line.slice(1)) || " " };
    if (kind === " ") { old++; return { kind, number: next++, text: untab(line.slice(1)) || " " }; }
    return { kind: "", text: line };
  });
}

const findNode = (node, id) => node?.id === id ? node : (node?.children ?? []).reduce((hit, child) => hit ?? findNode(child, id), null);

// Pairs each run of removed lines with the added lines that follow it, so both sides line up.
const splitCache = new WeakMap();
function splitRows(rows) {
  const cached = splitCache.get(rows);
  if (cached) return cached;
  const out = [];
  for (let i = 0; i < rows.length;) {
    const row = rows[i];
    if (row.kind !== "-" && row.kind !== "+") { out.push(row.kind === " " ? { left: row, right: row } : row); i++; continue; }
    const del = [], add = [];
    while (rows[i]?.kind === "-") del.push(rows[i++]);
    while (rows[i]?.kind === "+") add.push(rows[i++]);
    for (let n = 0; n < Math.max(del.length, add.length); n++) out.push({ left: del[n] ?? null, right: add[n] ?? null });
  }
  splitCache.set(rows, out);
  return out;
}

export default class Changes extends View {
  init(_props, cx) {
    if (props()?.part === "review") {
      this.review = true; this.split = true; this.handle = cx.focus_handle();
      // Cheap identity check: the panel swaps its rows array on every load, so a change shows up here.
      cx.timer.every(250, cx => {
        const p = hub.panel, d = p?.tab === "history" ? p.h : p;
        const seen = [p, d?.rows, p?.tab, p?.open, p?.commitFile];
        if (!this.seen || seen.some((v, i) => v !== this.seen[i])) { this.seen = seen; cx.notify(); }
      });
      return;
    }
    hub.panel = this;
    this.ahead = null; this.behind = null; this.hasCommits = false; this.pushing = false; this.pulling = false; this.pullingKind = null;
    this.tab = "changes"; this.h = { rows: [], longest: 0, gutterChars: 4 }; this.resetHistory();
    this.listH = null; this.listBox = 0; this.panelBox = 0; this.drag = null;
    this.picked = new Map(); this.untracked = new Set(); this.folded = new Set(); this.files = []; this.rows = []; this.longest = 0; this.gutterChars = 4; this.message = ""; this.handle = cx.focus_handle();
    this.input = TextareaState.new({ placeholder: "Commit message", rows: 2 });
    this.input.set_auto_grow(2, 8);
    this.input.on("change", (_e, cx) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.input.value();
      if (hadMessage !== Boolean(this.message.trim())) cx.notify();
    });
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.query = ""; this.queryDue = 0; this.searching = false; this.suggesting = false; this.suggestBusy = false;
    this.search = TextareaState.new({ placeholder: "Search commits (message, author, hash)", rows: 1 });
    this.search.on("change", (_e, cx) => {
      const value = this.search.value().replace(/\n/g, "");
      if (value === this.query) return;
      this.query = value; this.queryDue = Date.now() + 300;
      cx.notify();
    });
    this.search.on("focus", (_e, cx) => { this.searching = true; cx.notify(); });
    this.search.on("blur", (_e, cx) => { this.searching = false; cx.notify(); });
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (this.queryDue && this.tab === "history" && Date.now() >= this.queryDue) this.loadHistory(cx);
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading || this.busy) return;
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
          // Remember which files changed, so untracked line counts are not re-read on every refresh.
          if (paths.includes(root) || context.changed.size + paths.length > 5000) { context.changedAll = true; context.changed.clear(); }
          else for (const path of paths) context.changed.add(path);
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

  // One visit to a folder: results from an earlier visit to the same folder are stale too.
  current(context) {
    return this.context === context && key() === context.key;
  }

  refresh(cx, force = false) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      this.context?.watch?.pending?.cancel();
      this.context = { key: next, on, dirtyAt: 0, changed: new Set(), changedAll: false, counts: new Map() }; this.root = null; this.tab = "changes"; this.suggesting = false; this.query = ""; this.queryDue = 0; this.search.set_value(""); this.resetHistory(); this.files = []; this.open = null; this.folded = new Set(); this.picked = new Map(); this.untracked = new Set(); this.ahead = null; this.behind = null; this.hasCommits = false;
      this.setLines([]); this.message = ""; this.input.set_value(""); this.error = null; this.note = null; this.closed = false; this.limited = false;
      this.loading = false;
    }
    // A load left behind in another folder (a slow git, a read that never ends) must not hold this one.
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading || this.busy) return;
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: force || visiting || context.catchUp,
      allowInactive: force || visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (!this.current(context)) return;
        if (top.code !== 0) { this.root = null; this.files = []; this.setLines([]); this.open = null; this.error = "Not a git repository"; return; }
        const root = top.stdout.trim(), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        this.watch(root, context, cx);
        const scan = await repoStatus(root, on, request, cx, () => this.context === context);
        if (!scan || !this.current(context)) return;
        const { status, started, pollAt, watchAt } = scan;
        context.lastStatus = started;
        context.pollAt = pollAt;
        context.watchAt = watchAt;
        // A failed scan still answers the edit that asked for it: retrying at once would spin.
        if (context.dirtyAt <= started) context.dirtyAt = 0;
        if (scan.error) throw scan.error;
        if (status.code !== 0) throw new Error(status.stderr);
        if (request.urgent && request.after > started) context.catchUp = true;
        const entries = status.stdout.split("\0").filter(Boolean), shown = entries.slice(0, 1000);
        const tracked = shown.some(entry => !entry.startsWith("??"));
        const hasHead = tracked && (await git(["rev-parse", "--verify", "HEAD"])).code === 0;
        const stats = {};
        const results = !tracked ? [] : hasHead ? [await git(["diff", "HEAD", "--numstat", "-z", "--no-renames"])] : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
        for (const result of results) {
          if (result.code !== 0) throw new Error(result.stderr);
          for (const entry of result.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            const path = parts.join("\t"), old = stats[path] ?? { add: 0, del: 0 };
            stats[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
          }
        }
        const files = [];
        for (const entry of shown) {
          const xy = entry.slice(0, 2), path = entry.slice(3), fresh = xy === "??";
          const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
          const s = conflict ? "U" : xy.includes("D") ? "D" : fresh ? "?" : xy.includes("A") ? "A" : "M";
          const stat = stats[path] ?? { add: 0, del: 0 };
          files.push({ path, status: s, fresh, ...stat });
        }
        // git numstat skips untracked files, so count their lines here. Capped to keep a refresh fast.
        // Without a folder watch there is no way to know what changed, so everything is read again.
        const rereadAll = context.changedAll || !context.watch, changed = context.changed, counts = new Map();
        context.changed = new Set(); context.changedAll = false;
        await Promise.all(files.filter((f) => f.fresh).slice(0, 200).map(async (f) => {
          const abs = `${root}/${f.path}`, known = context.counts.get(f.path);
          if (known !== undefined && !rereadAll && !changed.has(abs)) { f.add = known; counts.set(f.path, known); return; }
          const text = await readTextFile(abs, { on }).catch(() => null);
          if (text !== null && !text.includes("\0")) { f.add = countLines(text); counts.set(f.path, f.add); }
        }));
        context.counts = counts;
        if (!this.current(context)) return;
        // No upstream (or no commits yet) makes this fail: ahead stays null then.
        const sync = await git(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]);
        const [ahead, behind] = sync.code === 0 ? sync.stdout.trim().split(/\s+/).map(Number) : [null, null];
        // Without an upstream there is no count, but a repo with commits can still push.
        const commits = sync.code === 0 || (await git(["rev-parse", "--verify", "HEAD"])).code === 0;
        if (!this.current(context)) return;
        this.ahead = ahead; this.behind = behind; this.hasCommits = commits;
        this.root = root; this.on = on; this.hasHead = hasHead; this.files = files; this.untracked = new Set(files.filter((f) => f.fresh).map((f) => f.path)); this.limited = entries.length > 1000; this.error = null;
        if (this.open && !files.some((f) => f.path === this.open)) { this.open = null; this.setLines([]); }
        // The first file's diff shows until you pick another.
        if (!this.open && !this.closed && files.length) this.open = files[0].path;
        if (this.open) {
          try { await this.load(this.open, context); }
          catch { if (this.current(context)) this.setLines(["Cannot preview this diff (too large or unreadable)"]); }
        }
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  async load(path, context) {
    const file = this.files.find((f) => f.path === path), root = this.root, on = this.on;
    if (!file) return;
    let lines;
    if (file.fresh || (!this.hasHead && file.status === "A")) {
      const text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
      if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        file.add = countLines(text);
        lines = [`@@ -0,0 +1,${file.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => `+${l}`)];
      }
    } else {
      const r = await exec("git", [...READ, "diff", ...(this.hasHead ? ["HEAD"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
      lines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
    }
    if (this.current(context) && this.open === path) this.setLines(lines.slice(0, 1500).map(line => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line));
  }

  // `into` is the Changes diff by default; History keeps its own so a refresh never overwrites it.
  setLines(lines, into = this) {
    into.rows = diffRows(lines);
    into.longest = Math.max(0, ...into.rows.map(row => displayColumns(row.text)));
    into.gutterChars = Math.max(4, String(Math.max(0, ...into.rows.map(row => row.number ?? 0))).length);
  }

  resetHistory() {
    this.commits = []; this.moreCommits = false; this.hloading = false; this.herror = null;
    this.commitOpen = null; this.commitFiles = []; this.commitFile = null; this.hfolded = new Set(); this.asking = false; this.capped = false;
    this.setLines([], this.h);
  }

  loadHistory(cx, more = false) {
    const context = this.context, root = this.root, on = this.on;
    if (!root || this.hloading) return;
    this.hloading = true; this.herror = null; this.queryDue = 0;
    const q = this.query.trim().toLowerCase(), skip = more && !q ? this.commits.length : 0;
    cx.spawn(async (cx) => {
      try {
        // One extra row tells us whether another page exists.
        const r = await exec("git", [...READ, "log", "-z", `--max-count=${q ? SEARCH_SCAN : PAGE + 1}`, `--skip=${skip}`, "--format=%H%x1f%h%x1f%an%x1f%ct%x1f%s"], { cwd: root, on });
        if (!this.current(context)) return;
        if (r.code !== 0) throw new Error(r.stderr.trim());
        const list = r.stdout.split("\0").filter(Boolean).map((rec) => {
          const [hash, short, author, time, ...subject] = rec.split("\x1f");
          return { hash, short, author, time: Number(time), subject: subject.join("\x1f") };
        });
        if (q) {
          this.commits = list.filter((c) => c.subject.toLowerCase().includes(q) || c.author.toLowerCase().includes(q) || c.hash.startsWith(q));
          this.moreCommits = false; this.capped = list.length >= SEARCH_SCAN;
          return;
        }
        this.capped = false;
        this.moreCommits = list.length > PAGE;
        this.commits = more ? this.commits.concat(list.slice(0, PAGE)) : list.slice(0, PAGE);
      } catch (e) { if (this.current(context)) this.herror = String(e).replace(/^Error:\s*/, ""); }
      finally { if (this.current(context)) this.hloading = false; cx.notify(); }
    });
    cx.notify();
  }

  pickCommit(hash, cx) {
    const context = this.context, root = this.root, on = this.on;
    this.commitFile = null; this.commitFiles = []; this.asking = false; this.setLines([], this.h);
    if (this.commitOpen === hash) { this.commitOpen = null; cx.notify(); return; }
    this.commitOpen = hash;
    cx.spawn(async (cx) => {
      try {
        // Merge commits list nothing here: diff-tree shows no files without -m.
        const r = await exec("git", [...READ, "diff-tree", "--no-commit-id", "--numstat", "-z", "-r", "--root", "--no-renames", hash], { cwd: root, on });
        if (r.code !== 0) throw new Error(r.stderr.trim());
        if (!this.current(context) || this.commitOpen !== hash) return;
        this.commitFiles = r.stdout.split("\0").slice(0, 1000).flatMap((entry) => {
          const [a, d, ...parts] = entry.split("\t");
          return parts.length ? [{ path: parts.join("\t"), add: Number(a) || 0, del: Number(d) || 0 }] : [];
        });
      } catch (e) { if (this.current(context)) this.herror = String(e).replace(/^Error:\s*/, ""); }
      cx.notify();
    });
    cx.notify();
  }

  pickCommitFile(path, cx) {
    const context = this.context, root = this.root, on = this.on, hash = this.commitOpen;
    this.setLines([], this.h);
    if (this.commitFile === path) { this.commitFile = null; cx.notify(); return; }
    this.commitFile = path;
    cx.spawn(async (cx) => {
      let lines;
      try {
        const r = await exec("git", ["--literal-pathspecs", ...READ, "show", "--no-ext-diff", "--no-textconv", "--no-color", "--format=", hash, "--", path], { cwd: root, on });
        if (r.code !== 0) throw new Error(r.stderr.trim());
        const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
        lines = first < 0 ? ["Binary file changed or no text diff"] : all.slice(first);
      } catch { lines = ["Cannot preview this diff (too large or unreadable)"]; }
      if (this.current(context) && this.commitOpen === hash && this.commitFile === path) this.setLines(lines.slice(0, 1500).map(clip), this.h);
      cx.notify();
    });
    cx.notify();
  }

  pick(path, cx) {
    this.open = this.open === path ? null : path; this.setLines([]); this.note = null;
    this.closed = !this.open;
    const context = this.context;
    if (this.open) cx.spawn(async (cx) => {
      try { await this.load(path, context); }
      catch (e) { if (this.current(context) && this.open === path) this.note = `Cannot preview this diff (too large or unreadable): ${e}`; }
      cx.notify();
    });
    cx.notify();
  }

  async git(root, on, args, timeout) {
    const r = await exec("git", args, { cwd: root, on, ...(timeout ? { timeout } : {}) });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
  }

  commit(cx, andPush = false) {
    if (!this.message.trim() || !this.root || this.busy || this.loading || this.pushing || this.pulling || this.context?.key !== key()) return;
    const root = this.root, on = this.on, context = this.context, message = this.message.trim();
    const name = root.split(/[\\/]/).pop();
    const paths = this.selectedPaths(), partial = paths.length < this.files.length;
    if (!paths.length) return;
    if (partial && !this.hasCommits) { this.note = "Check every file for the first commit"; cx.notify(); return; }
    this.busy = true; this.note = null;
    cx.spawn(async (cx) => {
      let committed = false;
      try {
        // Only the checked files: `commit --only` leaves anything else that is staged out of it.
        const steps = partial
          // Literal pathspecs: a file named a[1].txt or *.js must not match other files.
          ? [["--literal-pathspecs", "add", "-A", "--", ...paths], ["--literal-pathspecs", "commit", "-m", message, "--only", "--", ...paths]]
          : [["add", "-A"], ["commit", "-m", message]];
        for (const args of steps) await this.git(root, on, args);
        committed = true;
        if (this.current(context)) { this.message = ""; this.input.set_value(""); }
        if (andPush) {
          this.pushing = true; cx.notify();
          await this.git(root, on, ["push"], 120000);
        }
        notify({ title: andPush ? "Committed and pushed" : "Committed", body: `${name}: ${message.split("\n", 1)[0]}`, level: "success" });
      } catch (e) {
        const reason = String(e).replace(/^Error:\s*/, "");
        if (this.current(context)) this.note = committed ? `Committed, but push failed: ${reason}` : `Commit failed: ${reason}`;
        notify({ title: committed ? "Committed, but push failed" : "Commit failed", body: `${name}: ${reason.split("\n", 1)[0]}`, level: "error" });
      } finally { this.busy = false; this.pushing = false; this.refresh(cx, true); cx.notify(); }
    });
    cx.notify();
  }

  commitButton(id, enabled, icon, label, andPush, t) {
    return div().id(id).h(32).px(10).gap(6).flex_1().min_w(0).flex().items_center().justify_center().rounded(8)
      .bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim).text_size(12)
      .when(enabled, (e) => e.cursor_pointer().hover((s) => s.opacity(0.88)))
      .on_click((_e, cx) => this.commit(cx, andPush))
      .child(svg(`mods/workbench-git/${icon}.svg`).size(14).flex_none()).child(div().truncate().child(label));
  }

  idle() {
    return Boolean(this.root && !this.busy && !this.loading && !this.pushing && !this.pulling && this.hasCommits);
  }

  pushable() { return this.idle() && this.ahead !== 0; }

  // Tracked changes start checked and untracked files start unchecked, until the person clicks them.
  isChecked(path) { return this.picked.has(path) ? this.picked.get(path) : !this.untracked.has(path); }

  selectedPaths() { return this.files.filter((f) => this.isChecked(f.path)).map((f) => f.path); }

  toggleChecked(paths, cx) {
    const allOn = paths.every((p) => this.isChecked(p));
    for (const p of paths) this.picked.set(p, !allOn);
    cx.notify();
  }

  checkbox(id, paths, t) {
    const on = paths.filter((p) => this.isChecked(p)).length;
    const state = on === 0 ? "off" : on === paths.length ? "on" : "mixed";
    return div().id(id).size(14).flex_none().flex().items_center().justify_center().rounded(4).border_1()
      .border_color(state === "off" ? t.dim : t.accent).bg(state === "off" ? t.background : t.accent).text_color(t.solid_foreground).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.toggleChecked(paths, cx); })
      .when(state !== "off", (e) => e.child(svg(`mods/workbench-git/${state === "on" ? "check" : "minus"}.svg`).size(10)));
  }

  // One button: fetch to learn what is behind, then pull once something is. Pull is fast-forward only,
  // so it never merges or rebases on its own.
  pullKind() { return this.behind > 0 ? "pull" : "fetch"; }

  syncable() { return Boolean(this.root && !this.busy && !this.loading && !this.pushing && !this.pulling); }

  sync(cx, kind) {
    if (!(kind === "push" ? this.pushable() : this.syncable()) || this.context?.key !== key()) return;
    const root = this.root, on = this.on, context = this.context;
    if (kind === "push") this.pushing = true; else { this.pulling = true; this.pullingKind = kind; }
    this.note = null;
    const args = { push: ["push"], pull: ["pull", "--ff-only"], fetch: ["fetch"] }[kind];
    const name = root.split(/[\\/]/).pop(), count = kind === "push" ? this.ahead : this.behind;
    const done = { push: "Pushed", pull: "Pulled", fetch: "Fetched" }[kind];
    cx.spawn(async (cx) => {
      try {
        // Plain `git push` never forces, and a branch without upstream fails with git's own hint.
        await this.git(root, on, args, 120000);
        const detail = kind !== "fetch" && count > 0 ? ` (${count} commit${count === 1 ? "" : "s"})` : "";
        notify({ title: done, body: `${name}${detail}`, level: "success" });
      } catch (e) {
        const reason = String(e).replace(/^Error:\s*/, "");
        if (this.current(context)) this.note = `${kind[0].toUpperCase()}${kind.slice(1)} failed: ${reason}`;
        notify({ title: `${kind[0].toUpperCase()}${kind.slice(1)} failed`, body: `${name}: ${reason.split("\n", 1)[0]}`, level: "error" });
      }
      finally { this.pushing = false; this.pulling = false; this.refresh(cx, true); cx.notify(); }
    });
    cx.notify();
  }

  // Folders first, and a folder with one folder inside and no files shows as "a/b".
  treeRows(files = this.files, folded = this.folded) {
    const root = { dirs: new Map(), files: [] };
    for (const f of files) {
      const parts = f.path.split("/"), name = parts.pop();
      let node = root, path = "";
      for (const part of parts) {
        path = path ? `${path}/${part}` : part;
        if (!node.dirs.has(part)) node.dirs.set(part, { path, dirs: new Map(), files: [] });
        node = node.dirs.get(part);
      }
      node.files.push({ file: f, name });
    }
    const total = (node) => [...node.dirs.values()].reduce((n, d) => { const x = total(d); return { add: n.add + x.add, del: n.del + x.del, paths: n.paths.concat(x.paths) }; },
      node.files.reduce((n, { file }) => ({ add: n.add + file.add, del: n.del + file.del, paths: [...n.paths, file.path] }), { add: 0, del: 0, paths: [] }));
    const out = [];
    const walk = (node, depth) => {
      for (const [first, dir] of [...node.dirs].sort((a, b) => a[0].localeCompare(b[0]))) {
        let label = first, last = dir;
        while (!last.files.length && last.dirs.size === 1) {
          const [name, next] = [...last.dirs][0];
          label += `/${name}`; last = next;
        }
        out.push({ dir: true, name: label, path: last.path, depth, ...total(last) });
        if (!folded.has(last.path)) walk(last, depth + 1);
      }
      for (const entry of node.files.sort((a, b) => a.name.localeCompare(b.name))) out.push({ ...entry, depth });
    };
    walk(root, 0);
    return out;
  }

  askAgent(agent, cx) {
    const c = this.commits.find((x) => x.hash === this.commitOpen);
    if (!c) return;
    this.asking = false;
    // The agent reads the diff itself, so a big commit does not turn into a huge paste.
    const prompt = `In ${this.root}, review commit ${c.short} ("${c.subject}") by ${c.author}. Run \`git show ${c.hash}\` to read the change, explain what it does, and flag any risks.`;
    const label = agent.pane_name || agent.title || agent.program.name;
    cx.spawn(async (cx) => {
      try {
        await sendToAgent(agent, prompt);
        notify({ title: "Sent to agent", body: `${label}: ${c.short}`, level: "success" });
      } catch (e) {
        notify({ title: "Could not send to agent", body: `${label}: ${String(e).replace(/^Error:\s*/, "").split("\n", 1)[0]}`, level: "error" });
      }
    });
    cx.notify();
  }

  askBar(t) {
    return v_flex().flex_none().p(10).gap(6).border_t(1).border_color(t.border)
      .child(div().id("ask-agent").h(32).px(10).flex().items_center().justify_center().rounded(8).bg(t.solid).text_color(t.solid_foreground).text_size(12).cursor_pointer().hover((s) => s.opacity(0.88))
        .on_click((_e, cx) => { this.asking = !this.asking; cx.notify(); }).child(this.asking ? "Cancel" : "Ask agent about this commit"))
      .when(this.asking, (e) => e.child(this.agentPicker(t, (a, cx) => this.askAgent(a, cx))));
  }

  agentPicker(t, pick) {
    const list = agents();
    return v_flex().gap(2).children(list.length ? list.map((a) => h_flex().id(`ask-${a.address}`).h(28).px(8).gap(8).items_center().rounded(7).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => pick(a, cx))
      .child(div().flex_1().min_w(0).truncate().child(a.pane_name || a.title || a.program.name))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(`${a.space_name} · ${a.status}`))) : [div().p(8).text_color(t.dim).child("No agents running")]);
  }

  suggestBar(t) {
    const ok = Boolean(this.root && this.selectedPaths().length && !this.busy && !this.loading && !this.suggestBusy);
    return v_flex().gap(6)
      .child(div().id("suggest-message").h(28).px(10).flex().items_center().justify_center().rounded(8).border_1().border_color(t.border).text_size(12)
        .text_color(ok ? t.foreground : t.dim).when(ok, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) => { if (!ok) return; this.suggesting = !this.suggesting; cx.notify(); })
        .child(this.suggestBusy ? "Waiting for agent…" : this.suggesting ? "Cancel" : "Suggest message with agent"))
      .when(this.suggesting && ok, (e) => e.child(this.agentPicker(t, (a, cx) => this.suggestMessage(a, cx))));
  }

  // The agent writes the message to a file inside .git (never part of the working tree) and we poll for it.
  suggestMessage(agent, cx) {
    const root = this.root, on = this.on, context = this.context, paths = this.selectedPaths();
    if (!root || !paths.length || this.suggestBusy) return;
    this.suggesting = false; this.suggestBusy = true;
    const label = agent.pane_name || agent.title || agent.program.name;
    const shown = paths.slice(0, 50).join(", ") + (paths.length > 50 ? ` and ${paths.length - 50} more` : "");
    cx.spawn(async (cx) => {
      let file = null;
      try {
        const dir = await exec("git", ["rev-parse", "--absolute-git-dir"], { cwd: root, on });
        if (dir.code !== 0) throw new Error(dir.stderr.trim());
        file = `${dir.stdout.trim()}/herdr-commit-msg`;
        await exec("rm", ["-f", file], { cwd: root, on });
        const prompt = `In ${root}, write a commit message for these files: ${shown}. Read the changes with \`git diff HEAD\` (or the file itself if it is untracked). Use Conventional Commits, type(scope): subject, imperative and lowercase, with a body only when the why is not obvious. Save only the message, nothing else, to ${file}. Do not commit.`;
        await sendToAgent(agent, prompt);
        let text = null;
        for (let waited = 0; waited < 120000 && this.current(context); waited += 500) {
          await cx.sleep(500);
          text = (await readTextFile(file, { on }).catch(() => null))?.trim() || null;
          if (text) break;
        }
        if (!this.current(context)) return;
        if (!text) throw new Error(`${label} wrote no message within 2 minutes (it may not be allowed to write in .git)`);
        this.message = text; this.input.set_value(text);
        notify({ title: "Commit message ready", body: `${label} filled the message box`, level: "success" });
      } catch (e) {
        notify({ title: "Could not get a commit message", body: String(e).replace(/^Error:\s*/, "").split("\n", 1)[0], level: "error" });
      } finally {
        if (file) await exec("rm", ["-f", file], { cwd: root, on }).catch(() => null); // Leftover is harmless: the next run clears it.
        this.suggestBusy = false; cx.notify();
      }
    });
    cx.notify();
  }

  historyRows(t) {
    const out = [];
    for (const c of this.commits) {
      const open = this.commitOpen === c.hash;
      out.push(v_flex().id(`commit-${c.hash}`).flex_none().px(8).py(4).rounded(7).cursor_pointer().when(open, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.pickCommit(c.hash, cx))
        .child(div().truncate().child(c.subject || "(no subject)"))
        .child(h_flex().gap(8).text_size(11).text_color(t.dim).child(div().flex_none().text_color(t.accent).child(c.short))
          .child(div().flex_1().min_w(0).truncate().child(c.author)).child(div().flex_none().child(ago(c.time)))));
      if (!open) continue;
      for (const row of this.treeRows(this.commitFiles, this.hfolded)) {
        const pad = 22 + row.depth * 14;
        if (row.dir) {
          const folded = this.hfolded.has(row.path);
          out.push(h_flex().id(`hdir-${row.path}`).h(28).flex_none().pl(pad).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { if (!this.hfolded.delete(row.path)) this.hfolded.add(row.path); cx.notify(); })
            .child(svg(`mods/workbench-git/chevron-${folded ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
            .child(svg("mods/workbench-git/folder.svg").size(14).flex_none().text_color(t.muted))
            .child(div().flex_1().min_w(0).truncate().child(row.name))
            .when(row.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${row.add}`)))
            .when(row.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${row.del}`))));
          continue;
        }
        const f = row.file;
        out.push(h_flex().id(`hfile-${f.path}`).h(28).flex_none().pl(pad).pr(8).gap(7).items_center().rounded(7).cursor_pointer().when(this.commitFile === f.path, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.pickCommitFile(f.path, cx))
          .child(div().w(12).flex_none())
          .child(svg("mods/workbench-git/file.svg").size(14).flex_none().text_color(t.muted))
          .child(div().flex_1().min_w(0).truncate().child(row.name))
          .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`)))
          .when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`))));
      }
    }
    if (this.capped) out.push(div().flex_none().px(8).py(4).text_size(11).text_color(t.dim).child(`Searched the latest ${SEARCH_SCAN} commits`));
    if (this.moreCommits) out.push(div().id("history-more").h(28).flex_none().flex().items_center().justify_center().rounded(7).text_size(12).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.loadHistory(cx, true)).child(this.hloading ? "Loading…" : "Load more"));
    return out;
  }

  gutter(size, d = this) { return Math.ceil(d.gutterChars * charWidth(size)) + 2; }

  diffRow({ kind, number, text }, t, size, d) {
    const height = rowHeight(size);
    if (kind === "@") return div().w_full().px(12).h(height).flex_none().truncate().bg(t.raised).text_color(t.dim).child(text);
    return h_flex().w_full().h(height).flex_none().gap(10).when(kind === "+", (e) => e.bg(t.ansi2 + "18")).when(kind === "-", (e) => e.bg(t.ansi1 + "18"))
      .child(div().w(this.gutter(size, d)).flex_none().text_right().text_color(t.dim).child(number === undefined ? "" : String(number)))
      .child(div().flex_1().min_w(0).truncate().child(text));
  }

  toggleReview() {
    const opening = Boolean(findNode(layout(), "review")?.hidden);
    // Review and the file editor share the center, so opening one closes the other.
    if (opening) run("layout.hide", { id: "editor" });
    run(opening ? "layout.show" : "layout.hide", { id: "review" });
    run(opening ? "layout.hide" : "layout.show", { id: "main" });
  }

  splitRow(row, t, size, d) {
    const height = rowHeight(size);
    if (row.kind === "@" || row.kind === "") return this.diffRow(row, t, size, d);
    const half = (side, kind) => h_flex().flex_1().min_w(0).h_full().gap(10)
      .when(side?.kind === "+", (e) => e.bg(t.ansi2 + "18")).when(side?.kind === "-", (e) => e.bg(t.ansi1 + "18"))
      .when(!side, (e) => e.bg(t.raised))
      .child(div().w(this.gutter(size, d)).flex_none().text_right().text_color(t.dim).child(side ? String(side.number) : ""))
      .child(div().flex_1().min_w(0).truncate().child(side ? side.text : ""));
    return h_flex().w_full().h(height).flex_none().gap(1).child(half(row.left)).child(half(row.right));
  }

  renderReview(cx) {
    const t = theme(), size = settings().font_size, p = hub.panel, history = p?.tab === "history";
    const d = history ? p?.h : p, path = history ? p?.commitFile : p?.open;
    const button = (id, label, active, action) => div().id(id).h(26).px(10).flex_none().flex().items_center().rounded(6).cursor_pointer()
      .when(active, (e) => e.bg(t.selected).text_color(t.foreground).font_semibold())
      .when(!active, (e) => e.text_color(t.dim).hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => action(cx)).child(label);
    const rows = d && path ? (this.split ? splitRows(d.rows) : d.rows) : [];
    // Split halves are 50% each and cut long lines: sizing them to the longest line pushes the right side off screen.
    const wide = this.split || !d ? 300 : Math.max(300, d.longest * charWidth(size) + this.gutter(size, d) + 20);
    return v_flex().id("review").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .rounded(12).bg(t.surface).border_1().border_color(t.border).track_focus(this.handle)
      .child(h_flex().h(38).flex_none().px(14).gap(8).items_center().text_size(12.5).border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_color(path ? t.foreground : t.dim).child(path ?? "Pick a file in the Git panel"))
        .child(button("review-unified", "Unified", !this.split, (cx) => { this.split = false; cx.notify(); }))
        .child(button("review-split", "Split", this.split, (cx) => { this.split = true; cx.notify(); }))
        .child(button("review-close", "Close", false, () => p ? p.toggleReview() : this.toggleReview())))
      .child(div().flex_basis(0).flex_grow(1).min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
        .child(div().id("review-diff-x").size_full().overflow_x_scrollbar()
          .child(div().w_full().min_w(wide).h_full().child(v_virtual_list("review-diff", rows.length, rowHeight(size), (i) => String(i),
            (range) => rows.slice(range.start, range.end).map((row) => this.split ? this.splitRow(row, t, size, d) : this.diffRow(row, t, size, d))).size_full())))
        .child(Scrollbar.vertical("review-diff").viewport_from_layout().absolute().inset_0()));
  }

  render(cx) {
    if (this.review) return this.renderReview(cx);
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme(), size = settings().font_size, add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const tree = this.treeRows();
    const histRows = this.tab === "history" ? this.historyRows(t) : [];
    const d = this.tab === "history" ? this.h : this;
    const plural = (n) => `${n} commit${n === 1 ? "" : "s"}`;
    const iconButton = (id, icon, active, tip, action) => div().id(id).size(24).flex_none().flex().items_center().justify_center().rounded(6)
      .text_color(active ? t.foreground : t.dim).when(active, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)))
      .tooltip(tip).accessibility_label(tip).on_click((_e, cx) => action(cx)).child(svg(icon).size(14));
    const history = this.tab === "history";
    const tabButton = (id, label) => div().id(`tab-${id}`).h(26).px(10).flex_none().flex().items_center().rounded(6).cursor_pointer()
      .when(this.tab === id, (e) => e.bg(t.selected).text_color(t.foreground).font_semibold())
      .when(this.tab !== id, (e) => e.text_color(t.dim).hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => { if (this.tab !== id) { this.tab = id; if (id === "history") this.loadHistory(cx); } cx.notify(); }).child(label);
    const kind = this.pullKind();
    const pullTip = this.pulling ? (this.pullingKind === "fetch" ? "Fetching…" : "Pulling…") : kind === "pull" ? `Pull ${plural(this.behind)}` : "Fetch";
    const pushTip = this.pushing ? "Pushing…" : !this.hasCommits ? "No commits yet" : this.ahead === 0 ? "Nothing to push" : this.ahead === null ? "Push (no upstream branch yet)" : `Push ${plural(this.ahead)}`;
    const selected = this.selectedPaths();
    const enabled = Boolean(this.message.trim() && selected.length && this.root && !this.busy && !this.loading);
    const bare = props()?.bare === true;
    return v_flex().id("changes").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .when(bare, el => el.rounded(12).bg(t.surface).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_size_change(({ height }) => { this.panelBox = height / settings().zoom; })
      .on_window_mouse_move((e, cx) => {
        if (!this.drag) return;
        if (e.pressed_button !== "left") { this.drag = null; return; }
        // Leave room for the diff and the commit box.
        const max = Math.max(44, (this.panelBox ?? 600) - 220);
        this.listH = Math.min(max, Math.max(44, this.drag.h + (e.position.y - this.drag.y) / settings().zoom));
        cx.notify();
      })
      .on_window_mouse_up("left", () => { this.drag = null; })
      .on_key_down((e, cx) => {
        if (e.key === "escape" && (this.typing || this.searching)) { this.typing = false; this.searching = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
      })
      .child(h_flex().h(bare ? 38 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .when(!history && this.files.length > 0, (e) => e.child(this.checkbox("check-all", this.files.map((f) => f.path), t)))
        .child(tabButton("changes", "Changes")).child(tabButton("history", "History"))
        .when(!history, (e) => e.child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(selected.length === this.files.length ? `${this.files.length} files` : `${selected.length}/${this.files.length} files`)))
        .child(div().flex_1()).when(!history, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${add}`)).child(div().text_size(11).text_color(t.ansi1).child(`−${del}`)))
        .child(iconButton("review", "mods/workbench-git/expand.svg", true, "Review in the center", () => this.toggleReview()))
        .child(iconButton("pull", `mods/workbench-git/${kind}.svg`, this.syncable(), pullTip, (cx) => this.sync(cx, kind)))
        .child(iconButton("push", "mods/workbench-git/push.svg", this.pushable(), pushTip, (cx) => this.sync(cx, "push"))))
      .when(history, (e) => e.child(div().flex_none().px(10).py(6).child(div().id("history-search").w_full().min_w(0).px(10).py(5).rounded(8).border_1().border_color(this.searching ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Textarea.new(this.search).w_full().text_size(12).text_color(t.foreground)))))
      // overflow_y_scrollbar() wraps the list, so its flex sizing never reached the panel's layout.
      .child(div().min_h(44).relative()
        // 40/60 with the diff by default, but a short list does not stretch past its rows.
        .when(this.listH === null, (e) => e.flex_basis(0).flex_grow(4).flex_shrink(1).max_h((history ? histRows.length * 40 : tree.length * 30) + 12))
        .when(this.listH !== null, (e) => e.h(this.listH).flex_none())
        .on_size_change(({ height }) => { this.listBox = height / settings().zoom; })
        .child(v_flex().id("changes-list").absolute().inset_0().overflow_y_scroll().p(6).gap(2).children(history ? histRows : tree.map((row) => {
        const pad = 8 + row.depth * 14;
        if (row.dir) {
          const folded = this.folded.has(row.path);
          return h_flex().id(`change-dir-${row.path}`).h(28).flex_none().pl(pad).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { if (!this.folded.delete(row.path)) this.folded.add(row.path); cx.notify(); })
            .child(svg(`mods/workbench-git/chevron-${folded ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
            .child(this.checkbox(`check-dir-${row.path}`, row.paths, t))
            .child(svg("mods/workbench-git/folder.svg").size(14).flex_none().text_color(t.muted))
            .child(div().flex_1().min_w(0).truncate().child(row.name))
            .when(row.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${row.add}`)))
            .when(row.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${row.del}`)));
        }
        const f = row.file;
        return h_flex().id(`change-${f.path}`).h(28).flex_none().pl(pad).pr(8).gap(7).items_center().rounded(7).cursor_pointer().when(this.open === f.path, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.pick(f.path, cx))
          .child(div().w(12).flex_none())
          .child(this.checkbox(`check-${f.path}`, [f.path], t))
          .child(svg("mods/workbench-git/file.svg").size(14).flex_none().text_color(t.muted))
          .child(div().flex_1().min_w(0).truncate().child(row.name))
          .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`))).when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`)))
          .child(div().w(12).flex_none().text_size(11).text_color(f.status === "A" ? t.ansi2 : f.status === "D" || f.status === "U" ? t.ansi1 : f.status === "?" ? t.muted : t.blocked).child(f.status));
      })).when(!history && !this.files.length, (e) => e.child(div().p(8).text_color(t.dim).child(this.error || (this.loading ? "Loading changes…" : this.root ? "No uncommitted changes" : "No folder"))))
        .when(history && !this.commits.length, (e) => e.child(div().p(8).text_color(t.dim).child(this.herror || (this.hloading ? "Loading history…" : this.root ? (this.query.trim() ? "No matching commits" : "No commits") : this.error || "No folder")))))
        .child(Scrollbar.vertical("changes-list").absolute().inset_0()))
      .child(div().id("changes-split").h(7).flex_none().flex().items_center().cursor_row_resize().hover((e) => e.bg(t.hover))
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          if (e.click_count === 2) { this.listH = null; cx.notify(); return; }
          this.drag = { y: e.position.y, h: this.listBox };
        })
        .child(div().w_full().h(1).bg(t.border)))
      .when(this.limited && !history, el => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")))
      .child(div().flex_basis(0).flex_grow(6).flex_shrink(1).min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
        .child(div().id("changes-diff-x").size_full().overflow_x_scrollbar()
          .child(div().w_full().min_w(Math.max(300, d.longest * charWidth(size) + this.gutter(size, d) + 20)).h_full().child(v_virtual_list("changes-diff", d.rows.length, rowHeight(size), (i) => String(i),
            (range) => d.rows.slice(range.start, range.end).map((row) => this.diffRow(row, t, size, d))).size_full())))
        .child(Scrollbar.vertical("changes-diff").viewport_from_layout().absolute().inset_0())
        .when(history ? Boolean(this.commitOpen) && !this.commitFile && this.commitFiles.length > 0 : !this.open && this.files.length > 0, (e) => e.child(div().absolute().top(6).px(12).text_size(11).text_color(t.dim).child("Select a file to view its changes"))))
      .when(Boolean(this.note) && !history, (e) => e.child(div().px(10).pb(8).text_size(11).text_color(t.ansi1).child(this.note)))
      .child(v_flex().flex_none().p(10).gap(8).border_t(1).border_color(t.border).when(history, (e) => e.hidden())
        .child(div().id("commit-message").w_full().min_w(0).px(10).py(6).rounded(8).border_1().border_color(this.typing ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Textarea.new(this.input).w_full().text_size(12).text_color(t.foreground)))
        .child(this.suggestBar(t))
        .child(h_flex().gap(8)
          .child(this.commitButton("commit", enabled, "commit", this.busy && !this.pushing ? "Committing…" : "Commit", false, t))
          .child(this.commitButton("commit-push", enabled, "push", this.pushing && this.busy ? "Pushing…" : "Commit and Push", true, t))))
      .when(history && Boolean(this.commitOpen), (e) => e.child(this.askBar(t)));
  }
}
