/**
 * ¿Sirvieron los skills? (docs/UX-SKILLS.md §4). Contar cuántas veces se abre uno no dice si ayudó. Cuando una
 * conversación ya terminó y se repasó, el modelo principal ve qué pasó después de abrir cada skill y dice una de tres:
 * - `helped`: siguió sus pasos y sirvieron;
 * - `unneeded`: lo abrió y no venía al caso → a la segunda, se propone otra descripción;
 * - `failed`: un paso estaba mal o faltaba → se propone la corrección (skill-care.ts la escribe).
 *
 * Una vez por conversación y skill. Vive en `<agente>/skill-drafts/uses.json`: es de Pilas, no viaja con el skill.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readJsonFile, writeFileAtomic } from "./json-file.ts";
import type { SkillInfo } from "./skills-store.ts";

export type Verdict = "helped" | "unneeded" | "failed";
export type SkillUse = { session: string; at: number; verdict: Verdict; why: string };
type UsesFile = {
  /** Por nombre del skill, lo más nuevo al final. */
  uses: Record<string, SkillUse[]>;
  /** Hasta qué repaso se miró cada conversación. */
  seen: Record<string, number>;
  /** Veces que no se pudo juzgar: a la tercera se deja, para no preguntar lo mismo cada media hora. */
  tries: Record<string, number>;
};

const DAY = 86_400_000;
/** No se juzga lo de hace mucho: el skill y el proyecto ya son otros. */
const MAX_AGE = 45 * DAY;
const KEEP = 30;
const MAX_TRIES = 3;
/** Sin abrirse en este tiempo, se propone retirarlo. */
const IDLE = 90 * DAY;

export class SkillUses {
  private readonly file: string;
  private data: UsesFile;

  constructor(draftsDir: string) {
    this.file = join(draftsDir, "uses.json");
    try {
      const d = readJsonFile<Partial<UsesFile>>(this.file, {});
      this.data = { uses: d.uses ?? {}, seen: d.seen ?? {}, tries: d.tries ?? {} };
    } catch {
      this.data = { uses: {}, seen: {}, tries: {} };
    }
  }

  of = (name: string): SkillUse[] => this.data.uses[name] ?? [];

  /** Conversaciones repasadas donde se abrió un skill y aún no se sabe si sirvió. */
  pending(reviewed: Array<{ session: string; at: number }>, now = Date.now()): Array<{ session: string; names: string[]; at: number }> {
    const out: Array<{ session: string; names: string[]; at: number }> = [];
    for (const { session, at } of reviewed) {
      if (now - at > MAX_AGE || (this.data.seen[session] ?? 0) >= at || !existsSync(session)) continue;
      const names = new Set<string>();
      for (const line of readFileSync(session, "utf8").split("\n")) {
        if (!line.includes("pilas-skill-use")) continue;
        try {
          const e = JSON.parse(line);
          if (e.customType === "pilas-skill-use" && e.data?.name) names.add(e.data.name);
        } catch {
          /* línea dañada */
        }
      }
      const left = [...names].filter((n) => !this.of(n).some((u) => u.session === session));
      if (left.length) out.push({ session, names: left, at });
      else this.data.seen[session] = at;
    }
    return out;
  }

  add(name: string, use: SkillUse) {
    this.data.uses[name] = [...this.of(name).filter((u) => u.session !== use.session), use].slice(-KEEP);
  }

  done(session: string, at: number) {
    this.data.seen[session] = at;
    delete this.data.tries[session];
  }

  failed(session: string, at: number) {
    this.data.tries[session] = (this.data.tries[session] ?? 0) + 1;
    if (this.data.tries[session] >= MAX_TRIES) this.done(session, at);
  }

  save() {
    writeFileAtomic(this.file, JSON.stringify(this.data));
  }
}

/** Lo que se sabe de un skill tal como está hoy: lo de antes de su último cambio ya no habla de él. */
export function since(s: SkillInfo, uses: SkillUse[]): SkillUse[] {
  return uses.filter((u) => u.at > s.updated);
}

/** Por qué convendría retirarlo, en una frase; `null` si se queda. */
export function retireReason(s: SkillInfo, uses: SkillUse[], now = Date.now()): string | null {
  const last = Math.max(s.lastUsed ?? 0, s.updated, Date.parse(s.created ?? "") || 0);
  if (now - last > IDLE) return s.uses ? `Lleva ${Math.floor((now - last) / (30 * DAY))} meses sin usarse.` : `En ${Math.floor((now - last) / (30 * DAY))} meses no se ha usado ni una vez.`;
  const recent = since(s, uses);
  if (recent.length >= 3 && !recent.some((u) => u.verdict === "helped")) return `Se abrió en ${recent.length} conversaciones y no ayudó en ninguna.`;
  return null;
}
