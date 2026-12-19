import { Icon } from "../ui/icons";
import { Component, type ReactNode } from "react";

/** Aísla fallos de un panel: muestra el error en su lugar en vez de dejar la ventana en blanco. */
export class ErrorBoundary extends Component<{ name: string; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(`[${this.props.name}]`, error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="panel-error">
        <Icon name="alert" /> Falló «{this.props.name}»: {this.state.error.message}{" "}
        <button className="link" onClick={() => this.setState({ error: null })}>
          reintentar
        </button>
      </div>
    );
  }
}
