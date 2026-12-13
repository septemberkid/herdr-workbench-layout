// Right-click menu for a file or folder row: open it with the system's apps.
// It runs on this computer only, so remote spaces get no menu.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { closeOverlay, exec, openOverlay, props, settings, theme, window } from "herdr";

const ITEM = 28, HEADER = 24, PAD = 10;

// Windows with WSL hands us Linux paths that the Windows tools below cannot open.
export const menuAvailable = () => !(window()?.platform === "windows" && settings()?.wsl);

// Prints id and display name of every app registered for the file's MIME type, default first.
const APPS_SCRIPT = `mime=$(gio info -a standard::content-type "$1" 2>/dev/null | sed -n 's/.*standard::content-type: //p')
[ -n "$mime" ] || exit 0
for id in $(gio mime "$mime" 2>/dev/null | grep -o '[^[:space:]:]*\\.desktop' | awk '!s[$0]++'); do
  for d in "$HOME/.local/share/applications" /usr/local/share/applications /usr/share/applications /var/lib/flatpak/exports/share/applications "$HOME/.local/share/flatpak/exports/share/applications"; do
    if [ -f "$d/$id" ]; then
      name=$(sed -n 's/^Name=//p' "$d/$id" | head -n1)
      printf '%s\\0%s\\0' "$id" "\${name:-$id}"
      break
    fi
  done
done`;

async function linuxApps(path) {
  const r = await exec("sh", ["-c", APPS_SCRIPT, "apps", path]);
  const fields = r.stdout.split("\\0"), apps = [];
  for (let i = 0; i + 1 < fields.length; i += 2) apps.push({ id: fields[i], name: fields[i + 1] });
  return apps;
}

// Only Linux can list apps for a file. macOS has no command for that, and Windows has its own chooser.
export async function openMenu({ path, dir }) {
  const platform = window()?.platform;
  const apps = !dir && platform === "linux" ? await linuxApps(path) : [];
  const withDialog = !dir && platform === "windows";
  const rows = (dir ? 1 : 1 + (withDialog ? 1 : 0)) + apps.length;
  const height = PAD + rows * ITEM + (apps.length ? HEADER : 0);
  openOverlay({ mod: "workbench-files", kind: "popup", width: 230, height,
    props: { menu: "entry", path, dir, apps, withDialog } });
}

function commands(platform, { path, dir, app }) {
  if (platform === "linux") return [app ? ["gtk-launch", app, path] : ["xdg-open", path]];
  if (platform === "macos") return [["open", path]];
  // explorer exits 1 even when it worked, so the code is not checked for it.
  if (dir) return [["explorer", path]];
  if (app === "dialog") return [["rundll32", "shell32.dll,OpenAs_RunDLL", path]];
  return [["cmd", "/c", "start", "", path]];
}

// Resolves once the opener has started the app (or failed). Some openers stay alive while the app runs.
export async function launch(cx, { path, dir, app }) {
  const platform = window()?.platform, [argv] = commands(platform, { path, dir, app });
  const result = await Promise.race([exec(argv[0], argv.slice(1)), cx.sleep(1500).then(() => null)]);
  // explorer exits 1 even when it worked.
  const lenient = platform === "windows" && dir;
  if (result && result.code !== 0 && !lenient) throw new Error(result.stderr.trim() || `${argv[0]} exited with ${result.code}`);
}

export class EntryMenu {
  constructor(cx) {
    this.options = props();
    this.error = null;
    this.busy = false;
    this.focus = cx.focus_handle();
    this.focus.focus();
  }

  run(app, cx) {
    if (this.busy) return;
    this.busy = true; this.error = null;
    cx.spawn(async cx => {
      try {
        await launch(cx, { ...this.options, app });
        closeOverlay(props().overlay);
      } catch (e) {
        this.error = String(e).replace(/^Error:\s*/, "");
        this.busy = false;
        cx.notify();
      }
    });
  }

  render() {
    const t = theme(), { dir, apps, withDialog } = this.options;
    const item = (id, label, action) => h_flex().id(id).h(ITEM).px(8).items_center().flex_none().rounded(7)
      .text_color(t.foreground).cursor_pointer().hover(s => s.bg(t.hover))
      .on_click((_e, cx) => action(cx)).child(div().flex_1().truncate().child(label));
    return v_flex().id("files-entry-menu").track_focus(this.focus).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); } })
      .child(item("fm-open", dir ? "Open folder" : "Open", cx => this.run(null, cx)))
      .when(withDialog, el => el.child(item("fm-dialog", "Open with…", cx => this.run("dialog", cx))))
      .when(apps.length > 0, el => el.child(div().h(HEADER).px(8).flex().items_center().flex_none().text_size(11).text_color(t.dim).child("Open with")))
      .children(apps.map((app, i) => item(`fm-app-${i}`, app.name, cx => this.run(app.id, cx))))
      .when(Boolean(this.error), el => el.child(div().px(8).py(4).text_size(11.5).text_color(t.ansi1).child(this.error)));
  }
}
