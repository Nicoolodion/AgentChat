import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

export type DropdownOption = {
  value: string;
  label: string;
  disabled?: boolean;
  title?: string;
  /** Secondary line shown under the label in the menu. */
  description?: string;
  /** Right-aligned muted text (e.g. a model id or file count). */
  meta?: string;
  /** Right-aligned pill badge (e.g. VIS/TOOL or ACTIVE). */
  badge?: string;
  /** Section header rendered above the option. */
  group?: string;
  /** Extra text used only for search matching. */
  keywords?: string;
};

type MenuPosition = {
  up: boolean;
  right: boolean;
  maxHeight: number;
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
  searchable = false,
  searchPlaceholder = "search…",
  maxMenuHeight = 320,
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
  searchable?: boolean;
  searchPlaceholder?: string;
  maxMenuHeight?: number;
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [search, setSearch] = useState("");
  const [position, setPosition] = useState<MenuPosition>({
    up: false,
    right: align === "right",
    maxHeight: maxMenuHeight,
  });
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const selected = options.find((o) => o.value === value);
  const label = selected?.label ?? (value || placeholder);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return options;
    const tokens = query.split(/\s+/).filter(Boolean);
    return options.filter((option) => {
      const haystack = [
        option.value,
        option.label,
        option.description ?? "",
        option.meta ?? "",
        option.badge ?? "",
        option.group ?? "",
        option.keywords ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    });
  }, [options, search]);

  useEffect(() => {
    if (!open) return;
    const onDocumentMouseDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
        setSearch("");
      }
    };
    document.addEventListener("mousedown", onDocumentMouseDown);
    return () => document.removeEventListener("mousedown", onDocumentMouseDown);
  }, [open]);

  useEffect(() => {
    if (!open || !searchable) return;
    const raf = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [open, searchable]);

  // Position the menu against the viewport so bottom-anchored pickers (the
  // composer's effort selector) open upward instead of running off-screen.
  const updatePosition = useCallback(() => {
    const button = buttonRef.current;
    const panel = panelRef.current;
    if (!button) return;
    const rect = button.getBoundingClientRect();
    const panelWidth = panel?.getBoundingClientRect().width ?? Math.max(rect.width, 240);
    const naturalHeight = panel?.scrollHeight ?? maxMenuHeight;
    const gap = 8;
    const spaceBelow = window.innerHeight - rect.bottom - gap;
    const spaceAbove = rect.top - gap;
    const wantsUp = spaceBelow < Math.min(naturalHeight, 220) && spaceAbove > spaceBelow;
    const available = wantsUp ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(120, Math.min(maxMenuHeight, available));
    let right = align === "right";
    if (!right && rect.left + panelWidth > window.innerWidth - gap) right = true;
    if (right && rect.right - panelWidth < gap) right = false;
    setPosition({ up: wantsUp, right, maxHeight });
  }, [align, maxMenuHeight]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const onResize = () => updatePosition();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open, filtered.length, searchable, updatePosition]);

  const openMenu = useCallback(() => {
    if (disabled) return;
    const index = options.findIndex((o) => o.value === value);
    setActiveIndex(index >= 0 ? index : 0);
    setSearch("");
    setOpen(true);
  }, [disabled, options, value]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    setSearch("");
    if (restoreFocus) buttonRef.current?.focus();
  }, []);

  const move = useCallback(
    (direction: 1 | -1) => {
      if (!filtered.length) return;
      setActiveIndex((previous) => {
        let next = previous;
        for (let step = 0; step < filtered.length; step += 1) {
          next = (next + direction + filtered.length) % filtered.length;
          if (!filtered[next]?.disabled) return next;
        }
        return previous;
      });
    },
    [filtered],
  );

  const select = useCallback(
    (index: number) => {
      const option = filtered[index];
      if (!option || option.disabled) return;
      onChange(option.value);
      closeMenu(true);
    },
    [closeMenu, filtered, onChange],
  );

  useEffect(() => {
    if (!open) return;
    if (search.trim()) {
      setActiveIndex(0);
    } else {
      const index = filtered.findIndex((o) => o.value === value);
      setActiveIndex(index >= 0 ? index : 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, open]);

  const handleListKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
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
          event.preventDefault();
          if (activeIndex >= 0) select(activeIndex);
          break;
        case "Home":
          event.preventDefault();
          setActiveIndex(0);
          break;
        case "End":
          event.preventDefault();
          setActiveIndex(Math.max(0, filtered.length - 1));
          break;
        case "Tab":
          closeMenu(false);
          break;
        default:
          break;
      }
    },
    [activeIndex, closeMenu, filtered.length, move, select],
  );

  const onButtonKeyDown = useCallback(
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
      handleListKeyDown(event);
    },
    [handleListKeyDown, open, openMenu],
  );

  let previousGroup: string | undefined;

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
        onKeyDown={onButtonKeyDown}
      >
        <span className="dropdown-label">{label}</span>
        <span className="dropdown-caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div
          ref={panelRef}
          className={`dropdown-panel ${position.up ? "up" : ""} ${
            position.right ? "right" : ""
          }`.trim()}
          onKeyDown={searchable ? undefined : handleListKeyDown}
        >
          {searchable && (
            <input
              ref={searchRef}
              type="text"
              role="searchbox"
              aria-label={`Search ${ariaLabel ?? title ?? "options"}`}
              className="dropdown-search"
              value={search}
              placeholder={searchPlaceholder}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={handleListKeyDown}
            />
          )}
          <ul
            className="dropdown-menu"
            role="listbox"
            aria-label={ariaLabel ?? title}
            style={{ maxHeight: position.maxHeight }}
          >
            {filtered.length === 0 && <li className="dropdown-empty">{emptyText}</li>}
            {filtered.map((option, index) => {
              const showGroup = Boolean(option.group) && option.group !== previousGroup;
              previousGroup = option.group;
              return (
                <li
                  key={`${option.value}-${index}`}
                  role="option"
                  aria-selected={option.value === value}
                >
                  {showGroup && <div className="dropdown-group-label">{option.group}</div>}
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
                    <span className="dropdown-option-main">
                      <span className="dropdown-option-label">{option.label}</span>
                      {option.description && (
                        <span className="dropdown-option-desc">{option.description}</span>
                      )}
                    </span>
                    {option.badge && <span className="dropdown-option-badge">{option.badge}</span>}
                    {option.meta && <span className="dropdown-option-meta">{option.meta}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
