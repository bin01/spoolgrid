import { useEffect, useId, useRef, type CSSProperties, type ReactNode } from "react";
import { X } from "lucide-react";
import { cx } from "./ui";

/**
 * Centered modal shell shared by the Print Doctor and the White-Label setup preview.
 * Escape and backdrop clicks close it; focus moves into the dialog on open and returns on close.
 */
export function Dialog({
  open,
  onClose,
  title,
  subtitle,
  icon,
  headerExtra,
  footer,
  children,
  className,
  style,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  headerExtra?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      previouslyFocused?.focus?.();
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto px-4 py-10 sm:py-16" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <button type="button" aria-label="Close dialog" tabIndex={-1} className="fixed inset-0 animate-fade-in cursor-default bg-black/60 backdrop-blur-[2px]" onClick={onClose} />
      <div
        ref={panelRef}
        tabIndex={-1}
        style={style}
        className={cx("relative w-full max-w-[760px] animate-fade-in rounded-xl border border-ink-600 bg-ink-900 shadow-2xl shadow-black/60 outline-none", className)}
      >
        <header className="flex items-start justify-between gap-4 border-b border-ink-700 px-5 py-4">
          <div className="flex min-w-0 items-start gap-3">
            {icon && <span className="mt-0.5 text-fg-subtle">{icon}</span>}
            <div className="min-w-0">
              <h2 id={titleId} className="truncate text-[14px] font-semibold tracking-[-0.01em] text-fg">
                {title}
              </h2>
              {subtitle && <div className="mt-0.5 text-xs text-fg-subtle">{subtitle}</div>}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {headerExtra}
            <button type="button" onClick={onClose} className="rounded p-1 text-fg-subtle hover:bg-ink-750 hover:text-fg" aria-label="Close">
              <X className="size-4" />
            </button>
          </div>
        </header>
        <div className="px-5 py-5">{children}</div>
        {footer && <footer className="flex items-center justify-between gap-3 border-t border-ink-700 px-5 py-3">{footer}</footer>}
      </div>
    </div>
  );
}
