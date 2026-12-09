import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { CircleAlert, CircleCheck, Info, X } from "lucide-react";
import { cx } from "./ui";

type ToastKind = "success" | "error" | "info";

/** A follow-up the toast offers, e.g. `Inspect →` to open the job it announces. */
export interface ToastAction {
  label: string;
  onClick: () => void;
}

interface Toast {
  id: number;
  kind: ToastKind;
  title: string;
  detail?: string;
  action?: ToastAction;
}

/** Lets an optimistic toast ("Sending…") become its outcome in place, or disappear on rollback. */
export interface ToastHandle {
  update: (kind: ToastKind, title: string, detail?: string, action?: ToastAction) => void;
  dismiss: () => void;
}

type Push = (title: string, detail?: string, action?: ToastAction) => ToastHandle;

interface ToastApi {
  success: Push;
  error: Push;
  info: Push;
}

const ToastContext = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used inside <ToastProvider>");
  return ctx;
}

const ICONS: Record<ToastKind, ReactNode> = {
  success: <CircleCheck className="size-4 text-ok-ink" aria-hidden />,
  error: <CircleAlert className="size-4 text-bad-ink" aria-hidden />,
  info: <Info className="size-4 text-subtle" aria-hidden />,
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);

  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: number) => {
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setToasts((t) => t.filter((x) => x.id !== id));
  }, []);

  const arm = useCallback(
    (id: number, kind: ToastKind) => {
      clearTimeout(timers.current.get(id));
      timers.current.set(
        id,
        setTimeout(() => dismiss(id), kind === "error" ? 8000 : 5000),
      );
    },
    [dismiss],
  );

  const push = useCallback(
    (kind: ToastKind, title: string, detail?: string, action?: ToastAction): ToastHandle => {
      const id = nextId.current++;
      setToasts((t) => [...t.slice(-2), { id, kind, title, detail, action }]);
      arm(id, kind);
      return {
        update: (nextKind, nextTitle, nextDetail, nextAction) => {
          setToasts((t) => t.map((x) => (x.id === id ? { id, kind: nextKind, title: nextTitle, detail: nextDetail, action: nextAction } : x)));
          arm(id, nextKind);
        },
        dismiss: () => dismiss(id),
      };
    },
    [arm, dismiss],
  );

  const api = useMemo<ToastApi>(
    () => ({
      success: (title, detail, action) => push("success", title, detail, action),
      error: (title, detail, action) => push("error", title, detail, action),
      info: (title, detail, action) => push("info", title, detail, action),
    }),
    [push],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="pointer-events-none fixed bottom-5 left-5 z-[70] flex w-[360px] max-w-[calc(100vw-40px)] flex-col gap-2" role="region" aria-label="Notifications" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} role={t.kind === "error" ? "alert" : "status"} className="pointer-events-auto flex animate-toast-in items-start gap-2.5 rounded-lg bg-surface py-3 pl-3 pr-2 shadow-pop">
            <div className="mt-0.5">{ICONS[t.kind]}</div>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-ink">{t.title}</div>
              {t.detail && <div className="mt-0.5 whitespace-pre-line break-words text-xs text-muted">{t.detail}</div>}
              {t.action && (
                <button
                  type="button"
                  className="mt-1.5 text-xs font-medium text-brand hover:text-brand-strong"
                  onClick={() => {
                    t.action!.onClick();
                    dismiss(t.id);
                  }}
                >
                  {t.action.label}
                </button>
              )}
            </div>
            <button type="button" onClick={() => dismiss(t.id)} className={cx("inline-flex size-6 shrink-0 items-center justify-center rounded text-faint hover:bg-tint hover:text-ink")} aria-label="Dismiss notification">
              <X className="size-3.5" aria-hidden />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
