#!/usr/bin/env python3
"""AgentChat Wayland input helper.

Creates persistent uinput devices from python3-evdev:
  * an absolute pointer (EV_ABS ABS_X/ABS_Y + mouse buttons) that works on
    KDE/KWin Wayland and XWayland surfaces alike,
  * a full keyboard (all EV_KEY codes), and
  * a wheel device (REL_WHEEL / REL_HWHEEL).
Logical characters / key names are mapped to evdev keycodes through the
XWayland XKB keymap (Xlib), so shortcuts follow the active keyboard layout.

Protocol: one command per stdin line, one response line per command:
  OK [value]  |  ERR message
Commands:
  screen
  move X Y
  move_rel DX DY
  click X Y BUTTON COUNT MODS_CSV
  drag X1 Y1 X2 Y2 BUTTON STEPS DURATION_MS
  path BUTTON STEPS DURATION_MS X1 Y1 X2 Y2 ...
  scroll X Y VERTICAL HORIZONTAL      (X/Y may be '-')
  type DELAY_MS BASE64_TEXT
  key BASE64_KEYS
  key_down BASE64_KEYS
  key_up BASE64_KEYS
  cursor
"""

import base64
import os
import sys
import time

W = 1920
H = 1080
cursor_x = None
cursor_y = None
pressed = set()


def fail_startup(message):
    print("ERR " + message, flush=True)
    sys.exit(1)


try:
    import evdev
    from evdev import UInput, ecodes as e, AbsInfo
except Exception as exc:  # pragma: no cover - depends on host packages
    fail_startup("python3-evdev missing: %s" % exc)


class FastUInput(UInput):
    """UInput without the 2s device-node lookup.

    python-evdev's constructor polls /dev/input for the new node, which times
    out after 2s per device when the user cannot read /dev/input (KWin still
    receives the device via logind). We never use `self.device`, so skip it.
    """

    def _find_device(self, fd):
        return None

xdpy = None
keysyms_available = False
try:
    from Xlib import display as _xdisplay, XK as _XK

    try:
        xdpy = _xdisplay.Display(os.environ.get("DISPLAY") or None)
        keysyms_available = True
    except Exception:
        xdpy = None
        keysyms_available = False
    if xdpy is not None and not keysyms_available:
        try:
            _XK.string_to_keysym("a")
            keysyms_available = True
        except Exception:
            keysyms_available = False
except Exception:
    xdpy = None
    keysyms_available = False

ALIASES = {
    "ctrl": 0xFFE3,
    "control": 0xFFE3,
    "control_l": 0xFFE3,
    "leftcontrol": 0xFFE3,
    "control_r": 0xFFE4,
    "rightcontrol": 0xFFE4,
    "shift": 0xFFE1,
    "shift_l": 0xFFE1,
    "shift_r": 0xFFE2,
    "alt": 0xFFE9,
    "alt_l": 0xFFE9,
    "option": 0xFFE9,
    "alt_r": 0xFFEA,
    "altgr": 0xFFEA,
    "iso_level3_shift": 0xFE03,
    "super": 0xFFEB,
    "super_l": 0xFFEB,
    "meta": 0xFFEB,
    "win": 0xFFEB,
    "cmd": 0xFFEB,
    "command": 0xFFEB,
    "logo": 0xFFEB,
    "super_r": 0xFFEC,
    "enter": 0xFF0D,
    "return": 0xFF0D,
    "ret": 0xFF0D,
    "esc": 0xFF1B,
    "escape": 0xFF1B,
    "tab": 0xFF09,
    "backspace": 0xFF08,
    "back_space": 0xFF08,
    "bksp": 0xFF08,
    "delete": 0xFFFF,
    "del": 0xFFFF,
    "home": 0xFF50,
    "end": 0xFF57,
    "page_up": 0xFF55,
    "pageup": 0xFF55,
    "prior": 0xFF55,
    "pgup": 0xFF55,
    "page_down": 0xFF56,
    "pagedown": 0xFF56,
    "next": 0xFF56,
    "pgdn": 0xFF56,
    "up": 0xFF52,
    "down": 0xFF54,
    "left": 0xFF51,
    "right": 0xFF53,
    "space": 0x20,
    "spacebar": 0x20,
    "insert": 0xFF63,
    "ins": 0xFF63,
    "print": 0xFF61,
    "printscreen": 0xFF61,
    "prtsc": 0xFF61,
    "menu": 0xFF67,
    "capslock": 0xFFE5,
    "caps_lock": 0xFFE5,
    "numlock": 0xFF7F,
    "scroll_lock": 0xFF14,
    "pause": 0xFF13,
}
for _i in range(1, 25):
    ALIASES["f%d" % _i] = 0xFFBE + (_i - 1)

# X11 keycode -> evdev keycode offset.
XCODE_OFFSET = 8

# US-layout fallback table (used only when Xlib/XWayland keymap is unavailable).
FALLBACK_SYMBOLS = {
    " ": "KEY_SPACE",
    "-": "KEY_MINUS",
    "=": "KEY_EQUAL",
    "[": "KEY_LEFTBRACE",
    "]": "KEY_RIGHTBRACE",
    "\\": "KEY_BACKSLASH",
    ";": "KEY_SEMICOLON",
    "'": "KEY_APOSTROPHE",
    ",": "KEY_COMMA",
    ".": "KEY_DOT",
    "/": "KEY_SLASH",
    "`": "KEY_GRAVE",
}
FALLBACK_SHIFTED = {
    "!": "KEY_1",
    "@": "KEY_2",
    "#": "KEY_3",
    "$": "KEY_4",
    "%": "KEY_5",
    "^": "KEY_6",
    "&": "KEY_7",
    "*": "KEY_8",
    "(": "KEY_9",
    ")": "KEY_0",
    "_": "KEY_MINUS",
    "+": "KEY_EQUAL",
    "{": "KEY_LEFTBRACE",
    "}": "KEY_RIGHTBRACE",
    "|": "KEY_BACKSLASH",
    ":": "KEY_SEMICOLON",
    '"': "KEY_APOSTROPHE",
    "<": "KEY_COMMA",
    ">": "KEY_DOT",
    "?": "KEY_SLASH",
    "~": "KEY_GRAVE",
}


def keysym_for(token):
    name = token.strip()
    if not name:
        return 0
    low = name.lower()
    if low in ALIASES:
        return ALIASES[low]
    if len(name) == 1:
        code = ord(name)
        return code if code <= 0xFF else (0x01000000 | code)
    if keysyms_available:
        try:
            sym = _XK.string_to_keysym(name)
            if not sym:
                sym = _XK.string_to_keysym(low)
            if sym:
                return sym
        except Exception:
            pass
    return 0


def evdev_code_for_symbol(sym):
    """Return (evdev_keycode, needs_shift) for an X keysym."""
    if keysyms_available and xdpy is not None and sym:
        try:
            xcode = xdpy.keysym_to_keycode(sym)
            if xcode and xcode > XCODE_OFFSET:
                try:
                    unshifted = xdpy.keycode_to_keysym(xcode, 0)
                    shifted = xdpy.keycode_to_keysym(xcode, 1)
                except Exception:
                    unshifted, shifted = sym, 0
                if unshifted == sym:
                    return (xcode - XCODE_OFFSET, False)
                if shifted == sym:
                    return (xcode - XCODE_OFFSET, True)
                return (xcode - XCODE_OFFSET, False)
        except Exception:
            pass
    # Fallback US keymap.
    ch = chr(sym) if sym and sym <= 0x10FFFF and sym <= 0xFF else None
    if ch is not None:
        if ch in FALLBACK_SHIFTED:
            name = FALLBACK_SHIFTED[ch]
            return (getattr(e, name), True)
        if ch in FALLBACK_SYMBOLS:
            return (getattr(e, FALLBACK_SYMBOLS[ch]), False)
        if "a" <= ch <= "z":
            return (getattr(e, "KEY_" + ch.upper()), False)
        if "A" <= ch <= "Z":
            return (getattr(e, "KEY_" + ch), True)
        if "0" <= ch <= "9":
            return (getattr(e, "KEY_" + ch), False)
    named = {
        "control_l": "KEY_LEFTCTRL",
        "control_r": "KEY_RIGHTCTRL",
        "shift_l": "KEY_LEFTSHIFT",
        "shift_r": "KEY_RIGHTSHIFT",
        "alt_l": "KEY_LEFTALT",
        "alt_r": "KEY_RIGHTALT",
        "super_l": "KEY_LEFTMETA",
        "super_r": "KEY_RIGHTMETA",
        "return": "KEY_ENTER",
        "escape": "KEY_ESC",
        "tab": "KEY_TAB",
        "backspace": "KEY_BACKSPACE",
        "delete": "KEY_DELETE",
        "home": "KEY_HOME",
        "end": "KEY_END",
        "page_up": "KEY_PAGEUP",
        "page_down": "KEY_PAGEDOWN",
        "up": "KEY_UP",
        "down": "KEY_DOWN",
        "left": "KEY_LEFT",
        "right": "KEY_RIGHT",
        "space": "KEY_SPACE",
        "insert": "KEY_INSERT",
        "print": "KEY_SYSRQ",
        "menu": "KEY_COMPOSE",
        "capslock": "KEY_CAPSLOCK",
        "numlock": "KEY_NUMLOCK",
    }
    return (0, False)


def code_for_token(token):
    sym = keysym_for(token)
    if not sym:
        # try named fallback directly (when Xlib is missing)
        low = token.strip().lower()
        f = {
            "ctrl": "KEY_LEFTCTRL",
            "control_l": "KEY_LEFTCTRL",
            "shift": "KEY_LEFTSHIFT",
            "shift_l": "KEY_LEFTSHIFT",
            "alt": "KEY_LEFTALT",
            "alt_l": "KEY_LEFTALT",
            "super": "KEY_LEFTMETA",
            "super_l": "KEY_LEFTMETA",
            "enter": "KEY_ENTER",
            "return": "KEY_ENTER",
            "esc": "KEY_ESC",
            "escape": "KEY_ESC",
            "tab": "KEY_TAB",
            "backspace": "KEY_BACKSPACE",
            "delete": "KEY_DELETE",
            "home": "KEY_HOME",
            "end": "KEY_END",
            "page_up": "KEY_PAGEUP",
            "page_down": "KEY_PAGEDOWN",
            "up": "KEY_UP",
            "down": "KEY_DOWN",
            "left": "KEY_LEFT",
            "right": "KEY_RIGHT",
            "space": "KEY_SPACE",
            "insert": "KEY_INSERT",
            "print": "KEY_SYSRQ",
            "menu": "KEY_COMPOSE",
            "capslock": "KEY_CAPSLOCK",
        }
        if low in f:
            return (getattr(e, f[low]), False)
        if len(token.strip()) == 1:
            sym = ord(token.strip())
        else:
            raise ValueError("unknown key name: %s" % token)
    if not keysyms_available:
        ch = chr(sym) if sym <= 0xFF else None
        if ch is not None:
            if ch in FALLBACK_SHIFTED:
                return (getattr(e, FALLBACK_SHIFTED[ch]), True)
            if ch in FALLBACK_SYMBOLS:
                return (getattr(e, FALLBACK_SYMBOLS[ch]), False)
            if "a" <= ch <= "z":
                return (getattr(e, "KEY_" + ch.upper()), False)
            if "A" <= ch <= "Z":
                return (getattr(e, "KEY_" + ch), True)
            if "0" <= ch <= "9":
                return (getattr(e, "KEY_" + ch), False)
    code, needs_shift = evdev_code_for_symbol(sym)
    if not code:
        raise ValueError("no keycode for: %s" % token)
    return (code, needs_shift)


def split_chords(keys):
    chords = []
    for part in keys.split():
        tokens = [t.strip() for t in part.split("+") if t.strip()]
        if tokens:
            chords.append(tokens)
    return chords


def canonical_shift_code():
    try:
        code, _ = code_for_token("Shift_L")
        return code
    except Exception:
        return e.KEY_LEFTSHIFT


SHIFT_CODE = canonical_shift_code()


def make_devices():
    ai = AbsInfo(0, 0, 65535, 0, 0, 0)
    pointer = FastUInput(
        {
            e.EV_KEY: [e.BTN_LEFT, e.BTN_RIGHT, e.BTN_MIDDLE],
            e.EV_ABS: [(e.ABS_X, ai), (e.ABS_Y, ai)],
        },
        name="AgentChat Pointer",
        vendor=0x1234,
        product=0x5678,
    )
    keyboard = FastUInput(
        {e.EV_KEY: list(range(1, e.KEY_MAX + 1))},
        name="AgentChat Keyboard",
        vendor=0x1234,
        product=0x5679,
    )
    wheel = FastUInput(
        {
            e.EV_REL: [e.REL_X, e.REL_Y, e.REL_WHEEL, e.REL_HWHEEL],
            e.EV_KEY: [e.BTN_LEFT, e.BTN_RIGHT, e.BTN_MIDDLE],
        },
        name="AgentChat Wheel",
        vendor=0x1234,
        product=0x567A,
    )
    return pointer, keyboard, wheel


def query_screen_dims():
    global W, H
    got = False
    if keysyms_available and xdpy is not None:
        try:
            scr = xdpy.screen()
            w = int(scr.width_in_pixels)
            h = int(scr.height_in_pixels)
            if w > 0 and h > 0:
                W, H = w, h
                got = True
        except Exception:
            pass
    if got:
        return
    try:
        import subprocess

        out = subprocess.run(
            ["kscreen-doctor", "-o"], capture_output=True, text=True, timeout=3
        ).stdout
        import re

        m = re.search(r"Geometry:\s*\S+\s+(\d+)x(\d+)", out)
        if m:
            W, H = int(m.group(1)), int(m.group(2))
    except Exception:
        pass


def init_cursor():
    global cursor_x, cursor_y
    if keysyms_available and xdpy is not None:
        try:
            q = xdpy.screen().root.query_pointer()
            cursor_x, cursor_y = int(q.root_x), int(q.root_y)
        except Exception:
            pass
    if cursor_x is None:
        cursor_x = W // 2
    if cursor_y is None:
        cursor_y = H // 2


def clamp_x(x):
    return max(0, min(W - 1, int(round(x))))


def clamp_y(y):
    return max(0, min(H - 1, int(round(y))))


def write_abs(pointer, x, y):
    global cursor_x, cursor_y
    x = clamp_x(x)
    y = clamp_y(y)
    vx = int(round(x * 65535.0 / max(1, W - 1)))
    vy = int(round(y * 65535.0 / max(1, H - 1)))
    pointer.write(e.EV_ABS, e.ABS_X, vx)
    pointer.write(e.EV_ABS, e.ABS_Y, vy)
    pointer.syn()
    cursor_x, cursor_y = x, y


def button_code(button):
    v = str(button).strip().lower()
    if v in ("left", "l", "1"):
        return e.BTN_LEFT
    if v in ("middle", "m", "2", "center"):
        return e.BTN_MIDDLE
    if v in ("right", "r", "3"):
        return e.BTN_RIGHT
    try:
        n = int(v)
    except ValueError:
        n = 1
    if n == 2:
        return e.BTN_MIDDLE
    if n == 3:
        return e.BTN_RIGHT
    return e.BTN_LEFT


def key_event(keyboard, code, down):
    keyboard.write(e.EV_KEY, code, 1 if down else 0)
    keyboard.syn()


def press_raw(keyboard, code):
    if code not in pressed:
        key_event(keyboard, code, True)
        pressed.add(code)


def release_raw(keyboard, code):
    if code in pressed:
        key_event(keyboard, code, False)
        pressed.discard(code)
    else:
        key_event(keyboard, code, False)


def release_all(keyboard):
    for code in sorted(pressed, reverse=True):
        key_event(keyboard, code, False)
    pressed.clear()


def press_chord(keyboard, tokens):
    """Press and release one chord (e.g. ['Control_L', 's'])."""
    shift_explicit = any(code_for_token(t)[0] == SHIFT_CODE for t in tokens)
    codes = []
    for token in tokens:
        code, needs_shift = code_for_token(token)
        if needs_shift and not shift_explicit:
            codes.append(SHIFT_CODE)
        codes.append(code)
    for code in codes:
        key_event(keyboard, code, True)
        if code in (SHIFT_CODE,) or code in (
            e.KEY_LEFTCTRL,
            e.KEY_RIGHTCTRL,
            e.KEY_LEFTALT,
            e.KEY_RIGHTALT,
            e.KEY_LEFTMETA,
            e.KEY_RIGHTMETA,
        ):
            time.sleep(0.012)
    keyboard.syn()
    time.sleep(0.012)
    for code in reversed(codes):
        key_event(keyboard, code, False)
    keyboard.syn()


def type_text(keyboard, delay_ms, text):
    items = []
    for ch in text:
        if ch == "\r":
            continue
        if ch == "\n":
            sym = 0xFF0D
        elif ch == "\t":
            sym = 0xFF09
        else:
            code = ord(ch)
            if code <= 0xFF or (0x20 <= code <= 0x7E):
                sym = code
            else:
                sym = 0x01000000 | code
        keycode, needs_shift = evdev_code_for_symbol(sym)
        if not keycode:
            raise ValueError("cannot map character U+%04X" % ord(ch))
        items.append((keycode, needs_shift))
    # Give the focused widget a moment after the preceding action and hold each
    # key long enough for Chromium/Vivaldi to register it (the first character
    # was being dropped when typing started immediately).
    time.sleep(0.04)
    delay = max(float(delay_ms) / 1000.0, 0.005)
    for keycode, needs_shift in items:
        if needs_shift:
            key_event(keyboard, SHIFT_CODE, True)
            time.sleep(0.008)
        key_event(keyboard, keycode, True)
        time.sleep(0.010)
        key_event(keyboard, keycode, False)
        if needs_shift:
            time.sleep(0.006)
            key_event(keyboard, SHIFT_CODE, False)
        if delay > 0:
            time.sleep(delay)
    time.sleep(0.03)
    keyboard.syn()


def decode_b64(value):
    return base64.b64decode(value.encode("ascii")).decode("utf-8", "replace")


def handle(line):
    parts = line.strip().split(" ")
    if not parts or not parts[0]:
        return "ERR empty command"
    cmd = parts[0]
    a = parts[1:]
    if cmd == "screen":
        query_screen_dims()
        return "OK %d %d" % (W, H)
    if cmd == "cursor":
        return "OK %d %d" % (cursor_x, cursor_y)
    if cmd == "move":
        write_abs(pointer, float(a[0]), float(a[1]))
        time.sleep(0.08)
        return "OK"
    if cmd == "move_rel":
        dx, dy = int(a[0]), int(a[1])
        base_x = cursor_x if cursor_x is not None else W // 2
        base_y = cursor_y if cursor_y is not None else H // 2
        write_abs(pointer, base_x + dx, base_y + dy)
        time.sleep(0.08)
        return "OK"
    if cmd == "click":
        x, y = float(a[0]), float(a[1])
        btn = button_code(a[2] if len(a) > 2 else "1")
        count = max(1, min(3, int(a[3]) if len(a) > 3 else 1))
        mods = [m.strip() for m in (a[4] if len(a) > 4 else "").split(",") if m.strip()]
        mod_codes = []
        shift_explicit = False
        for token in mods:
            code, needs_shift = code_for_token(token)
            if code == SHIFT_CODE:
                shift_explicit = True
            mod_codes.append((code, needs_shift))
        for code, needs_shift in mod_codes:
            if needs_shift and not shift_explicit:
                press_raw(keyboard, SHIFT_CODE)
            press_raw(keyboard, code)
        if mod_codes:
            time.sleep(0.03)
        write_abs(pointer, x, y)
        time.sleep(0.08)
        for i in range(count):
            pointer.write(e.EV_KEY, btn, 1)
            pointer.syn()
            time.sleep(0.025)
            pointer.write(e.EV_KEY, btn, 0)
            pointer.syn()
            if i + 1 < count:
                time.sleep(0.03)
        for code, needs_shift in reversed(mod_codes):
            release_raw(keyboard, code)
            if needs_shift and not shift_explicit:
                release_raw(keyboard, SHIFT_CODE)
        time.sleep(0.04)
        return "OK"
    if cmd == "drag":
        x1, y1 = float(a[0]), float(a[1])
        x2, y2 = float(a[2]), float(a[3])
        btn = button_code(a[4] if len(a) > 4 else "1")
        steps = max(1, int(a[5]) if len(a) > 5 else 12)
        duration_ms = max(0, int(a[6]) if len(a) > 6 else 250)
        write_abs(pointer, x1, y1)
        time.sleep(0.08)
        pointer.write(e.EV_KEY, btn, 1)
        pointer.syn()
        time.sleep(0.04)
        per_step = (duration_ms / 1000.0) / steps
        for i in range(1, steps + 1):
            t = i / float(steps)
            write_abs(pointer, x1 + (x2 - x1) * t, y1 + (y2 - y1) * t)
            if per_step > 0:
                time.sleep(per_step)
        time.sleep(0.04)
        pointer.write(e.EV_KEY, btn, 0)
        pointer.syn()
        time.sleep(0.04)
        return "OK"
    if cmd == "path":
        btn = button_code(a[0]) if len(a) > 0 else e.BTN_LEFT
        steps = max(1, int(a[1]) if len(a) > 1 else 12)
        duration_ms = max(0, int(a[2]) if len(a) > 2 else 250)
        coords = [float(v) for v in a[3:]]
        points = list(zip(coords[0::2], coords[1::2]))
        if len(points) < 2:
            return "ERR path needs at least two points"
        segments = len(points) - 1
        per_step = (duration_ms / 1000.0) / segments / steps
        write_abs(pointer, points[0][0], points[0][1])
        time.sleep(0.08)
        pointer.write(e.EV_KEY, btn, 1)
        pointer.syn()
        time.sleep(0.04)
        for idx in range(segments):
            x1, y1 = points[idx]
            x2, y2 = points[idx + 1]
            for i in range(1, steps + 1):
                t = i / float(steps)
                write_abs(pointer, x1 + (x2 - x1) * t, y1 + (y2 - y1) * t)
                if per_step > 0:
                    time.sleep(per_step)
        time.sleep(0.04)
        pointer.write(e.EV_KEY, btn, 0)
        pointer.syn()
        time.sleep(0.04)
        return "OK"
    if cmd == "scroll":
        if len(a) >= 2 and a[0] != "-" and a[1] != "-":
            write_abs(pointer, float(a[0]), float(a[1]))
            time.sleep(0.06)
        vertical = int(a[2]) if len(a) > 2 else 0
        horizontal = int(a[3]) if len(a) > 3 else 0
        if vertical:
            wheel.write(e.EV_REL, e.REL_WHEEL, vertical)
            wheel.syn()
        if horizontal:
            wheel.write(e.EV_REL, e.REL_HWHEEL, horizontal)
            wheel.syn()
        time.sleep(0.05)
        return "OK"
    if cmd == "type":
        delay_ms = float(a[0]) if a else 0.0
        text = decode_b64(a[1]) if len(a) > 1 else ""
        type_text(keyboard, delay_ms, text)
        return "OK"
    if cmd == "key":
        keys = decode_b64(a[0]) if a else ""
        chords = split_chords(keys)
        if not chords:
            return "ERR empty keys"
        for chord in chords:
            press_chord(keyboard, chord)
            time.sleep(0.015)
        return "OK"
    if cmd == "key_down":
        keys = decode_b64(a[0]) if a else ""
        tokens = [t for chord in split_chords(keys) for t in chord]
        if not tokens:
            return "ERR empty keys"
        shift_explicit = any(code_for_token(t)[0] == SHIFT_CODE for t in tokens)
        for token in tokens:
            code, needs_shift = code_for_token(token)
            if needs_shift and not shift_explicit:
                press_raw(keyboard, SHIFT_CODE)
            press_raw(keyboard, code)
        time.sleep(0.02)
        return "OK"
    if cmd == "key_up":
        keys = decode_b64(a[0]) if a else ""
        tokens = [t for chord in split_chords(keys) for t in chord]
        if not tokens:
            return "ERR empty keys"
        shift_explicit = any(code_for_token(t)[0] == SHIFT_CODE for t in tokens)
        for token in reversed(tokens):
            code, needs_shift = code_for_token(token)
            release_raw(keyboard, code)
            if needs_shift and not shift_explicit:
                release_raw(keyboard, SHIFT_CODE)
        time.sleep(0.02)
        return "OK"
    return "ERR unknown operation: %s" % cmd


def main():
    global pointer, keyboard, wheel
    try:
        query_screen_dims()
        init_cursor()
        pointer, keyboard, wheel = make_devices()
    except Exception as exc:
        fail_startup("uinput setup failed: %s" % exc)
    # Give KWin/libinput time to discover the fresh virtual devices.
    time.sleep(0.35)
    print("READY", flush=True)
    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                print(handle(line), flush=True)
            except Exception as exc:
                print("ERR " + str(exc), flush=True)
    finally:
        release_all(keyboard)
        for dev in (pointer, keyboard, wheel):
            try:
                dev.close()
            except Exception:
                pass


if __name__ == "__main__":
    main()
