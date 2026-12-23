/**
 * Borradores de skills: todo lo que Pilas propone crear, mejorar o retirar espera aquí tu decisión, en un solo
 * lugar (Skills › Por revisar). Nada cambia un skill hasta que lo aceptas, y lo aceptado se puede deshacer.
 *
 * Un borrador es una carpeta: `<agente>/skill-drafts/<id>/draft.json` y, si trae archivos, `files/`. Aparte de la
 * memoria a propósito: son archivos que se pueden leer, copiar y borrar a mano.
 *
 * - `raw`: la idea de un repaso, sin revisar. No se enseña: la escribe bien `skill-care.ts` o la deja fuera.
 * - `open`: espera tu decisión. `applied` · `discarded`: decidiste. `dropped`: Pilas no la propuso, y por qué.
 * - Lo decidido se recuerda: la misma idea de la misma conversación no se vuelve a proponer.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { writeFileAtomic } from "./json-file.ts";
import { type Edit, type Scope, SkillStore, validate } from "./skills-store.ts";

export type DraftState = "raw" | "open" | "applied" | "discarded" | "dropped";
export type DraftFile = { path: string; bytes: number; script: boolean };
export type Draft = {
  v: 1;
  id: string;
  at: number;
  state: DraftState;
  action: "create" | "improve" | "retire";
  name: string;
  scope: Scope;
  /** La carpeta del proyecto, o `null` si vale para todo. */
  project: string | null;
  /** Por qué, en una frase para ti. */
  why: string;
  from: { kind: "chat" | "care" | "package"; session?: string; title?: string };
  description?: string;
  /** El texto completo, solo para uno nuevo. */
  body?: string;
  /** Para mejorar: qué cambia. Nunca el skill entero. */
  edits?: Edit[];
  /** Comandos o nombres que el skill ya no diría: se enseñan, por si uno hacía falta. */
  lost?: string[];
  files?: DraftFile[];
  /** Lo sospechoso de uno que trajiste de fuera. */
  flags?: string[];
  /** Por qué no se propuso, o qué falló la última vez. */
  problem?: string;
  tries?: number;
  decidedAt?: number;
  undo?: { how: "delete" | "restore"; backup?: string };
};

export type DraftView = Draft & {
  /** Mejorar: cómo está hoy y cómo quedaría. */
  before?: string;
  after?: string;
  beforeDescription?: string;
  /** Ya no se puede aplicar, y por qué. */
  stale?: string;
};

/** Siempre el mismo para la misma idea: así no se propone dos veces. */
export const draftId = (...parts: string[]) => createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 12);

export class DraftStore {
  readonly dir: string;

  constructor(agentDir: string) {
    this.dir = join(agentDir, "skill-drafts");
  }

  private path = (id: string) => join(this.dir, id, "draft.json");
  /** Dónde van los archivos que trae un borrador. */
  filesDir = (id: string) => join(this.dir, id, "files");

  list(states?: DraftState[]): Draft[] {
    if (!existsSync(this.dir)) return [];
    const out: Draft[] = [];
    for (const id of readdirSync(this.dir)) {
      const d = this.get(id);
      if (d && (!states || states.includes(d.state))) out.push(d);
    }
    return out.sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
  }

  get(id: string): Draft | undefined {
    if (!/^[a-f0-9]{12}$/.test(id)) return undefined;
    try {
      const d = JSON.parse(readFileSync(this.path(id), "utf8"));
      return d?.v === 1 && d.id === id ? d : undefined;
    } catch {
      return undefined;
    }
  }

  put(d: Draft): Draft {
    writeFileAtomic(this.path(d.id), JSON.stringify(d, null, 1));
    return d;
  }

  private need(id: string, state: DraftState): Draft {
    const d = this.get(id);
    if (!d) throw new Error("ese borrador ya no está");
    if (d.state !== state) throw new Error(state === "open" ? "ese borrador ya se decidió" : "ese borrador no se puede deshacer");
    return d;
  }

  /** Lo que ve la ventana: una mejora se calcula contra el skill como está HOY. */
  view(d: Draft, store: SkillStore): DraftView {
    if (d.state !== "open") return d;
    try {
      if (d.action === "improve") {
        const p = store.preview({ name: d.name, project: d.project, edits: d.edits, description: d.description });
        return { ...d, before: p.before, after: p.after, beforeDescription: p.skill.description };
      }
      if (d.action === "create") {
        const err = validate(d.name, d.description ?? "", d.body);
        if (err) return { ...d, stale: err };
        if (store.find(d.name, d.project)) return { ...d, stale: "ya hay un skill con ese nombre" };
      } else if (!store.find(d.name, d.project)) return { ...d, stale: "ese skill ya no está" };
      return d;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      return { ...d, stale: /no encontré|aparece \d+ veces/.test(why) ? "el skill cambió después de proponer esto" : why };
    }
  }

  /** La aceptaste: se crea, se mejora o se retira. */
  apply(id: string, store: SkillStore): Draft {
    const d = this.need(id, "open");
    let undo: Draft["undo"];
    if (d.action === "improve") {
      const r = store.edit({ name: d.name, project: d.project, edits: d.edits, description: d.description });
      undo = { how: "restore", backup: r.backup };
    } else if (d.action === "retire") {
      undo = { how: "restore", backup: store.delete(d.name, d.project, "retired") };
    } else {
      const s = store.create({ name: d.name, description: d.description ?? "", body: d.body ?? "", scope: d.scope, project: d.project, source: d.from.session ?? d.from.title ?? null });
      this.copyFiles(id, s.dir);
      undo = { how: "delete" };
    }
    return this.put({ ...d, state: "applied", decidedAt: Date.now(), undo });
  }

  private copyFiles(id: string, to: string) {
    const from = this.filesDir(id);
    const walk = (dir: string) => {
      for (const e of existsSync(dir) ? readdirSync(dir) : []) {
        const src = join(dir, e);
        if (statSync(src).isDirectory()) walk(src);
        else {
          const dest = join(to, relative(from, src));
          mkdirSync(dirname(dest), { recursive: true });
          copyFileSync(src, dest);
        }
      }
    };
    walk(from);
  }

  discard(id: string): Draft {
    return this.put({ ...this.need(id, "open"), state: "discarded", decidedAt: Date.now() });
  }

  /** Deshace la última decisión: el borrador vuelve a esperar y el skill queda como estaba. */
  undo(id: string, store: SkillStore): Draft {
    const d = this.get(id);
    if (d?.state === "discarded") return this.put({ ...d, state: "open", decidedAt: undefined });
    const done = this.need(id, "applied");
    if (done.undo?.how === "delete") store.delete(done.name, done.project, "undone");
    else if (done.undo?.backup) store.restore(done.undo.backup, done.project);
    return this.put({ ...done, state: "open", decidedAt: undefined, undo: undefined });
  }

  remove(id: string) {
    if (this.get(id)) rmSync(join(this.dir, id), { recursive: true, force: true });
  }
}
