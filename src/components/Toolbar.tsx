/**
 * Barra de títulos de la app (DS v1, docs/DESIGN.md › Ventana): la ventana se arrastra desde aquí. En macOS
 * no hay barra nativa (tauri.macos.conf.json › Overlay) y los semáforos viven al arranque (--lights-inset);
 * en Windows la barra nativa se queda y esta es la primera franja de la app.
 *
 * Izquierda: la marca y el asa del menú. Derecha: «Buscar o empezar algo» (la paleta, ⌘K) y el asa de la
 * orilla («Ahora» en Inicio, «Contexto» en una tarea). Al centro, lo que la vista quiera poner (tb-grow).
 */
import { BrandMark, BrandWord } from "../ui/Brand";
import { EdgeHandle, Icon } from "../ui";
import { kbd } from "../ui/keys";

export function Toolbar({
  testInstance,
  sideOpen,
  now,
  onSearch,
  children,
}: {
  testInstance: boolean;
  sideOpen: boolean;
  now: { tip: string; label: string; count?: number; waiting?: number } | null;
  onSearch: () => void;
  children?: React.ReactNode;
}) {
  return (
    <header className="toolbar" id="toolbar" aria-label="Barra de títulos">
      <div className="nav-brand">
        <BrandMark />
        <BrandWord />
        {testInstance && (
          <em className="test-tag" title="Instancia de prueba: base, memoria y skills aparte. Nada de lo que hagas aquí cambia tu Pilas.">
            PRUEBA
          </em>
        )}
      </div>
      <EdgeHandle panel="side" controls="nav-panel" label="Menú" tip={sideOpen ? "Dejar solo los íconos" : "Mostrar el menú completo"} kbd="Ctrl B" />
      <div className="tb-grow">{children}</div>
      <button type="button" className="tb-search" onClick={onSearch} title="Buscar o empezar algo">
        <Icon name="search" small />
        <span>Buscar o empezar algo…</span>
        <kbd>{kbd("Ctrl K")}</kbd>
      </button>
      {now && <EdgeHandle panel="now" controls="now-panel" label={now.label} tip={now.tip} kbd="Ctrl Alt B" count={now.count} waiting={now.waiting} />}
    </header>
  );
}
