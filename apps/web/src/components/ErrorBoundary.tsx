import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button, Card } from "./ui";

interface State {
  error: Error | null;
}

/** Prevents an unexpected runtime error from ever turning the console into a blank white screen. */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[SpoolGrid UI error]", error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex min-h-full items-center justify-center bg-canvas p-6 text-ink">
        <Card className="w-full max-w-md p-6 text-center">
          <h1 className="text-lg font-semibold text-ink">Something went wrong</h1>
          <p className="mt-1.5 text-sm text-muted">
            Your printers and queued jobs are unaffected on the relay. Reload to recover the console.
          </p>
          <p className="mt-3 rounded-md bg-tint px-3 py-2 font-mono text-xs text-muted">{this.state.error.message}</p>
          <div className="mt-4 flex justify-center gap-2">
            <Button variant="secondary" onClick={() => this.setState({ error: null })}>
              Try again
            </Button>
            <Button variant="primary" onClick={() => window.location.reload()}>
              Reload page
            </Button>
          </div>
        </Card>
      </div>
    );
  }
}
