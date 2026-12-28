import React from "react";
import ReactDOM from "react-dom/client";
// El sistema de diseño va primero: las pantallas (y App.css, que se va adelgazando) se apoyan en él.
import "./ui/index.css";
import { startLook } from "./ui/look";
import { notify } from "./ui/toast";
import { comeBack } from "./work/rescue";

// El tema, antes de pintar: sin destello blanco al abrir de noche.
startLook();

// Un prototipo dejó la ventana sin ratón y se volvió a cargar: donde estabas, con lo que escribías.
if (comeBack()) notify("Un prototipo dejó de soltar el ratón y la ventana se recargó. Tus tareas siguieron; si habías adjuntado algo sin mandarlo, vuelve a ponerlo.", { ms: 12_000 });

const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);

// Una «ventana aparte» de la vista previa (preview.rs › preview_window) monta solo eso: nada de la app
// (ni su arranque ni sus avisos) corre ahí.
if (window.location.hash.startsWith("#vista?")) {
  void import("./views/PreviewWindow").then(({ PreviewWindow }) =>
    root.render(
      <React.StrictMode>
        <PreviewWindow />
      </React.StrictMode>,
    ),
  );
} else {
  void import("./App").then(({ default: App }) =>
    root.render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    ),
  );
}
