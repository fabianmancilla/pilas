import React from "react";
import ReactDOM from "react-dom/client";
// El sistema de diseño va primero: las pantallas (y App.css, que se va adelgazando) se apoyan en él.
import "./ui/index.css";
import { startLook } from "./ui/look";

// El tema, antes de pintar: sin destello blanco al abrir de noche.
startLook();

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
