/**
 * Estado del guardián compartido por TODAS las sesiones del proceso (principal y subagentes).
 * Vive en globalThis: los subagentes cargan engine/guard/ por settings.json y la sesión principal
 * registra aquí cómo preguntarle al usuario (engine/extensions/permissions.ts).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { MODES, type Mode } from "./policy.ts";

export type Decision = "once" | "session" | "deny";
export type AskRequest = { who: string; reason: string; detail: string; key: string; tool: string };
export type Asker = (req: AskRequest) => Promise<Decision>;

/** Modelo "local" = corre en esta máquina (LM Studio, Ollama o cualquier baseUrl a localhost). */
export function isLocalModel(m: { provider?: string; baseUrl?: string } | undefined): boolean {
  if (!m) return false;
  return m.provider === "lmstudio" || m.provider === "ollama" || /\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/i.test(m.baseUrl ?? "");
}
export const modelKey = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;

const SAFETY_MS = 15 * 60_000; // una petición local que nunca cerró se libera sola

/**
 * Un solo modelo local a la vez (memoria unificada: dos modelos pesados congelaron Windows).
 * - claims: modelo local de cada corrida activa (sesión principal o subagente) → se usa para
 *   rechazar *antes* de lanzar un subagente con otro modelo local.
 * - holders: peticiones en vuelo; una petición a otro modelo local ESPERA a que terminen.
 *   (Bloquear por corrida entera causaría un abrazo mortal: el principal espera al subagente.)
 */
export class LocalModels {
  private claims = new Map<string, string>();
  private holders = new Map<string, number>();
  private waiters: Array<() => void> = [];
  waiting = 0;
  onChange: () => void = () => undefined;

  inUse(): string | undefined {
    for (const [m, n] of this.holders) if (n > 0) return m;
    for (const m of this.claims.values()) return m;
    return undefined;
  }
  claim(session: string, model: string) {
    this.claims.set(session, model);
    this.onChange();
  }
  unclaim(session: string) {
    if (this.claims.delete(session)) this.onChange();
  }
  private busyWithOther(model: string) {
    for (const [m, n] of this.holders) if (n > 0 && m !== model) return true;
    return false;
  }
  async acquire(model: string): Promise<() => void> {
    if (this.busyWithOther(model)) {
      this.waiting++;
      this.onChange();
      while (this.busyWithOther(model)) await new Promise<void>((r) => this.waiters.push(r));
      this.waiting--;
    }
    this.holders.set(model, (this.holders.get(model) ?? 0) + 1);
    this.onChange();
    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      this.holders.set(model, Math.max(0, (this.holders.get(model) ?? 1) - 1));
      const w = this.waiters.splice(0);
      for (const r of w) r();
      this.onChange();
    };
    const timer = setTimeout(release, SAFETY_MS);
    return release;
  }
  snapshot() {
    return { model: this.inUse() ?? null, waiting: this.waiting };
  }
}

export class GuardRuntime {
  mode: Mode;
  asker?: Asker;
  readonly sessionAllows = new Set<string>();
  /** Rutina sin supervisión (F3.3): nadie puede responder; lo que necesita permiso se niega y queda pendiente. */
  readonly unattended = process.env.PILAS_UNATTENDED === "1";
  /** Lo que el usuario ya permitió para esta rutina («Permitir y repetir»). */
  readonly preAllowed = new Set<string>(parseList(process.env.PILAS_ALLOWED));
  /** Avisa a Pilas de cada permiso negado sin supervisión (una vez por clave). */
  onDenied?: (req: AskRequest) => void;
  readonly denied = new Map<string, AskRequest>();
  readonly local = new LocalModels();
  private pending = new Map<string, Promise<Decision>>();
  private listeners = new Set<() => void>();
  private file = join(getAgentDir(), "permissions.json");

  constructor() {
    const env = process.env.PILAS_PERMISSIONS as Mode | undefined;
    let saved: Mode | undefined;
    try {
      if (existsSync(this.file)) saved = JSON.parse(readFileSync(this.file, "utf8")).mode;
    } catch {
      /* archivo dañado: modo por defecto */
    }
    this.mode = env && MODES.includes(env) ? env : saved && MODES.includes(saved) ? saved : "seguro";
    this.local.onChange = () => this.changed();
  }

  /** `persist = false`: solo esta conversación (p. ej. el encabezado de una tarea); el modo global
   *  (permissions.json, Ajustes) no cambia. */
  setMode(mode: Mode, persist = true) {
    this.mode = mode;
    if (persist) {
      try {
        writeFileSync(this.file, JSON.stringify({ mode }, null, 2), "utf8");
      } catch {
        /* sin disco: queda solo en memoria */
      }
    }
    this.changed();
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  changed() {
    for (const fn of this.listeners) fn();
  }

  /** Pide permiso (una sola pregunta por clave aunque varios agentes pidan lo mismo a la vez). */
  async ask(req: AskRequest, fallback?: Asker): Promise<Decision> {
    if (this.sessionAllows.has(req.key) || this.preAllowed.has(req.key)) return "session";
    if (this.unattended) {
      if (!this.denied.has(req.key)) {
        this.denied.set(req.key, req);
        try {
          this.onDenied?.(req);
        } catch {
          /* sin Pilas: igual se niega */
        }
        this.changed();
      }
      return "deny";
    }
    const ask = this.asker ?? fallback;
    if (!ask) return "deny";
    let p = this.pending.get(req.key);
    if (!p) {
      p = ask(req).catch(() => "deny" as Decision);
      this.pending.set(req.key, p);
      this.changed();
    }
    try {
      const d = await p;
      if (d === "session") {
        this.sessionAllows.add(req.key);
        this.changed();
      }
      return d;
    } finally {
      this.pending.delete(req.key);
    }
  }

  snapshot() {
    return {
      v: 1,
      mode: this.mode,
      allows: [...this.sessionAllows],
      asking: this.pending.size,
      local: this.local.snapshot(),
      ...(this.unattended ? { unattended: true, denied: [...this.denied.values()].map(({ key, reason, detail }) => ({ key, reason, detail })) } : {}),
    };
  }
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

const KEY = Symbol.for("pilas.guard.runtime");
export function guardRuntime(): GuardRuntime {
  const g = globalThis as Record<symbol, GuardRuntime | undefined>;
  if (!g[KEY]) g[KEY] = new GuardRuntime();
  return g[KEY]!;
}
