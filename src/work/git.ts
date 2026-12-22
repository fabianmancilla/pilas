/**
 * Git desde Cambios (views/GitSection.tsx; src-tauri/src/git.rs): qué se dice y qué sigue. Puro: se prueba con
 * `node scripts/ui/git-test.ts`.
 */
import { fold } from "../ui/work/find";

export type Dirty = { path: string; kind: "new" | "changed" | "deleted" | "renamed" | "conflict"; mine: boolean };
export type Repo = {
  root: string;
  name: string;
  branch: string | null;
  head: string | null;
  main: string | null;
  bases: string[];
  upstream: string | null;
  ahead: number;
  behind: number;
  remote: string | null;
  github: boolean;
  dirty: Dirty[];
  dirtyTotal: number;
  mine: number;
  commits: string[];
};
export type Check = { name: string; state: "ok" | "fail" | "run" | "skip"; url: string };
export type Pr = { number: number; title: string; url: string; state: "OPEN" | "MERGED" | "CLOSED"; draft: boolean; base: string };
export type Github = { pr: Pr | null; checks: Check[] };

const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;

/** Una rama de todos (la principal, develop…): subir ahí se confirma. */
export const shared = (r: Repo) => !!r.branch && (r.branch === r.main || ["main", "master", "develop"].includes(r.branch));

/** Cómo está el repo, en una línea. */
export function repoLine(r: Repo): string {
  const xs = [
    r.dirtyTotal > 0 && (r.mine === r.dirtyTotal ? n(r.dirtyTotal, "archivo sin commit", "archivos sin commit") : r.mine ? `${r.mine} de ${n(r.dirtyTotal, "archivo", "archivos")} sin commit son de esta tarea` : `${n(r.dirtyTotal, "archivo", "archivos")} sin commit, ninguno de esta tarea`),
    r.ahead > 0 && r.remote && n(r.ahead, "commit por subir", "commits por subir"),
    r.behind > 0 && n(r.behind, "commit por traer", "commits por traer"),
  ].filter(Boolean);
  return xs.length ? xs.join(" · ") : r.remote ? "todo arriba" : "todo con commit";
}

export type Step = "commit" | "push" | "pr";
/** Lo que se puede hacer ahora, en el orden en que se hace: el primero es el que sigue. */
export function steps(r: Repo, gh: Github | null): Step[] {
  const out: Step[] = [];
  if (r.dirtyTotal > 0) out.push("commit");
  if (r.branch && r.remote && r.ahead > 0) out.push("push");
  if (r.github && r.branch && !shared(r) && r.upstream && r.ahead === 0 && r.commits.length > 0 && gh?.pr?.state !== "OPEN" && r.bases.length > 0) out.push("pr");
  // Lo pendiente que no es de esta tarea no es lo que sigue.
  return r.mine === 0 && out.length > 1 && out[0] === "commit" ? [...out.slice(1), "commit"] : out;
}

/** El CI en una línea; `null` si no hay. */
export function ciLine(checks: Check[]): { tone: "ok" | "fail" | "run"; text: string } | null {
  const real = checks.filter((c) => c.state !== "skip");
  if (!real.length) return null;
  const bad = real.filter((c) => c.state === "fail");
  const left = real.filter((c) => c.state === "run").length;
  if (bad.length) return { tone: "fail", text: `Falló ${bad.slice(0, 3).map((c) => `«${c.name}»`).join(", ")}${bad.length > 3 ? ` y ${bad.length - 3} más` : ""}${left ? ` · faltan ${left}` : ""}` };
  if (left) return { tone: "run", text: real.length === 1 ? "corriendo" : `${real.length - left} de ${real.length} listas` };
  return { tone: "ok", text: real.length === 1 ? "pasó" : `pasaron las ${real.length}` };
}

const LOOSE = new Set("a al con contra de del el en la las los o para por que se sin sobre su un una y".split(" "));
/** «Conciliar los pagos de pólizas (Q4)» → `conciliar-los-pagos-de-polizas`. */
export function slugBranch(title: string): string {
  const words = fold(title).replace(/https?:\/\/\S+/g, " ").split(/[^a-z0-9]+/).filter(Boolean);
  const out: string[] = [];
  for (const w of words) {
    if (out.length && out.join("-").length + w.length + 1 > 40) break;
    out.push(w.slice(0, 40));
  }
  // Que no quede a media frase: «reporte-mensual-de-cobranza-por».
  while (out.length > 1 && LOOSE.has(out[out.length - 1])) out.pop();
  return out.join("-") || "cambios";
}

/** El pedido de arreglar el CI, para tu mensaje. */
export function fixCi(checks: Check[], pr: Pr | null, branch: string | null): string {
  const bad = checks.filter((c) => c.state === "fail");
  return `Falló el CI ${pr ? `del PR #${pr.number}` : `de la rama ${branch ?? ""}`.trim()}:\n${bad.map((c) => `- ${c.name}${c.url ? `: ${c.url}` : ""}`).join("\n")}\nRevisa por qué y arréglalo.`;
}
