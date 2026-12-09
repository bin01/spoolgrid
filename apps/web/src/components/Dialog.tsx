import { useEffect, useId, useRef, type CSSProperties, type ReactNode } from "react";
import { X } from "lucide-react";
import { IconButton, cx } from "./ui";

/** Escape to close, focus moves in on open and returns on close, page scroll is locked. */
function useOverlay(open: boolean, onClose: () => void, panelRef: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    panelRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      previouslyFocused?.focus?.({ preventScroll: true });
    };
  }, [open, onClose, panelRef]);
}

/** Centered modal, used for the Add printer flow. */
export function Dialog({
  open,
  onClose,
  title,
  subtitle,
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
  headerExtra?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  useOverlay(open, onClose, panelRef);
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto px-4 py-10 sm:py-14" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <button type="button" aria-label="Close dialog" tabIndex={-1} className="fixed inset-0 animate-fade-in cursor-default bg-ink/25" onClick={onClose} />
      <div ref={panelRef} tabIndex={-1} style={style} className={cx("relative w-full max-w-[760px] animate-pop-in rounded-xl bg-surface shadow-pop outline-none", className)}>
        <header className="flex items-start justify-between gap-4 border-b border-line px-6 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="truncate text-lg font-semibold text-ink">
              {title}
            </h2>
            {subtitle && <div className="mt-0.5 text-sm text-muted">{subtitle}</div>}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {headerExtra}
            <IconButton onClick={onClose} aria-label="Close">
              <X className="size-4" aria-hidden />
            </IconButton>
          </div>
        </header>
        <div className="px-6 py-5">{children}</div>
        {footer && <footer className="flex items-center justify-between gap-3 border-t border-line px-6 py-3">{footer}</footer>}
      </div>
    </div>
  );
}

/**
 * Right-hand slide-over for inspectors (a job, a printer). The page stays visible behind a
 * light scrim so the operator keeps their place.
 */
export function Drawer({
  open,
  onClose,
  label,
  header,
  footer,
  children,
  width = 520,
}: {
  open: boolean;
  onClose: () => void;
  /** Accessible name, e.g. "Job inspector". */
  label: string;
  header: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  width?: number;
}) {
  const panelRef = useRef<HTMLElement>(null);
  useOverlay(open, onClose, panelRef);
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label={label}>
      <button type="button" aria-label="Close" tabIndex={-1} className="absolute inset-0 animate-fade-in cursor-default bg-ink/10" onClick={onClose} />
      <aside ref={panelRef} tabIndex={-1} style={{ maxWidth: width }} className="relative flex h-full w-full animate-drawer-in flex-col bg-surface shadow-drawer outline-none">
        <header className="flex items-start justify-between gap-4 border-b border-line px-6 py-5">
          <div className="min-w-0 flex-1">{header}</div>
          <IconButton onClick={onClose} aria-label="Close" className="-mr-1.5 -mt-1">
            <X className="size-4" aria-hidden />
          </IconButton>
        </header>
        <div className="flex-1 overflow-y-auto px-6 py-5">{children}</div>
        {footer && <footer className="flex flex-wrap items-center gap-2 border-t border-line px-6 py-3">{footer}</footer>}
      </aside>
    </div>
  );
}
