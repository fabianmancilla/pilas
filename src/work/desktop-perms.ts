/**
 * Ajustes › Control del escritorio en macOS: qué dice la guía de permisos (Accesibilidad y Grabación de
 * pantalla) según lo que lee Rust (`desktop_permissions`, platform/mod.rs) sin mostrar diálogos. Sin
 * imports de Tauri para probarlo con node (scripts/ui/escritorio-mac-test.ts). En Windows no se muestra.
 */

export type DesktopPermissions = {
  /** solo macOS */
  applies: boolean;
  accessibility: boolean;
  screenRecording: boolean;
  /** la app a la que macOS le da los permisos (Pilas, o la terminal en desarrollo), si se sabe */
  grantee: string | null;
  devBuild: boolean;
};

export type PermKey = "accessibility" | "screenRecording";

export type GuideRow = { key: PermKey; label: string; ok: boolean; what: string };

export type DesktopGuide = {
  show: boolean;
  ready: boolean;
  rows: GuideRow[];
  /** a quién activar en la lista de Ajustes del Sistema */
  grantee: string;
  /** «Pilas» o una terminal (en desarrollo, el permiso es de la app desde la que se abrió) */
  isPilas: boolean;
  lines: string[];
};

const PILAS = /^pilas$/i;

export function desktopGuide(p: DesktopPermissions | null | undefined): DesktopGuide {
  if (!p?.applies) return { show: false, ready: true, rows: [], grantee: "Pilas", isPilas: true, lines: [] };
  const grantee = p.grantee?.trim() || (p.devBuild ? "la terminal desde la que abriste Pilas" : "Pilas");
  const isPilas = PILAS.test(grantee);
  const rows: GuideRow[] = [
    { key: "accessibility", label: "Accesibilidad", ok: p.accessibility, what: "Para hacer clic, teclear y abrir apps." },
    { key: "screenRecording", label: "Grabación de pantalla", ok: p.screenRecording, what: "Para ver las ventanas y tomar capturas." },
  ];
  const ready = p.accessibility && p.screenRecording;
  const g = p.grantee?.trim() ? `«${grantee}»` : grantee;
  const lines: string[] = [];
  lines.push(
    ready
      ? "Listo: las tareas pueden ver y controlar el escritorio (cada acción te pide permiso, según el modo de permisos)."
      : "Para que las tareas usen el escritorio, macOS pide dos permisos. Pilas nunca abre el diálogo de macOS: tú los das en Ajustes del Sistema.",
  );
  if (!ready) lines.push(`En la lista del panel, activa ${g}; si no aparece, agrégala con «+».`);
  if (isPilas)
    lines.push(
      "Mientras Pilas no esté firmada, macOS pierde estos permisos cada vez que se vuelve a compilar y hay que darlos otra vez. Si Pilas aparece activada pero sigue en rojo, quítala con «−» y agrégala de nuevo.",
    );
  else
    lines.push(
      `Abriste Pilas desde ${g} (desarrollo), así que macOS le da los permisos a esa app y no a Pilas. No se pierden al recompilar, pero cualquier programa que abras desde ahí también los tendrá.`,
    );
  if (!p.screenRecording) lines.push(`Después de activar Grabación de pantalla, sal de ${isPilas ? "Pilas" : g} y vuelve a abrirla: macOS no se lo aplica a una app abierta.`);
  return { show: true, ready, rows, grantee, isPilas, lines };
}
