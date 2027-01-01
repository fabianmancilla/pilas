/**
 * Lo que se puede hacer con lo que tienes abierto, para «Hacer» en ⌘K (components/CommandPalette.tsx). La vista pone lo suyo
 * mientras está a la vista (`useActions`), con las mismas opciones de sus menús: aquí no se repite ninguna. Lo de toda la app
 * (tema, menú, vistas, ajustes) está en `everywhere`.
 */
import { useEffect, useRef } from "react";
import { navigate, SETTINGS_SECTIONS, type Route } from "../nav";
import type { MenuOption } from "../ui/Button";
import type { IconName } from "../ui/icons";
import { isNight, setLook } from "../ui/look";
import { togglePanel } from "../ui/panels";
import { showShortcuts } from "../ui/ShortcutSheet";

export type Action = {
  key: string;
  label: string;
  hint?: string;
  icon: IconName;
  /** Escrita como en Windows (keys.ts la traduce). */
  keys?: string;
  /** Otras palabras con las que se busca. */
  also?: string;
  /** Solo sale si la buscas. */
  deep?: boolean;
  run: () => void;
};

const sources = new Set<() => Action[]>();
/** Las acciones de esta vista, mientras `on`: devuelve dónde ponerlas en cada pintada. */
export function useActions(on = true) {
  const now = useRef<Action[]>([]);
  useEffect(() => {
    if (!on) return;
    const f = () => now.current;
    sources.add(f);
    return () => void sources.delete(f);
  }, [on]);
  return now;
}
export const actionsHere = () => [...sources].flatMap((f) => f());

/** Las opciones de un menú como acciones; las que abren otra lista salen una por una, solo si las buscas. */
export const fromMenu = (options: MenuOption[], icons: Record<string, IconName> = {}): Action[] =>
  options.flatMap((o) =>
    o.sub
      ? o.sub.map((s) => ({ key: `${o.key}-${s.key}`, label: `${o.label}: ${s.label}`, icon: icons[o.key] ?? ("chevr" as IconName), deep: true, run: s.onSelect }))
      : [{ key: o.key, label: String(o.label), hint: typeof o.hint === "string" ? o.hint : undefined, icon: icons[o.key] ?? "chevr", deep: true, run: o.onSelect }],
  );

const go = (label: string, icon: IconName, to: Route, also?: string): Action => ({ key: `ir-${label}`, label, hint: "ir", icon, also, deep: true, run: () => navigate(to) });
export const everywhere = (): Action[] => [
  { key: "tema", label: isNight() ? "Cambiar a día" : "Cambiar a noche", icon: isNight() ? "sun" : "moon", also: "tema claro oscuro apariencia modo", deep: true, run: () => setLook({ theme: isNight() ? "day" : "night" }) },
  { key: "menu", label: "Menú completo o solo íconos", icon: "columns", keys: "Ctrl B", also: "barra lateral esconder", deep: true, run: () => togglePanel("side") },
  { key: "atajos", label: "Ver los atajos", icon: "ask", keys: "Ctrl /", also: "teclas teclado ayuda", deep: true, run: showShortcuts },
  { key: "proyecto", label: "Proyecto nuevo", icon: "folderPlus", also: "agregar crear carpeta", deep: true, run: () => navigate({ kind: "new-project" }) },
  go("Inicio", "home", { kind: "home" }),
  go("Equipo", "agent", { kind: "team" }, "agentes modelos"),
  go("Memoria", "mem", { kind: "memory" }, "notas lecciones"),
  go("Skills", "steps", { kind: "skills" }),
  go("Rutinas", "loop", { kind: "routines" }, "programar horario"),
  ...SETTINGS_SECTIONS.map(([section, label]) => go(`Ajustes › ${label}`, "gear", { kind: "settings", section }, "configuración preferencias")),
];

const norm = (s: string) => s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
/** Las que tienen todas las palabras de `q`, primero las que empiezan así. Sin texto, las de lo que tienes abierto. */
export function findActions(all: Action[], q: string, only: boolean): Action[] {
  const words = norm(q).split(/\s+/).filter(Boolean);
  if (!words.length) return only ? all : all.filter((a) => !a.deep);
  const hit = all.filter((a) => {
    const t = norm(`${a.label} ${a.also ?? ""}`);
    return words.every((w) => t.split(/[^\p{L}\p{N}]+/u).some((x) => x.startsWith(w)));
  });
  return hit.sort((a, b) => Number(norm(b.label).startsWith(words[0])) - Number(norm(a.label).startsWith(words[0]))).slice(0, only ? 40 : 5);
}
/** Lo que escribiste es el principio de una acción («archi…»): es lo que buscas, y va primero. */
export const isAsking = (a: Action | undefined, q: string) => !!a && q.length >= 3 && norm(a.label).startsWith(norm(q));
