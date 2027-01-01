import { GENERAL, type Project } from "./api";

/** Sin acentos ni mayúsculas, para comparar. */
export const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Proyecto que el texto menciona (nombre completo o una palabra de 5+ letras del nombre). */
export function suggestProject(text: string, projects: Project[]): Project | null {
  const t = norm(text);
  let best: { p: Project; score: number } | null = null;
  for (const p of projects) {
    if (p.id === GENERAL) continue;
    const name = norm(p.name).trim();
    const words = [name, ...name.split(/\s+/).filter((w) => w.length >= 5)];
    for (const w of words) {
      if (w.length >= 3 && new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(w)}($|[^\\p{L}\\p{N}])`, "u").test(t)) {
        const score = w === name ? 100 + w.length : w.length;
        if (!best || score > best.score) best = { p, score };
      }
    }
  }
  return best?.p ?? null;
}
