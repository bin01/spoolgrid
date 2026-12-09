import { useState } from "react";
import { LocationHintSchema, type LocationHint } from "@spoolgrid/protocol";
import { Building2, KeyRound } from "lucide-react";
import type { SessionState } from "../hooks/useSession";
import { explainError } from "../lib/api";
import { Logo } from "./Header";
import { Button, Card, Disclosure, Label, cx, inputClass } from "./ui";

const REGIONS: Array<{ id: LocationHint; label: string }> = [
  { id: "wnam", label: "Western North America" },
  { id: "enam", label: "Eastern North America" },
  { id: "weur", label: "Western Europe" },
  { id: "eeur", label: "Eastern Europe" },
  { id: "apac", label: "Asia-Pacific" },
  { id: "oc", label: "Oceania" },
  { id: "sam", label: "South America" },
  { id: "afr", label: "Africa" },
  { id: "me", label: "Middle East" },
];

export function guessRegion(): LocationHint {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (/Los_Angeles|Denver|Phoenix|Vancouver|Anchorage|Honolulu/i.test(tz)) return "wnam";
    if (/New_York|Chicago|Toronto|Detroit|Boston|Atlanta/i.test(tz)) return "enam";
    if (/London|Paris|Berlin|Amsterdam|Madrid|Dublin/i.test(tz)) return "weur";
    if (/Warsaw|Prague|Athens|Helsinki|Bucharest/i.test(tz)) return "eeur";
    if (/Tokyo|Singapore|Seoul|Hong_Kong|Kolkata|Shanghai/i.test(tz)) return "apac";
    if (/Sydney|Melbourne|Auckland/i.test(tz)) return "oc";
    if (/Sao_Paulo|Buenos_Aires|Bogota|Lima/i.test(tz)) return "sam";
  } catch {
    // Ignore Intl errors.
  }
  return "enam";
}

/** Calm Stripe / Linear Light authentication screen: Sign In, Create Account, or API Key. */
export function AuthScreen({ session }: { session: SessionState }) {
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [warehouseName, setWarehouseName] = useState("");
  const [region, setRegion] = useState<LocationHint>(guessRegion);
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (mode === "login") {
        await session.login(email, password);
      } else {
        await session.signup({
          email,
          password,
          name,
          warehouse_name: warehouseName.trim() || undefined,
          location_hint: region,
        });
      }
    } catch (err) {
      setError(explainError(err));
    } finally {
      setBusy(false);
    }
  };

  const submitApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await session.signInWithApiKey(apiKey);
    } catch (err) {
      setError(explainError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-full flex-col items-center justify-center bg-canvas px-4 py-12 text-ink">
      <div className="w-full max-w-[420px] space-y-6">
        <div className="flex flex-col items-center text-center">
          <Logo />
          <h1 className="mt-4 text-xl font-semibold tracking-[-0.01em] text-ink">
            {mode === "login" ? "Sign in to SpoolGrid" : "Create your workspace"}
          </h1>
          <p className="mt-1 text-sm text-muted">
            {mode === "login"
              ? "Manage your warehouse printers, benches, and live print jobs."
              : "Connect your first printer in under a minute."}
          </p>
        </div>

        <Card className="p-6">
          <div role="radiogroup" aria-label="Authentication mode" className="grid grid-cols-2 rounded-lg bg-tint p-0.5">
            {(
              [
                { value: "login", label: "Sign in" },
                { value: "signup", label: "Create account" },
              ] as const
            ).map((opt) => {
              const active = opt.value === mode;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => {
                    setMode(opt.value);
                    setError(null);
                  }}
                  className={cx(
                    "flex h-8 items-center justify-center rounded-md text-sm font-medium",
                    active ? "bg-surface text-ink shadow-[0_0_0_1px_var(--color-line),0_1px_2px_oklch(0.19_0.012_255/0.06)]" : "text-muted hover:text-ink",
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <form className="mt-5 space-y-4" onSubmit={(e) => void submit(e)}>
            {mode === "signup" && (
              <div>
                <Label htmlFor="auth-name">Your name</Label>
                <input
                  id="auth-name"
                  required
                  autoComplete="name"
                  placeholder="Alex Morgan"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className={cx(inputClass, "mt-1")}
                />
              </div>
            )}

            <div>
              <Label htmlFor="auth-email">Work email</Label>
              <input
                id="auth-email"
                type="email"
                required
                autoComplete="email"
                placeholder="you@company.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className={cx(inputClass, "mt-1")}
              />
            </div>

            <div>
              <Label htmlFor="auth-password">Password</Label>
              <input
                id="auth-password"
                type="password"
                required
                minLength={mode === "signup" ? 8 : 1}
                autoComplete={mode === "login" ? "current-password" : "new-password"}
                placeholder={mode === "signup" ? "At least 8 characters" : "••••••••"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className={cx(inputClass, "mt-1")}
              />
            </div>

            {mode === "signup" && (
              <div className="grid grid-cols-1 gap-3 border-t border-line pt-4 sm:grid-cols-2">
                <div>
                  <Label htmlFor="auth-warehouse">First location</Label>
                  <input
                    id="auth-warehouse"
                    placeholder="e.g. Home Office"
                    value={warehouseName}
                    onChange={(e) => setWarehouseName(e.target.value)}
                    className={cx(inputClass, "mt-1")}
                  />
                </div>
                <div>
                  <Label htmlFor="auth-region">Nearest region</Label>
                  <select
                    id="auth-region"
                    value={region}
                    onChange={(e) => setRegion(LocationHintSchema.catch("enam").parse(e.target.value))}
                    className={cx(inputClass, "mt-1")}
                  >
                    {REGIONS.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {error && (
              <div role="alert" className="rounded-md bg-bad-soft px-3 py-2 text-xs font-medium text-bad-ink">
                {error}
              </div>
            )}

            <Button type="submit" variant="primary" loading={busy} className="w-full">
              {mode === "login" ? "Sign in" : "Create workspace"}
            </Button>
          </form>

          <div className="mt-5 border-t border-line pt-4">
            <Disclosure
              summary={
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted">
                  <KeyRound className="size-3.5" aria-hidden />
                  Sign in with an API key instead
                </span>
              }
            >
              <form className="flex gap-2" onSubmit={(e) => void submitApiKey(e)}>
                <input
                  aria-label="SpoolGrid API key"
                  type="password"
                  placeholder="sg_live_…"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  className={cx(inputClass, "font-mono text-xs")}
                />
                <Button type="submit" size="md" loading={busy} disabled={!apiKey.trim()}>
                  Connect
                </Button>
              </form>
            </Disclosure>
          </div>
        </Card>
      </div>
    </div>
  );
}

/** Shown when a signed-in organization does not have any warehouse/location created yet. */
export function WarehouseOnboarding({ session }: { session: SessionState }) {
  const [name, setName] = useState("");
  const [region, setRegion] = useState<LocationHint>(guessRegion);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setError(null);
    setBusy(true);
    try {
      await session.createLocation({ name: name.trim(), location_hint: region });
    } catch (err) {
      setError(explainError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-full flex-col items-center justify-center bg-canvas px-4 py-12 text-ink">
      <div className="w-full max-w-[440px] space-y-6">
        <div className="flex flex-col items-center text-center">
          <div className="flex size-10 items-center justify-center rounded-xl border border-line bg-surface text-brand">
            <Building2 className="size-5" aria-hidden />
          </div>
          <h1 className="mt-4 text-xl font-semibold tracking-[-0.01em] text-ink">Name your first location</h1>
          <p className="mt-1 text-sm text-muted">
            Printers and benches belong to a physical location — like a warehouse, fulfillment center, or office.
          </p>
        </div>

        <Card className="p-6">
          <form className="space-y-4" onSubmit={(e) => void create(e)}>
            <div>
              <Label htmlFor="onboard-location">Location name</Label>
              <input
                id="onboard-location"
                required
                autoFocus
                placeholder="e.g. Home Office or Newark Warehouse"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className={cx(inputClass, "mt-1")}
              />
            </div>
            <div>
              <Label htmlFor="onboard-region">Nearest Cloudflare edge region</Label>
              <select
                id="onboard-region"
                value={region}
                onChange={(e) => setRegion(LocationHintSchema.catch("enam").parse(e.target.value))}
                className={cx(inputClass, "mt-1")}
              >
                {REGIONS.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-xs text-subtle">Pins your print relay Durable Object close to your printers for sub-100ms dispatch.</p>
            </div>

            {error && (
              <div role="alert" className="rounded-md bg-bad-soft px-3 py-2 text-xs font-medium text-bad-ink">
                {error}
              </div>
            )}

            <Button type="submit" variant="primary" loading={busy} disabled={!name.trim()} className="w-full">
              Continue to dashboard
            </Button>
          </form>
        </Card>

        <div className="text-center">
          <button type="button" onClick={() => void session.logout()} className="text-xs text-muted hover:text-ink">
            Sign out{session.user ? ` (${session.user.email})` : ""}
          </button>
        </div>
      </div>
    </div>
  );
}
