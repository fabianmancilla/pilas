/**
 * Dictado (docs/DICTADO.md): el micrófono de las cajas donde le escribes al agente. Hablas, paras y el
 * texto aparece donde estaba el cursor, para que lo revises y lo envíes tú. Nunca se envía solo.
 *
 * Aquí va todo lo que no es React (para probarlo con node: scripts/ui/dictado-test.ts): el cliente de
 * Rust (src-tauri/src/dictado.rs), la grabación (getUserMedia → PCM f32 mono a la tasa del AudioContext;
 * Rust la pasa a 16 kHz), dónde insertar el texto y a qué caja le toca el atajo.
 */
import { invoke } from "@tauri-apps/api/core";
import { kbd, modKey } from "../ui/keys";

// ───────────────────────────── Rust ─────────────────────────────

export type DictadoDescarga = { estado: "bajando" | "verificando" | "listo" | "error" | "cancelada"; detalle: string; hechoMb: number; totalMb: number };
export type DictadoEstado = {
  disponible: boolean;
  listo: boolean;
  motorListo: boolean;
  modeloListo: boolean;
  faltaMb: number;
  motor: string;
  modelo: string;
  descarga: DictadoDescarga | null;
};
export type Transcripcion = { texto: string; audioSeg: number; tardoSeg: number; gpu: boolean };

export const dictadoEstado = () => invoke<DictadoEstado>("dictado_estado");
export const dictadoDescargar = () => invoke<void>("dictado_descargar");
export const dictadoCancelar = () => invoke<void>("dictado_cancelar");
/** El audio va crudo (sin JSON): 30 s a 48 kHz son ~5.6 MB de f32. */
export const dictadoTranscribir = (pcm: Float32Array, rate: number, idioma = "es") =>
  invoke<Transcripcion>("dictado_transcribir", new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), { headers: { "x-rate": String(rate), "x-idioma": idioma } });

/** Rust contesta esto si falta bajar el motor o el modelo. */
export const FALTA_DESCARGA = "falta-descarga";

// ───────────────────────────── Grabación ─────────────────────────────

export type Fase = "inactivo" | "preparando" | "grabando" | "transcribiendo" | "error";
export type Vista = { fase: Fase; nivel: number; segundos: number; error: string | null };
export const INICIAL: Vista = { fase: "inactivo", nivel: 0, segundos: 0, error: null };

/** Lo mínimo de Web Audio que se usa (para poder simularlo). */
export type AudioCtx = {
  sampleRate: number;
  destination: unknown;
  createMediaStreamSource(s: MediaStream): { connect(n: unknown): void; disconnect(): void };
  createScriptProcessor(size: number, inputs: number, outputs: number): {
    onaudioprocess: ((e: { inputBuffer: { getChannelData(c: number): Float32Array } }) => void) | null;
    connect(n: unknown): void;
    disconnect(): void;
  };
  close(): Promise<void>;
};

export type Deps = {
  getUserMedia: (c: MediaStreamConstraints) => Promise<MediaStream>;
  audioContext: () => AudioCtx;
  transcribir: (pcm: Float32Array, rate: number) => Promise<Transcripcion>;
  now: () => number;
};

export function webDeps(): Deps {
  return {
    getUserMedia: (c) => {
      // Sin `mediaDevices` (contexto inseguro o WebView sin permiso del sistema) se dice claro.
      if (!navigator.mediaDevices?.getUserMedia) return Promise.reject(Object.assign(new Error("sin mediaDevices"), { name: "NotSupportedError" }));
      return navigator.mediaDevices.getUserMedia(c);
    },
    audioContext: () => new AudioContext() as unknown as AudioCtx,
    transcribir: (pcm, rate) => dictadoTranscribir(pcm, rate),
    now: () => performance.now(),
  };
}

/** Tope de una grabación: al llegar, para sola y transcribe. */
export const MAX_SEG = 10 * 60;

/** El error del navegador o de Rust → qué hacer, en palabras. */
export function errorLegible(e: unknown, mac: boolean): string {
  const name = (e as { name?: string } | null)?.name;
  const msg = String((e as { message?: string } | null)?.message ?? e ?? "");
  if (name === "NotAllowedError" || name === "SecurityError")
    return mac
      ? "Pilas no tiene permiso para usar el micrófono. Dáselo en Ajustes del Sistema › Privacidad y seguridad › Micrófono (en desarrollo, a tu terminal) y vuelve a intentar."
      : "Pilas no tiene permiso para usar el micrófono. Revisa Configuración › Privacidad y seguridad › Micrófono («Permitir que las aplicaciones de escritorio accedan al micrófono») y vuelve a intentar.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No encontré ningún micrófono conectado.";
  if (name === "NotReadableError") return "El micrófono está ocupado por otra app o no responde.";
  if (name === "NotSupportedError") return "Esta ventana no puede usar el micrófono.";
  return msg || "Algo falló al dictar.";
}

function concat(chunks: Float32Array[]): Float32Array {
  const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/**
 * Una grabación: `start()` abre el micrófono, `stop()` lo cierra y transcribe, `cancel()` lo tira. Avisa
 * cada cambio con `onVista` y el texto con `onTexto` (nada más: no envía).
 */
export class Dictador {
  private vista: Vista = INICIAL;
  private chunks: Float32Array[] = [];
  private stream: MediaStream | null = null;
  private ctx: AudioCtx | null = null;
  private src: ReturnType<AudioCtx["createMediaStreamSource"]> | null = null;
  private node: ReturnType<AudioCtx["createScriptProcessor"]> | null = null;
  private t0 = 0;
  private gen = 0;

  private deps: Deps;
  private onVista: (v: Vista) => void;
  private onTexto: (t: string) => void;
  private onFalta: () => void;
  private mac: boolean;

  // Sin propiedades en los parámetros: node corre este archivo quitando solo los tipos (scripts/ui/dictado-test.ts).
  constructor(deps: Deps, onVista: (v: Vista) => void, onTexto: (t: string) => void, onFalta: () => void = () => {}, mac = false) {
    this.deps = deps;
    this.onVista = onVista;
    this.onTexto = onTexto;
    this.onFalta = onFalta;
    this.mac = mac;
  }

  get fase(): Fase {
    return this.vista.fase;
  }

  private set(v: Partial<Vista>) {
    this.vista = { ...this.vista, ...v };
    this.onVista(this.vista);
  }

  async start(): Promise<void> {
    if (this.vista.fase === "preparando" || this.vista.fase === "grabando" || this.vista.fase === "transcribiendo") return;
    const gen = ++this.gen;
    this.chunks = [];
    this.set({ fase: "preparando", nivel: 0, segundos: 0, error: null });
    try {
      const stream = await this.deps.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      if (gen !== this.gen) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.stream = stream;
      const ctx = this.deps.audioContext();
      this.ctx = ctx;
      this.src = ctx.createMediaStreamSource(stream);
      // ScriptProcessor: lo traen WebKit (Mac) y WebView2 (Windows) sin módulos aparte; 4096 muestras ≈ 85 ms.
      this.node = ctx.createScriptProcessor(4096, 1, 1);
      this.node.onaudioprocess = (e) => {
        if (this.vista.fase !== "grabando") return;
        const d = e.inputBuffer.getChannelData(0);
        this.chunks.push(new Float32Array(d));
        let sum = 0;
        for (let i = 0; i < d.length; i++) sum += d[i] * d[i];
        const segundos = (this.deps.now() - this.t0) / 1000;
        // Nivel 0..1 con escala suave (la voz normal da ~0.05-0.2 de RMS).
        this.set({ nivel: Math.min(1, Math.sqrt(Math.sqrt(sum / d.length)) * 1.6), segundos });
        if (segundos >= MAX_SEG) void this.stop();
      };
      this.src.connect(this.node);
      // Sin conectarlo a la salida, Chromium no llama a onaudioprocess (la salida va en silencio).
      this.node.connect(ctx.destination);
      this.t0 = this.deps.now();
      this.set({ fase: "grabando" });
    } catch (e) {
      this.release();
      this.set({ fase: "error", error: errorLegible(e, this.mac), nivel: 0 });
    }
  }

  private release() {
    try {
      this.src?.disconnect();
      this.node?.disconnect();
    } catch {
      /* ya desconectado */
    }
    if (this.node) this.node.onaudioprocess = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close().catch(() => undefined);
    this.stream = null;
    this.ctx = null;
    this.src = null;
    this.node = null;
  }

  /** Para y transcribe. El texto llega por `onTexto`; vacío no se inserta. */
  async stop(): Promise<void> {
    if (this.vista.fase === "preparando") return this.cancel();
    if (this.vista.fase !== "grabando") return;
    const rate = this.ctx?.sampleRate ?? 48000;
    const gen = this.gen;
    this.release();
    const pcm = concat(this.chunks);
    this.chunks = [];
    this.set({ fase: "transcribiendo", nivel: 0 });
    try {
      const r = await this.deps.transcribir(pcm, rate);
      if (gen !== this.gen) return;
      const texto = r.texto.trim();
      if (texto) this.onTexto(texto);
      this.set(texto ? { fase: "inactivo", segundos: 0 } : { fase: "error", error: "No se entendió nada: intenta de nuevo, más cerca del micrófono." });
    } catch (e) {
      if (gen !== this.gen) return;
      if (String((e as { message?: string })?.message ?? e) === FALTA_DESCARGA) {
        this.set({ fase: "inactivo", segundos: 0 });
        this.onFalta();
      } else this.set({ fase: "error", error: errorLegible(e, this.mac) });
    }
  }

  /** Tira lo grabado (Esc) o descarta una transcripción en curso. */
  cancel(): void {
    this.gen++;
    this.release();
    this.chunks = [];
    this.set({ ...INICIAL });
  }

  /** Cierra el aviso de error. */
  clear(): void {
    if (this.vista.fase === "error") this.set({ ...INICIAL });
  }
}

// ───────────────────────────── La caja ─────────────────────────────

/**
 * Inserta `text` donde está el cursor (reemplaza solo lo seleccionado, nunca lo escrito), con un espacio
 * a cada lado si hace falta. Devuelve el valor nuevo y dónde queda el cursor.
 */
export function insertAt(value: string, start: number, end: number, text: string): { value: string; caret: number } {
  const s = Math.max(0, Math.min(start, value.length));
  const e = Math.max(s, Math.min(end, value.length));
  const before = value.slice(0, s);
  const after = value.slice(e);
  const pre = before && !/\s$/.test(before) ? " " : "";
  const post = after && !/^[\s.,;:!?)\]]/.test(after) ? " " : "";
  const v = before + pre + text + post + after;
  return { value: v, caret: before.length + pre.length + text.length + post.length };
}

// ───────────────────────────── El atajo ─────────────────────────────

/** Empieza o para el dictado en la caja donde estás. En Mac, ⇧⌘M (Cmd+M solo minimiza la ventana). */
export const ATAJO = "Ctrl Mayús M";
export const atajoLabel = (mac: boolean) => kbd(ATAJO, mac);

export function isDictadoKey(e: { key: string; code?: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }, mac: boolean): boolean {
  return modKey(e, mac) && e.shiftKey && !e.altKey && (e.key.toLowerCase() === "m" || e.code === "KeyM");
}

/** Un micrófono montado en la pantalla. */
export type Mic = { id: number; owns: (el: Element | null) => boolean; busy: () => boolean; lastFocus: () => number };

/**
 * A qué micrófono le toca el atajo: el que está grabando o transcribiendo; si no, el de la caja con el
 * foco; si no, el de la caja que tuvo el foco más recientemente; si no, el único que haya.
 */
export function pickMic(mics: Mic[], active: Element | null): Mic | null {
  return (
    mics.find((m) => m.busy()) ??
    mics.find((m) => m.owns(active)) ??
    [...mics].filter((m) => m.lastFocus() > 0).sort((a, b) => b.lastFocus() - a.lastFocus())[0] ??
    (mics.length === 1 ? mics[0] : null)
  );
}

/** «0:07» */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
