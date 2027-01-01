import { Component, type ReactNode } from "react";
import { Empty } from "../ui/Empty";
import { Icon } from "../ui/icons";
import { notify } from "../ui/toast";
import { reload } from "../work/rescue";

/** No llegó el archivo de una pantalla (views/lazy.tsx). WebKit ya no lo vuelve a pedir: solo sirve cargar la ventana otra vez. */
export class LostFile extends Error {
  message = "No llegó uno de los archivos de Pilas. «Reintentar» recarga la ventana: lo que escribiste se queda, lo que adjuntaste no.";
}

type Props = {
  name: string;
  /** Era la vista entera. */
  sheet?: boolean;
  /** Flota (⌘K, «En marcha»): no hay dónde poner el error. Se cierra y lo dice un aviso. */
  onGone?: () => void;
  children: ReactNode;
};

/** Aísla fallos de un panel: muestra el error en su lugar en vez de dejar la ventana en blanco. */
export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    const { name, onGone } = this.props;
    console.error(`[${name}]`, error);
    if (!onGone) return;
    onGone();
    const lost = error instanceof LostFile;
    notify(`${lost ? `«${name}» no abrió.` : `Falló «${name}»:`} ${error.message}`, { tone: "error", action: lost ? { label: "Reintentar", run: () => void reload() } : undefined, ms: 12_000 });
  }

  retry = () => void (this.state.error instanceof LostFile ? reload() : this.setState({ error: null }));

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.onGone) return null;
    if (this.props.sheet)
      return (
        <div className="task lienzo">
          <Empty title={error instanceof LostFile ? "Esta pantalla no abrió" : "Esta pantalla se rompió"} error={error.message} onRetry={this.retry} />
        </div>
      );
    return (
      <div className="panel-error">
        <Icon name="alert" /> Falló «{this.props.name}»: {error.message}{" "}
        <button type="button" className="linkbtn" onClick={this.retry}>
          reintentar
        </button>
      </div>
    );
  }
}
