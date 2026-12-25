/**
 * Skills desde la ventana (docs/UX-SKILLS.md): una operación por llamada a `engine/helpers/skills.ts`, por
 * `src-tauri/src/skills.rs`. Lo que se propone espera aquí tu decisión; nada cambia un skill sin ti.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";

export type SkillPlace = { id?: string; name: string };
export type Skill = {
  name: string;
  description: string;
  scope: "global" | "project";
  /** `repo`: viene en la carpeta del proyecto. */
  place: "pilas" | "repo";
  /** Con `place: "repo"`: está en su git (es de todos los que trabajan ahí). */
  shared?: boolean;
  project?: SkillPlace;
  file: string;
  author: string;
  created?: string;
  updated: number;
  uses: number;
  lastUsed?: number;
  /** De las conversaciones ya repasadas: en cuántas se abrió y en cuántas ayudó. */
  judged?: number;
  helped?: number;
};
export type SkillEdit = { old: string; new: string };
export type SkillDraft = {
  id: string;
  at: number;
  state: "open" | "applied" | "discarded" | "dropped";
  action: "create" | "improve" | "retire";
  name: string;
  scope: "global" | "project";
  place?: SkillPlace;
  why: string;
  from: { kind: "chat" | "care" | "package"; session?: string; title?: string };
  description?: string;
  body?: string;
  edits?: SkillEdit[];
  before?: string;
  after?: string;
  beforeDescription?: string;
  /** Comandos o nombres que el skill ya no diría. */
  lost?: string[];
  files?: Array<{ path: string; bytes: number; script: boolean }>;
  /** Lo sospechoso de uno que trajiste de fuera. */
  flags?: string[];
  /** Ya no se puede aplicar, y por qué. */
  stale?: string;
  /** Por qué no se propuso. */
  problem?: string;
  /** Veces que el modelo no logró escribirlo. */
  tries?: number;
  decidedAt?: number;
};
export type GoneSkill = { name: string; at: number; why: string; dir: string; scope: "global" | "project"; project?: SkillPlace };
export type CareReport = { at: number; ideas: number; proposed: number; dropped: number; failed: number; left: number; calls: number; model?: string };
export type SkillsOverview = {
  skills: Skill[];
  shipped: Array<{ name: string; description: string; file: string }>;
  drafts: SkillDraft[];
  decided: SkillDraft[];
  /** Ideas de los repasos que aún no se escriben. */
  waiting: number;
  gone: GoneSkill[];
  /** Lo que cuesta tenerlos a la vista en cada mensaje (estimado). */
  tokens: { general: number; projects: Record<string, number> };
  care: CareReport | null;
};

const call = <T>(op: string, args: object = {}) => invoke<T>("skills", { op, args });
export const skillsOverview = () => call<SkillsOverview>("overview");
export const draftApply = (id: string) => call<SkillDraft>("apply", { id });
export const draftDiscard = (id: string) => call<SkillDraft>("discard", { id });
export const draftUndo = (id: string) => call<SkillDraft>("undo", { id });
export const skillDelete = (name: string, project?: string) => call<{ backup: string }>("delete", { name, project: project ?? null });
export const skillRestore = (backup: string, project?: string) => call<Skill>("restore", { backup, project: project ?? null });
export const skillAdopt = (name: string, project: string) => call<Skill>("adopt", { name, project });
/** Para qué vale: un proyecto (su id) o todos (`undefined`). */
export const skillPlace = (name: string, from?: string, to?: string) => call<Skill>("place", { name, project: from ?? null, to: to ?? null });
export type PackResult = { path: string; filename: string; names: string[]; skipped: Array<{ name: string; why: string }>; review: Array<{ name: string; has: string[] }> };
/** Llevar los de un proyecto (o los generales) en un archivo; `dry`: solo ver qué iría. */
export const skillsExport = (title: string, project?: string, dry = false) => call<PackResult>("export", { title, project: project ?? null, dry });
export type UnpackResult = { title: string; added: string[]; same: string[]; left: Array<{ name: string; why: string }> };
/** Traer un paquete: cada skill entra como borrador, donde lo traigas. */
export const skillsImport = (content: string, project?: string) => call<UnpackResult>("import", { content, project: project ?? null });
export const draftFile = (id: string, path: string) => call<{ text: string | null }>("file", { id, path });
export const skillsCareNow = () => invoke<CareReport>("skills_care_now");

// ─── Cuántos te esperan (el número del menú) ───
let count = 0;
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();
async function poll() {
  try {
    const n = await invoke<number>("skills_review_count");
    if (n !== count) {
      count = n;
      listeners.forEach((l) => l());
    }
  } catch {
    // Pilas de antes (sin el comando): sin número.
  }
}
function subscribe(l: () => void) {
  listeners.add(l);
  if (!timer) {
    void poll();
    timer = setInterval(() => void poll(), 15_000);
  }
  return () => {
    listeners.delete(l);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}
export const useSkillsReview = () => useSyncExternalStore(subscribe, () => count);

/** Lo que hay y lo que espera; se vuelve a leer tras cada cambio y cuando llega un borrador nuevo. */
export function useSkills() {
  const waiting = useSkillsReview();
  const [data, setData] = useState<SkillsOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(
    () =>
      skillsOverview().then(
        (v) => {
          setData(v);
          setError(null);
          void poll();
        },
        (e) => setError(String(e)),
      ),
    [],
  );
  useEffect(() => void reload(), [reload, waiting]);
  return { data, error, reload };
}

// ─── Qué cambia, renglón por renglón ───
export type DiffLine = { kind: "same" | "del" | "add"; text: string };
/** Los renglones que cambia una mejora, con uno de contexto a cada lado. */
export function editLines(e: SkillEdit): DiffLine[] {
  const a = e.old.split("\n");
  const b = e.new.split("\n");
  // Lo común más largo (los textos son cortos: un trozo de un skill).
  const n = a.length;
  const m = b.length;
  const len = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) len[i][j] = a[i] === b[j] ? len[i + 1][j + 1] + 1 : Math.max(len[i + 1][j], len[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      out.push({ kind: "same", text: a[i] });
      i++;
      j++;
    } else if (i < n && (j >= m || len[i + 1][j] >= len[i][j + 1])) out.push({ kind: "del", text: a[i++] });
    else out.push({ kind: "add", text: b[j++] });
  }
  const near = (k: number) => out.slice(Math.max(0, k - 1), k + 2).some((l) => l.kind !== "same");
  return out.filter((l, k) => (l.kind !== "same" || near(k)) && (l.kind !== "same" || l.text.trim()));
}
