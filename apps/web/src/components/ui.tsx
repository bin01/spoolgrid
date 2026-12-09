import { useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { Check, ChevronRight, Copy, Loader2 } from "lucide-react";
import type { Tone } from "../lib/types";

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

// ---------------------------------------------------------------------------
// Status: a dot and plain words. Never a wall of colour.
// ---------------------------------------------------------------------------

const TONE_DOT: Record<Tone, string> = {
  ok: "bg-ok",
  warn: "bg-warn",
  bad: "bg-bad",
  info: "bg-subtle",
  neutral: "bg-faint",
};

const TONE_TEXT: Record<Tone, string> = {
  ok: "text-ink",
  warn: "text-warn-ink",
  bad: "text-bad-ink",
  info: "text-ink",
  neutral: "text-muted",
};

const TONE_BADGE: Record<Tone, string> = {
  ok: "bg-ok-soft text-ok-ink",
  warn: "bg-warn-soft text-warn-ink",
  bad: "bg-bad-soft text-bad-ink",
  info: "bg-tint text-muted",
  neutral: "bg-tint text-muted",
};

export function Dot({ tone, className }: { tone: Tone; className?: string }) {
  return <span aria-hidden className={cx("inline-block size-2 shrink-0 rounded-full", TONE_DOT[tone], className)} />;
}

/** Dot + label, the standard way to show health or job status. */
export function Status({ tone, children, title, className }: { tone: Tone; children: ReactNode; title?: string; className?: string }) {
  return (
    <span title={title} className={cx("inline-flex min-w-0 items-center gap-2 text-sm", TONE_TEXT[tone], className)}>
      <Dot tone={tone} />
      <span className="truncate">{children}</span>
    </span>
  );
}

/** Soft, low-chroma badge for the few places a state needs a container. */
export function Badge({ tone = "neutral", children, title, className }: { tone?: Tone; children: ReactNode; title?: string; className?: string }) {
  return (
    <span title={title} className={cx("inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 text-2xs font-medium", TONE_BADGE[tone], className)}>
      {children}
    </span>
  );
}

/** Quiet neutral tag, e.g. `Order Bundle` next to a document name. */
export function Tag({ children, title, className }: { children: ReactNode; title?: string; className?: string }) {
  return (
    <span title={title} className={cx("inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-[5px] border border-line px-1.5 text-2xs text-muted", className)}>
      {children}
    </span>
  );
}

/** Monospace token. Only used inside inspectors and Developers, never on the packing floor. */
export function Code({ children, title, className }: { children: ReactNode; title?: string; className?: string }) {
  return (
    <code title={title} className={cx("rounded-[5px] bg-tint px-1.5 py-0.5 font-mono text-xs text-muted", className)}>
      {children}
    </code>
  );
}

/** Hairline indeterminate bar for a row whose request is in flight. */
export function ProgressHairline({ className }: { className?: string }) {
  return (
    <span aria-hidden className={cx("pointer-events-none absolute inset-x-0 bottom-0 block h-px overflow-hidden bg-line", className)}>
      <span className="block h-full w-2/5 animate-progress bg-subtle" />
    </span>
  );
}

/** Trailing chevron that nudges right on row hover: "click to inspect". */
export function RowChevron({ className }: { className?: string }) {
  return (
    <ChevronRight
      aria-hidden
      className={cx("size-4 shrink-0 text-faint transition-transform duration-150 ease-out-quint group-hover:translate-x-0.5 group-hover:text-muted group-focus-visible:translate-x-0.5", className)}
    />
  );
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

type Variant = "primary" | "secondary" | "ghost" | "danger";
type Size = "sm" | "md";

const VARIANT: Record<Variant, string> = {
  primary: "bg-brand text-white hover:bg-brand-strong",
  secondary: "border border-line-strong bg-surface text-ink hover:bg-tint",
  ghost: "text-muted hover:bg-tint hover:text-ink",
  danger: "border border-line-strong bg-surface text-bad-ink hover:bg-bad-soft",
};

const SIZE: Record<Size, string> = {
  sm: "h-7 gap-1.5 rounded-md px-2.5 text-xs",
  md: "h-8 gap-2 rounded-md px-3 text-sm",
};

export const buttonClass = (variant: Variant = "secondary", size: Size = "md", className?: string) =>
  cx(
    "inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap font-medium transition-[background-color,border-color,color,transform] duration-100 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-45",
    VARIANT[variant],
    SIZE[size],
    className,
  );

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> {
  variant?: Variant;
  size?: Size;
  icon?: ReactNode;
  loading?: boolean;
  /** May return a promise; the button then shows a spinner until it settles. Optimistic actions return nothing and never spin. */
  onClick?: () => unknown;
}

export function Button({ variant = "secondary", size = "md", icon, loading, onClick, disabled, className, children, type, ...rest }: ButtonProps) {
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
    <button type={type ?? "button"} disabled={disabled || busy} aria-busy={busy || undefined} onClick={() => void handle()} className={buttonClass(variant, size, className)} {...rest}>
      {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : icon}
      {children}
    </button>
  );
}

/** Square icon-only button. Always give it an `aria-label`. */
export function IconButton({ children, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={cx("inline-flex size-7 shrink-0 items-center justify-center rounded-md text-subtle transition-[background-color,color,transform] duration-100 hover:bg-tint hover:text-ink active:scale-[0.98] disabled:opacity-45", className)}
      {...rest}
    >
      {children}
    </button>
  );
}

export function CopyButton({ value, label = "Copy", className }: { value: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={cx("inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted transition-[background-color,color,transform] duration-100 hover:bg-tint hover:text-ink active:scale-[0.98]", className)}
      onClick={() => {
        void navigator.clipboard?.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? <Check className="size-3.5 text-ok-ink" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
      {copied ? "Copied" : label}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Segmented control (mode switches, filters). Instant: no animation on tab changes.
// ---------------------------------------------------------------------------

export function Segmented<T extends string | number>({
  value,
  onChange,
  options,
  ariaLabel,
  size = "md",
  className,
}: {
  value: T;
  onChange: (value: T) => void;
  options: ReadonlyArray<{ value: T; label: ReactNode; title?: string }>;
  ariaLabel: string;
  size?: Size;
  className?: string;
}) {
  return (
    <div role="radiogroup" aria-label={ariaLabel} className={cx("inline-flex shrink-0 items-center rounded-lg bg-tint p-0.5", className)}>
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={String(o.value)}
            type="button"
            role="radio"
            aria-checked={active}
            title={o.title}
            onClick={() => onChange(o.value)}
            className={cx(
              "inline-flex items-center gap-1.5 whitespace-nowrap rounded-md font-medium",
              size === "sm" ? "h-6 px-2 text-xs" : "h-7 px-3 text-sm",
              active ? "bg-surface text-ink shadow-[0_0_0_1px_var(--color-line),0_1px_2px_oklch(0.19_0.012_255/0.06)]" : "text-muted hover:text-ink",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx("rounded-lg border border-line bg-surface", className)}>{children}</div>;
}

/** Section title row: 14px title, optional one-line description, actions on the right. */
export function SectionHeader({ title, description, actions, className }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <div className={cx("flex items-end justify-between gap-4", className)}>
      <div className="min-w-0">
        <h2 className="text-base font-semibold text-ink">{title}</h2>
        {description && <p className="mt-0.5 text-sm text-muted">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

/** Small field / group label. Sentence case, never shouting. */
export function Label({ children, className, htmlFor }: { children: ReactNode; className?: string; htmlFor?: string }) {
  const cls = cx("block text-xs font-medium text-muted", className);
  return htmlFor ? (
    <label htmlFor={htmlFor} className={cls}>
      {children}
    </label>
  ) : (
    <div className={cls}>{children}</div>
  );
}

export const inputClass =
  "h-8 w-full min-w-0 rounded-md border border-line-strong bg-surface px-2.5 text-sm text-ink outline-none placeholder:text-faint focus:border-brand focus:ring-2 focus:ring-brand/15 disabled:bg-tint disabled:text-subtle";

/** Label / value line for inspector drawers. */
export function Detail({ label, children, mono = false }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-6 py-1.5">
      <dt className="shrink-0 text-sm text-muted">{label}</dt>
      <dd className={cx("min-w-0 truncate text-right text-ink", mono ? "font-mono text-xs" : "text-sm")}>{children}</dd>
    </div>
  );
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-14 text-center">
      <div className="text-base font-medium text-ink">{title}</div>
      {children && <div className="mt-1 max-w-sm text-sm text-muted">{children}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/** Closed-by-default disclosure for deep detail (raw telemetry, saved templates, …). */
export function Disclosure({ summary, meta, children, defaultOpen = false, open, onToggle, className }: { summary: ReactNode; meta?: ReactNode; children: ReactNode; defaultOpen?: boolean; open?: boolean; onToggle?: (open: boolean) => void; className?: string }) {
  const [inner, setInner] = useState(defaultOpen);
  const isOpen = open ?? inner;
  return (
    <div className={className}>
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => {
          setInner(!isOpen);
          onToggle?.(!isOpen);
        }}
        className="group flex w-full items-center justify-between gap-3 rounded-md py-1.5 text-left text-sm font-medium text-ink"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <ChevronRight aria-hidden className={cx("size-4 shrink-0 text-subtle", isOpen && "rotate-90")} />
          <span className="truncate">{summary}</span>
        </span>
        {meta && <span className="shrink-0 text-xs font-normal text-subtle">{meta}</span>}
      </button>
      {isOpen && <div className="pt-2">{children}</div>}
    </div>
  );
}

/** Light code well. Mono lives here and nowhere on the resting surfaces. */
export function CodeBlock({ children, className }: { children: ReactNode; className?: string }) {
  return <pre className={cx("overflow-auto rounded-md border border-line bg-tint px-3 py-2.5 font-mono text-xs leading-5 text-ink", className)}>{children}</pre>;
}
