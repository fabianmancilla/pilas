/**
 * Soltar carpetas del Explorador sobre la ventana (F5, «Nuevo proyecto»). La página solo ve nombres:
 * manda lo que soltaste a Rust con `chrome.webview.postMessageWithAdditionalObjects` y Rust
 * (folders.rs) contesta con las rutas en el evento `folderDropped`. Lo toma quien esté esperando una
 * carpeta (el proyecto al que le cambias la suya); si nadie, la ventana abre «Nuevo proyecto» con ella.
 *
 * En macOS (Finder) la página no manda nada: Rust lee las rutas del arrastre mismo (platform/macos.rs) y
 * contesta con el mismo `folderDropped`.
 *
 * Sin dependencias de la interfaz: la tienda (`work/store.ts`) lo importa.
 */
import { useSyncExternalStore } from "react";

/** Lo que Rust reconoce (folders.rs › DROP_MESSAGE): una cadena JSON. */
const MESSAGE = JSON.stringify("pilas:soltar");

/** Las carpetas soltadas (rutas completas) y cuántos archivos venían con ellas. */
export type Dropped = { folders: string[]; files: number };
/** Devuelve `false` si no lo tomó: pasa al anterior. */
type Handler = (d: Dropped) => boolean | void;

const handlers: Handler[] = [];
const listeners = new Set<() => void>();
let dragging = false;

function setDragging(v: boolean) {
  if (dragging === v) return;
  dragging = v;
  listeners.forEach((l) => l());
}

/** Mientras esté registrado, `h` recibe lo que se suelte; el último que se registró va primero. */
export function onFolderDrop(h: Handler): () => void {
  handlers.push(h);
  return () => {
    const i = handlers.lastIndexOf(h);
    if (i >= 0) handlers.splice(i, 1);
  };
}

/** Rust contestó con las rutas (store.ts › `folderDropped`). */
export function folderDropped(d: Dropped) {
  for (let i = handlers.length - 1; i >= 0; i--) if (handlers[i](d) !== false) return;
}

/** Se arrastra algo del Explorador sobre la ventana: para mostrar dónde soltarlo. */
export function useDropping(): boolean {
  return useSyncExternalStore(subscribe, () => dragging);
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

type WebView2 = { postMessageWithAdditionalObjects?: (message: string, objects: ArrayLike<unknown>) => void };
/** WKWebView de macOS: las rutas las pone Rust. */
const MAC = /Macintosh|Mac OS X/.test(navigator.userAgent);
const webview2 = () => (window as unknown as { chrome?: { webview?: WebView2 } }).chrome?.webview;

/**
 * Una vez, al abrir la ventana (App). Solo cuenta lo que viene de fuera (`Files`): arrastrar tareas
 * dentro de la página no pasa por aquí.
 */
export function installFolderDrop(): () => void {
  let depth = 0;
  let idle = 0;
  const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
  const reset = () => {
    depth = 0;
    window.clearTimeout(idle);
    setDragging(false);
  };
  const enter = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    depth++;
    setDragging(true);
  };
  const leave = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (!depth) reset();
  };
  const over = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    // Llega seguido mientras el ratón está encima: si deja de llegar (soltaste fuera, Esc), se apaga.
    window.clearTimeout(idle);
    idle = window.setTimeout(reset, 1000);
  };
  const drop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    reset();
    const files = e.dataTransfer?.files;
    if (!files?.length) return;
    const wv = webview2();
    if (wv?.postMessageWithAdditionalObjects) wv.postMessageWithAdditionalObjects(MESSAGE, files);
    else if (!MAC) folderDropped({ folders: [], files: files.length });
  };
  const unmute = muteTauriComplaint();
  window.addEventListener("dragenter", enter);
  window.addEventListener("dragleave", leave);
  window.addEventListener("dragover", over);
  window.addEventListener("drop", drop);
  return () => {
    unmute();
    reset();
    window.removeEventListener("dragenter", enter);
    window.removeEventListener("dragleave", leave);
    window.removeEventListener("dragover", over);
    window.removeEventListener("drop", drop);
  };
}

/**
 * Tauri también recibe el mensaje de WebView2 y, como no es una llamada suya, lo reporta con
 * `console.error` («invalid type: string "pilas:soltar"…»). Se calla solo ese.
 */
function muteTauriComplaint(): () => void {
  const original = console.error;
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("pilas:soltar")) return;
    original.apply(console, args);
  };
  return () => {
    console.error = original;
  };
}
