import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";

export type DropdownOption = {
  value: string;
  label: string;
  disabled?: boolean;
  title?: string;
};

export function Dropdown({
  value,
  options,
  onChange,
  disabled = false,
  className = "",
  title,
  ariaLabel,
  placeholder = "Select…",
  emptyText = "No options",
  align = "left",
}: {
  value: string;
  options: DropdownOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
  title?: string;
  ariaLabel?: string;
  placeholder?: string;
  emptyText?: string;
  align?: "left" | "right";
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  const selected = options.find((o) => o.value === value);
  const label = selected?.label ?? (value || placeholder);

  useEffect(() => {
    if (!open) return;
    const onDocumentMouseDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDocumentMouseDown);
    return () => document.removeEventListener("mousedown", onDocumentMouseDown);
  }, [open]);

  const openMenu = useCallback(() => {
    if (disabled) return;
    const index = options.findIndex((o) => o.value === value);
    setActiveIndex(index >= 0 ? index : 0);
    setOpen(true);
  }, [disabled, options, value]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) buttonRef.current?.focus();
  }, []);

  const move = useCallback(
    (direction: 1 | -1) => {
      if (!options.length) return;
      setActiveIndex((previous) => {
        let next = previous;
        for (let step = 0; step < options.length; step += 1) {
          next = (next + direction + options.length) % options.length;
          if (!options[next]?.disabled) return next;
        }
        return previous;
      });
    },
    [options],
  );

  const select = useCallback(
    (index: number) => {
      const option = options[index];
      if (!option || option.disabled) return;
      onChange(option.value);
      closeMenu(true);
    },
    [closeMenu, onChange, options],
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (!open) {
        if (
          event.key === "ArrowDown" ||
          event.key === "ArrowUp" ||
          event.key === "Enter" ||
          event.key === " "
        ) {
          event.preventDefault();
          openMenu();
        }
        return;
      }
      switch (event.key) {
        case "Escape":
          event.preventDefault();
          closeMenu(true);
          break;
        case "ArrowDown":
          event.preventDefault();
          move(1);
          break;
        case "ArrowUp":
          event.preventDefault();
          move(-1);
          break;
        case "Enter":
        case " ":
          event.preventDefault();
          if (activeIndex >= 0) select(activeIndex);
          break;
        case "Home":
          event.preventDefault();
          setActiveIndex(0);
          break;
        case "End":
          event.preventDefault();
          setActiveIndex(Math.max(0, options.length - 1));
          break;
        case "Tab":
          closeMenu(false);
          break;
        default:
          break;
      }
    },
    [activeIndex, closeMenu, move, open, openMenu, options.length, select],
  );

  return (
    <div className={`dropdown ${className}`.trim()} ref={rootRef}>
      <button
        type="button"
        ref={buttonRef}
        className="dropdown-button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel ?? title ?? label}
        title={title ?? label}
        onClick={() => (open ? closeMenu() : openMenu())}
        onKeyDown={onKeyDown}
      >
        <span className="dropdown-label">{label}</span>
        <span className="dropdown-caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <ul
          className={`dropdown-menu ${align === "right" ? "right" : ""}`.trim()}
          role="listbox"
          aria-label={ariaLabel ?? title}
        >
          {options.length === 0 && <li className="dropdown-empty">{emptyText}</li>}
          {options.map((option, index) => (
            <li key={`${option.value}-${index}`} role="option" aria-selected={option.value === value}>
              <button
                type="button"
                className={`dropdown-option ${option.value === value ? "selected" : ""} ${
                  index === activeIndex ? "active" : ""
                }`.trim()}
                disabled={option.disabled}
                title={option.title ?? option.label}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => select(index)}
              >
                {option.label}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
