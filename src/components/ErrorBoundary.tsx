import { Component, type ReactNode } from "react";
import { Empty } from "../ui/Empty";
import { Icon } from "../ui/icons";

/** Aísla fallos de un panel: muestra el error en su lugar en vez de dejar la ventana en blanco. `sheet`: era la vista entera. */
export class ErrorBoundary extends Component<{ name: string; sheet?: boolean; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(`[${this.props.name}]`, error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    if (this.props.sheet)
      return (
        <div className="task lienzo">
          <Empty title="Esta pantalla se rompió" error={this.state.error.message} onRetry={() => this.setState({ error: null })} />
        </div>
      );
    return (
      <div className="panel-error">
        <Icon name="alert" /> Falló «{this.props.name}»: {this.state.error.message}{" "}
        <button type="button" className="linkbtn" onClick={() => this.setState({ error: null })}>
          reintentar
        </button>
      </div>
    );
  }
}
