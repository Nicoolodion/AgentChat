#!/usr/bin/env python3
"""AgentChat KWin Wayland window helper (list / focus).

Usage:
  python3 kwin_window_helper.py list
  python3 kwin_window_helper.py focus <title substring>

Runs a short-lived KWin script via org.kde.KWin.Scripting and receives its
result over a private D-Bus probe object. Prints the script's JSON payload
(kind=windows or kind=focus) to stdout.
"""

import json
import os
import re
import subprocess
import sys
import tempfile
import time

try:
    import dbus
    import dbus.mainloop.glib
    import dbus.service
    from gi.repository import GLib
except Exception as exc:
    sys.stderr.write("python dbus/GLib missing: %s\n" % exc)
    sys.exit(1)

PAYLOAD = {}
MAINLOOP = None


def fail(message):
    sys.stderr.write(message + "\n")
    sys.exit(1)


def gdbus_call(object_path, method, *args):
    cmd = [
        "gdbus",
        "call",
        "--session",
        "--dest",
        "org.kde.KWin",
        "--object-path",
        object_path,
        "--method",
        method,
        *args,
    ]
    return subprocess.run(cmd, capture_output=True, text=True, timeout=6)


def main():
    global MAINLOOP
    if len(sys.argv) < 2:
        fail("usage: kwin_window_helper.py list|focus [title]")
    op = sys.argv[1].strip().lower()
    title = " ".join(sys.argv[2:]) if len(sys.argv) > 2 else ""
    if op not in ("list", "focus"):
        fail("unknown operation: %s" % op)
    if op == "focus" and not title.strip():
        fail("focus requires a window title")

    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    iface = "org.kde.WindowProbe"
    service = "org.kde.WindowProbe.AgentChat.p%d.t%d" % (
        os.getpid(),
        int(time.time() * 1000) % 1000000,
    )

    class Probe(dbus.service.Object):
        @dbus.service.method(iface, in_signature="s", out_signature="")
        def Report(self, payload):
            PAYLOAD["data"] = str(payload)
            MAINLOOP.quit()

    bus_name = dbus.service.BusName(service, bus)
    probe = Probe(bus, "/Probe")
    _keepalive = (bus_name, probe)

    if op == "list":
        body = """
const wins = workspace.windowList().map(function(w) {
  var o = {};
  try {
    o.caption = String(w.caption || "");
    o.resourceClass = String(w.resourceClass || "");
    o.pid = Number(w.pid || 0);
    o.active = !!w.active;
    o.minimized = !!w.minimized;
    o.skipTaskbar = !!w.skipTaskbar;
  } catch (e) {}
  return o;
});
callDBus(%s, "/Probe", %s, "Report", JSON.stringify({kind: "windows", windows: wins}));
""" % (
            json.dumps(service),
            json.dumps(iface),
        )
    else:
        body = """
const title = %s;
const needle = title.toLowerCase();
let matched = null;
const wins = workspace.windowList();
for (let i = 0; i < wins.length; i++) {
  const w = wins[i];
  let cap = "";
  let cls = "";
  try { cap = String(w.caption || "").toLowerCase(); } catch (e) {}
  try { cls = String(w.resourceClass || "").toLowerCase(); } catch (e) {}
  if (cap.indexOf(needle) >= 0 || cls.indexOf(needle) >= 0) {
    matched = w;
    break;
  }
}
const res = {kind: "focus", ok: false, caption: ""};
if (matched) {
  try { if (matched.minimized) matched.minimized = false; } catch (e) {}
  try { if (typeof matched.activate === "function") matched.activate(); } catch (e) {}
  try { workspace.activeWindow = matched; } catch (e) {}
  res.ok = true;
  try { res.caption = String(matched.caption || ""); } catch (e) {}
}
callDBus(%s, "/Probe", %s, "Report", JSON.stringify(res));
""" % (
            json.dumps(title),
            json.dumps(service),
            json.dumps(iface),
        )

    js_path = os.path.join(
        tempfile.gettempdir(), "agentchat-kwin-%d-%d.js" % (os.getpid(), int(time.time() * 1000))
    )
    plugin = "agentchat-window-%d-%d" % (os.getpid(), int(time.time() * 1000))
    try:
        with open(js_path, "w", encoding="utf-8") as handle:
            handle.write(body)
    except Exception as exc:
        fail("write script failed: %s" % exc)

    script_id = None
    MAINLOOP = GLib.MainLoop()
    timed_out = {"value": False}

    def on_timeout():
        timed_out["value"] = True
        MAINLOOP.quit()
        return False

    try:
        loaded = gdbus_call(
            "/Scripting", "org.kde.kwin.Scripting.loadScript", js_path, plugin
        )
        if loaded.returncode != 0:
            fail("KWin loadScript failed: %s" % (loaded.stderr.strip() or loaded.stdout.strip()))
        match = re.search(r"\(uint32 (\d+),\)|\((\d+),\)", loaded.stdout)
        if not match:
            fail("could not parse KWin script id from: %r" % loaded.stdout.strip())
        script_id = match.group(1) or match.group(2)
        run = gdbus_call(
            "/Scripting/Script%s" % script_id,
            "org.kde.kwin.Script.run",
        )
        if run.returncode != 0:
            fail("KWin script run failed: %s" % (run.stderr.strip() or run.stdout.strip()))
        GLib.timeout_add(4000, on_timeout)
        MAINLOOP.run()
    except Exception as exc:
        fail("KWin scripting error: %s" % exc)
    finally:
        try:
            gdbus_call(
                "/Scripting", "org.kde.kwin.Scripting.unloadScript", plugin
            )
        except Exception:
            pass
        try:
            os.remove(js_path)
        except Exception:
            pass

    if "data" not in PAYLOAD:
        fail("KWin script timed out" if timed_out["value"] else "KWin script reported no data")
    sys.stdout.write(PAYLOAD["data"])
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
