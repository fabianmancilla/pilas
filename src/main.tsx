import React from "react";
import ReactDOM from "react-dom/client";
// El sistema de diseño va primero: las pantallas (y App.css, que se va adelgazando) se apoyan en él.
import "./ui/index.css";
import App from "./App";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
