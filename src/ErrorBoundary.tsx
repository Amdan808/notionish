import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
  info: ErrorInfo | null;
}

/** A blank window tells you nothing. This puts the failure on screen and in the console,
 *  which matters most in the Tauri webview where there is no devtools open by default. */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, info: null };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("notionish crashed:", error, info.componentStack);
    this.setState({ info });
  }

  render() {
    const { error, info } = this.state;
    if (!error) return this.props.children;

    return (
      <div
        style={{
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
          fontSize: 13,
          lineHeight: 1.5,
          padding: "28px 32px",
          color: "#1f2023",
          background: "#fffdf7",
          height: "100%",
          overflow: "auto",
          whiteSpace: "pre-wrap",
        }}
      >
        <div style={{ fontWeight: 700, marginBottom: 10, fontSize: 15 }}>
          notionish hit an error
        </div>
        <div style={{ color: "#c0392b", marginBottom: 14 }}>{String(error.message)}</div>
        <details>
          <summary style={{ cursor: "pointer", marginBottom: 8 }}>stack</summary>
          {error.stack}
          {info?.componentStack ? `\ncomponent stack:${info.componentStack}` : ""}
        </details>
      </div>
    );
  }
}
