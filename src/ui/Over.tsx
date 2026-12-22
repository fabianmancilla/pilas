/**
 * Lo que va encima de toda la ventana (visor, diálogos): fuera de la hoja de la conversación, que recorta y
 * apila lo suyo; si no, el encabezado de vidrio quedaría por delante.
 */
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

export const Over = ({ children }: { children: ReactNode }) => createPortal(children, document.body);
