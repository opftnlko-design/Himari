import { Component, ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Last-resort UI guard: a malformed OCR response or an unexpected browser
 * failure should show a recoverable message instead of a blank page.
 */
export default class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: unknown) {
    console.error("Himari UI error:", error, info);
  }

  render() {
    if (!this.state.error) return this.props.children;

    return (
      <div className="min-h-dvh flex items-center justify-center bg-[#fff3df] text-[#3a2430] px-4">
        <div className="w-full max-w-md rounded-[26px] border-[3px] border-[#3a2430] bg-[#fffaf1] p-6 shadow-[6px_6px_0_#3a2430]">
          <h1 className="font-display text-xl font-bold">Something went wrong</h1>
          <p className="mt-2 text-sm font-bold text-[#6b5560]">
            Himari hit an unexpected error. Reload the page to continue — your
            uploaded pages are kept in this tab until you reload.
          </p>
          <pre className="mt-3 max-h-32 overflow-auto rounded-xl bg-white p-2 text-[11px] font-mono text-[#6b5560]">
            {this.state.error.message}
          </pre>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-4 min-h-[44px] w-full rounded-2xl border-[2.5px] border-[#3a2430] bg-[#ffc93c] px-4 py-2 font-display text-sm font-bold shadow-[3px_3px_0_#3a2430]"
          >
            Reload Himari
          </button>
        </div>
      </div>
    );
  }
}
