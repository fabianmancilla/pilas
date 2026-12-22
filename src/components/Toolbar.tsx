/**
 * Barra de títulos de la app (DS v1, docs/DESIGN.md › Ventana): la ventana se arrastra desde aquí. En macOS
 * no hay barra nativa (tauri.macos.conf.json › Overlay) y los semáforos viven al arranque (--lights-inset);
 * en Windows la barra nativa se queda y esta es la primera franja de la app.
 *
 * Izquierda: la marca y el asa del menú. Lo demás (`#tb-slot`) es de la vista: una conversación pone ahí su
 * proyecto, su título y sus botones (Task.tsx, con un portal), así no gasta un renglón propio.
 *
 * Arrastrar la ventana: `data-tauri-drag-region="deep"` en la barra entera (Tauri 2.13: cualquier punto
 * de su subárbol arrastra, salvo lo clicable: botones, entradas, roles interactivos; un desplegable se
 * desactiva con "false"). (WKWebView ignora `-webkit-app-region`, que es de Electron/WebView2). Los hijos
 * de la marca dejan pasar el mousedown.
 */
import { BrandMark, BrandWord } from "../ui/Brand";
import { EdgeHandle } from "../ui";

export function Toolbar({ testInstance, sideOpen }: { testInstance: boolean; sideOpen: boolean }) {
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
      <div className="tb-grow" id="tb-slot" data-tauri-drag-region="deep" />
    </header>
  );
}
