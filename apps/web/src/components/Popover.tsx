import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { cx } from "./ui";

/**
 * Small anchored panel (system health, simulator, menus). Opens under its trigger,
 * closes on Escape, outside click, or when focus leaves.
 */
export function Popover({
  trigger,
  children,
  label,
  role = "dialog",
  align = "end",
  width = 320,
  className,
}: {
  /** Render the trigger; spread `props` onto a <button>. */
  trigger: (props: { onClick: () => void; "aria-expanded": boolean; "aria-haspopup": "dialog" | "menu"; "aria-controls": string }, open: boolean) => ReactNode;
  children: ReactNode | ((close: () => void) => ReactNode);
  label: string;
  /** `menu` for a list of actions, `dialog` (default) for an informational panel. */
  role?: "dialog" | "menu";
  align?: "start" | "end";
  width?: number;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = () => setOpen(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        rootRef.current?.querySelector<HTMLElement>("button")?.focus();
      }
    };
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      {trigger({ onClick: () => setOpen((o) => !o), "aria-expanded": open, "aria-haspopup": role, "aria-controls": id }, open)}
      {open && (
        <div
          id={id}
          role={role}
          aria-label={label}
          style={{ width }}
          className={cx("absolute top-full z-40 mt-2 max-w-[calc(100vw-32px)] animate-pop-in rounded-xl bg-surface shadow-pop", align === "end" ? "right-0 origin-top-right" : "left-0 origin-top-left", className)}
        >
          {typeof children === "function" ? children(close) : children}
        </div>
      )}
    </div>
  );
}

/** One choice in a popover menu: a title and a one-line plain-English description. */
export function MenuItem({ title, description, onSelect, disabled }: { title: string; description?: string; onSelect: () => void; disabled?: boolean }) {
  return (
    <button type="button" role="menuitem" disabled={disabled} onClick={onSelect} className="block w-full rounded-lg px-3 py-2 text-left hover:bg-tint disabled:opacity-45">
      <span className="block text-sm font-medium text-ink">{title}</span>
      {description && <span className="mt-0.5 block text-xs text-muted">{description}</span>}
    </button>
  );
}
