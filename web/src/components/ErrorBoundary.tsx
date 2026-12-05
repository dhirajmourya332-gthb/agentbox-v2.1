import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * Catches a render error in the main view so it shows a readable card with Reload instead of
 * unmounting the whole app (a blank page). `resetKey` (the route) clears it when you navigate away.
 */
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error("View crashed:", error, info.componentStack); }
  componentDidUpdate(prev: { resetKey?: string }) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="page"><div className="page-inner">
        <div className="error-box" role="alert">
          <strong>This view hit an error and couldn't be shown.</strong>
          <p style={{ margin: "6px 0" }}>{error.message}</p>
          <button className="btn sm" onClick={() => location.reload()}>Reload</button>
        </div>
      </div></div>
    );
  }
}
