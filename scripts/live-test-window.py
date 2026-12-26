#!/usr/bin/env python3
"""Small safe desktop target for live computer-use tests.

Launches a Tk window titled "AgentChat Live Test" with a text entry and a
Submit button. Every key/click/value event is appended as JSON lines to the
given log path so the live harness (or the agent) can verify what actually
happened without touching the user's real apps.

Usage (run on the host desktop):
  python3 scripts/live-test-window.py --log /tmp/agentchat-live-test.jsonl --seconds 120
"""

import argparse
import json
import os
import time
import tkinter as tk


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--log", default="/tmp/agentchat-live-test.jsonl")
    parser.add_argument("--seconds", type=float, default=120.0)
    parser.add_argument("--title", default="AgentChat Live Test")
    args = parser.parse_args()

    log_path = args.log
    try:
        os.remove(log_path)
    except OSError:
        pass

    def log(event: str, **fields: object) -> None:
        entry = {"ts": time.time(), "event": event, **fields}
        with open(log_path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")

    root = tk.Tk()
    root.title(args.title)
    root.geometry("560x560+400+300")

    entry = tk.Entry(root, font=("Arial", 18), name="entry")
    entry.pack(fill="x", padx=12, pady=(14, 6))

    button = tk.Button(root, text="Submit", font=("Arial", 16), name="submit")
    button.pack(fill="x", padx=12, pady=6)

    status = tk.Label(root, text="Ready", font=("Arial", 14), fg="#146c2e")
    status.pack(pady=(6, 4))

    text_frame = tk.Frame(root)
    text_frame.pack(fill="both", expand=True, padx=12, pady=(6, 12))
    scrollbar = tk.Scrollbar(text_frame)
    scrollbar.pack(side="right", fill="y")
    text = tk.Text(text_frame, font=("Arial", 12), height=8, yscrollcommand=scrollbar.set)
    text.pack(side="left", fill="both", expand=True)
    scrollbar.config(command=text.yview)
    for i in range(1, 81):
        text.insert("end", f"Line {i:02d} - scroll and drag test content\n")
    text.config(state="disabled")

    drag_state = {"active": False, "last": None}

    def on_drag_start(event: tk.Event) -> None:
        drag_state["active"] = True
        drag_state["last"] = (event.x, event.y)
        log("drag_start", x=event.x, y=event.y)

    def on_drag_motion(event: tk.Event) -> None:
        if not drag_state["active"]:
            return
        last = drag_state["last"] or (event.x, event.y)
        log("drag_motion", x=event.x, y=event.y, dx=event.x - last[0], dy=event.y - last[1])
        drag_state["last"] = (event.x, event.y)

    def on_drag_end(event: tk.Event) -> None:
        drag_state["active"] = False
        log("drag_end", x=event.x, y=event.y)

    def on_scroll(event: tk.Event) -> None:
        delta = getattr(event, "delta", 0)
        if getattr(event, "num", None) == 4:
            delta = 120
        elif getattr(event, "num", None) == 5:
            delta = -120
        log("scroll", delta=delta)
        root.after_idle(lambda: log("scroll_after", yview=list(text.yview())))

    text.bind("<ButtonPress-1>", on_drag_start)
    text.bind("<B1-Motion>", on_drag_motion)
    text.bind("<ButtonRelease-1>", on_drag_end)
    text.bind("<MouseWheel>", on_scroll)
    text.bind("<Button-4>", on_scroll)
    text.bind("<Button-5>", on_scroll)

    def on_entry_key(event: tk.Event) -> None:
        log("key", keysym=event.keysym, char=event.char)

    def on_entry_focus(_event: tk.Event) -> None:
        log("entry_focus")

    def on_click(event: tk.Event) -> None:
        log("click", x=event.x, y=event.y, widget="background")

    def on_submit() -> None:
        value = entry.get()
        log("submit_click", value=value)
        status.config(text="Submitted")
        root.update_idletasks()
        print(json.dumps({"submitted": value}), flush=True)

    def on_entry_change(*_args: object) -> None:
        log("entry_value", value=entry.get())

    entry.bind("<Key>", on_entry_key)
    entry.bind("<FocusIn>", on_entry_focus)
    root.bind("<Button-1>", on_click)
    button.bind("<Button-1>", lambda event: log("button_click", x=event.x, y=event.y))
    button.config(command=on_submit)

    # Track edits through a variable so clicks/typing can be verified even
    # without a <Key> binding firing for every synthetic event.
    value_var = tk.StringVar()
    entry.config(textvariable=value_var)
    value_var.trace_add("write", on_entry_change)

    root.update_idletasks()
    root.update()
    log(
        "layout",
        window=(root.winfo_rootx(), root.winfo_rooty(), root.winfo_width(), root.winfo_height()),
        entry=(entry.winfo_rootx(), entry.winfo_rooty(), entry.winfo_width(), entry.winfo_height()),
        button=(button.winfo_rootx(), button.winfo_rooty(), button.winfo_width(), button.winfo_height()),
        text=(text.winfo_rootx(), text.winfo_rooty(), text.winfo_width(), text.winfo_height()),
    )
    root.after(int(args.seconds * 1000), root.destroy)
    log("started", title=args.title)
    root.mainloop()
    log("closed")


if __name__ == "__main__":
    main()
