/**
 * Barra de títulos de la app (DS v1, docs/DESIGN.md › Ventana): la ventana se arrastra desde aquí. En macOS
 * no hay barra nativa (tauri.macos.conf.json › Overlay) y los semáforos viven al arranque (--lights-inset);
 * en Windows la barra nativa se queda y esta es la primera franja de la app.
 *
 * Izquierda: la marca y el asa del menú. Derecha: «Buscar o empezar algo» (la paleta, ⌘K) y el asa de la
 * orilla («Ahora» en Inicio, «Contexto» en una tarea). Al centro, lo que la vista quiera poner (tb-grow).
 *
 * Arrastrar la ventana: `data-tauri-drag-region="deep"` en la barra entera (Tauri 2.13: cualquier punto
 * de su subárbol arrastra, salvo lo clicable: botones, entradas, roles interactivos; el desplegable del
 * conmutador se desactiva con "false"). Antes solo el elemento exacto arrastraba, y con el conmutador
 * en medio quedó casi sin sitio donde agarrar. (WKWebView ignora
 * `-webkit-app-region`, que es de Electron/WebView2). Los hijos de la marca dejan pasar el mousedown.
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
    <header className="toolbar" id="toolbar" aria-label="Barra de títulos" data-tauri-drag-region="deep">
      <div className="nav-brand" data-tauri-drag-region="deep">
        <BrandMark />
        <BrandWord />
        {testInstance && (
          <em className="test-tag" title="Instancia de prueba: base, memoria y skills aparte. Nada de lo que hagas aquí cambia tu Pilas.">
            PRUEBA
          </em>
        )}
      </div>
      <EdgeHandle panel="side" controls="nav-panel" label="Menú" tip={sideOpen ? "Dejar solo los íconos" : "Mostrar el menú completo"} kbd="Ctrl B" />
      <div className="tb-grow" data-tauri-drag-region="deep">
        {children}
      </div>
      <button type="button" className="tb-search" onClick={onSearch} title="Buscar o empezar algo">
        <Icon name="search" small />
        <span>Buscar o empezar algo…</span>
        <kbd>{kbd("Ctrl K")}</kbd>
      </button>
      {now && <EdgeHandle panel="now" controls="now-panel" label={now.label} tip={now.tip} kbd="Ctrl Alt B" count={now.count} waiting={now.waiting} />}
    </header>
  );
}
