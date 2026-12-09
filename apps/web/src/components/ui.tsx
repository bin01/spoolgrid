import { useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import type { Tone } from "../lib/types";

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

// ---------------------------------------------------------------------------
// Tones
// ---------------------------------------------------------------------------

const TONE_TEXT: Record<Tone, string> = {
  ok: "text-ok",
  warn: "text-warn",
  bad: "text-bad",
  info: "text-info",
  neutral: "text-fg-muted",
};

const TONE_PILL: Record<Tone, string> = {
  ok: "bg-ok-soft text-ok ring-ok/25",
  warn: "bg-warn-soft text-warn ring-warn/25",
  bad: "bg-bad-soft text-bad ring-bad/30",
  info: "bg-info-soft text-info ring-info/25",
  neutral: "bg-neutral-soft text-fg-muted ring-ink-500/60",
};

const TONE_DOT: Record<Tone, string> = {
  ok: "bg-ok",
  warn: "bg-warn",
  bad: "bg-bad",
  info: "bg-info",
  neutral: "bg-fg-subtle",
};

export const toneText = (tone: Tone) => TONE_TEXT[tone];

export function Dot({ tone, pulse = false, className }: { tone: Tone; pulse?: boolean; className?: string }) {
  return (
    <span className={cx("relative inline-flex size-1.5 shrink-0", className)}>
      {pulse && <span className={cx("absolute inline-flex size-full rounded-full opacity-60 animate-ping", TONE_DOT[tone])} />}
      <span className={cx("relative inline-flex size-1.5 rounded-full", TONE_DOT[tone])} />
    </span>
  );
}

export function Pill({
  tone,
  children,
  dot = false,
  pulse = false,
  className,
  title,
}: {
  tone: Tone;
  children: ReactNode;
  dot?: boolean;
  pulse?: boolean;
  className?: string;
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cx(
        "inline-flex h-5 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[5px] px-1.5 text-[11px] font-medium leading-none ring-1 ring-inset",
        TONE_PILL[tone],
        className,
      )}
    >
      {dot && <Dot tone={tone} pulse={pulse} />}
      {children}
    </span>
  );
}

export function Chip({ children, className, title }: { children: ReactNode; className?: string; title?: string }) {
  return (
    <span
      title={title}
      className={cx(
        "inline-flex h-5 items-center whitespace-nowrap rounded-[5px] bg-ink-750 px-1.5 font-mono text-[10.5px] leading-none text-fg-muted ring-1 ring-inset ring-ink-600",
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded border border-ink-600 bg-ink-800 px-1 font-mono text-[10px] text-fg-subtle">
      {children}
    </kbd>
  );
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

type Variant = "primary" | "secondary" | "ghost" | "danger" | "warn";
type Size = "xs" | "sm" | "md";

const VARIANT: Record<Variant, string> = {
  primary: "bg-fg text-ink-950 hover:bg-white shadow-[0_1px_0_0_#ffffff30_inset] disabled:bg-fg/50",
  secondary: "bg-ink-750 text-fg ring-1 ring-inset ring-ink-600 hover:bg-ink-700 hover:ring-ink-500",
  ghost: "text-fg-muted hover:text-fg hover:bg-ink-750",
  danger: "bg-bad-soft text-bad ring-1 ring-inset ring-bad/30 hover:bg-bad/20",
  warn: "bg-warn-soft text-warn ring-1 ring-inset ring-warn/30 hover:bg-warn/20",
};

const SIZE: Record<Size, string> = {
  xs: "h-6 px-2 text-[11px] gap-1 rounded-[5px]",
  sm: "h-7 px-2.5 text-xs gap-1.5 rounded-md",
  md: "h-8 px-3 text-[13px] gap-2 rounded-md",
};

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> {
  variant?: Variant;
  size?: Size;
  icon?: ReactNode;
  loading?: boolean;
  /** May return a promise; the button shows a spinner and disables itself until it settles. */
  onClick?: () => unknown;
}

export function Button({ variant = "secondary", size = "sm", icon, loading, onClick, disabled, className, children, type, ...rest }: ButtonProps) {
  const [pending, setPending] = useState(false);
  const busy = loading || pending;
  const handle = async () => {
    if (!onClick || busy) return;
    const result = onClick();
    if (result instanceof Promise) {
      setPending(true);
      try {
        await result;
      } catch {
        // Errors are surfaced by the caller (toasts).
      } finally {
        setPending(false);
      }
    }
  };
  return (
    <button
      type={type ?? "button"}
      disabled={disabled || busy}
      onClick={() => void handle()}
      className={cx(
        "inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap font-medium transition-colors duration-100 disabled:cursor-not-allowed disabled:opacity-45",
        VARIANT[variant],
        SIZE[size],
        className,
      )}
      {...rest}
    >
      {busy ? <Loader2 className="size-3.5 animate-spin" /> : icon}
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

export function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return <section className={cx("rounded-lg border border-ink-700 bg-ink-900", className)}>{children}</section>;
}

export function PanelHeader({
  title,
  subtitle,
  icon,
  actions,
  className,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cx("flex items-center justify-between gap-3 border-b border-ink-700 px-4 py-3", className)}>
      <div className="flex min-w-0 items-center gap-2.5">
        {icon && <span className="text-fg-subtle">{icon}</span>}
        <div className="min-w-0">
          <h2 className="truncate text-[13px] font-semibold tracking-[-0.005em] text-fg">{title}</h2>
          {subtitle && <p className="truncate text-xs text-fg-subtle">{subtitle}</p>}
        </div>
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
    </header>
  );
}

export function Label({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx("text-[10.5px] font-medium uppercase tracking-[0.08em] text-fg-subtle", className)}>{children}</div>;
}

export function KeyValue({ label, children, mono = false }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <Label>{label}</Label>
      <div className={cx("mt-1 truncate text-[13px] text-fg", mono && "font-mono text-xs")}>{children}</div>
    </div>
  );
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
      {icon && <div className="text-fg-faint">{icon}</div>}
      <div className="text-[13px] font-medium text-fg-muted">{title}</div>
      {children && <div className="max-w-sm text-xs leading-relaxed text-fg-subtle">{children}</div>}
    </div>
  );
}

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size="xs"
      variant="ghost"
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      }}
    >
      {copied ? "Copied" : label}
    </Button>
  );
}
