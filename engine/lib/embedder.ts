/**
 * Motor de embeddings de Pilas: EmbeddingGemma-300m (q4) en CPU.
 * Elegido con bench/embeddings (88% R@1, ~18 ms por consulta, ~320 MB).
 *
 * - Carga perezosa y en segundo plano: nunca bloquea el arranque de Pi.
 * - Si el modelo no está en ~/.pilas/models/hf, transformers.js lo descarga solo.
 * - Si algo falla, `status` queda en "error" y la memoria usa búsqueda por palabras.
 * - Compartido (F2.3): con PILAS_EMBED_URL + PILAS_EMBED_TOKEN (los pone Pilas al lanzar cada
 *   proceso) las inferencias van al servicio que Pilas arranca una sola vez para todos
 *   (engine/services/embed.ts): el modelo se carga una vez y no en cada tarea (cada proceso pasa de
 *   ~715 MB a ~177 MB). Si el servicio no responde, el modelo se carga aquí (respaldo local).
 */
import { homedir } from "node:os";
import { join } from "node:path";

export const EMBED_MODEL = "onnx-community/embeddinggemma-300m-ONNX";
export const EMBED_DIMS = 768;
const QUERY_PREFIX = "task: search result | query: ";
const DOC_PREFIX = "title: none | text: ";

export type EmbedderStatus = "idle" | "loading" | "ready" | "error";
export type EmbedderMode = "local" | "compartido";

type Runtime = {
  tokenizer: (texts: string[], opts: Record<string, unknown>) => any;
  model: (inputs: any) => Promise<any>;
  meanPooling: (h: any, mask: any) => any;
};

/** Dónde está el servicio compartido. */
export type EmbedRemote = { url: string; token: string };

/** El servicio que dice el entorno (lo pone Pilas), si hay. */
export function remoteFromEnv(env: NodeJS.ProcessEnv = process.env): EmbedRemote | undefined {
  const url = env.PILAS_EMBED_URL?.trim();
  const token = env.PILAS_EMBED_TOKEN?.trim();
  return url && token ? { url: url.replace(/\/+$/, ""), token } : undefined;
}

/** El servicio no está (no escucha o cortó la conexión): conviene el respaldo local. */
class Unreachable extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Float32 (little-endian) ⇄ base64: así viajan los vectores entre el servicio y los procesos. */
export function vectorToBase64(v: Float32Array): string {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64");
}
export function vectorFromBase64(b64: string): Float32Array {
  const buf = Buffer.from(b64, "base64");
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

export class Embedder {
  status: EmbedderStatus = "idle";
  error: string | undefined;
  loadMs: number | undefined;
  /** "compartido": el modelo vive en el servicio de Pilas; "local": en este proceso. */
  mode: EmbedderMode;
  private runtime: Promise<Runtime> | undefined;
  private remoteReady: Promise<unknown> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly cacheDir: string;
  private remote: EmbedRemote | undefined;

  /** `remote`: sin pasarlo, el del entorno; `null` = siempre en este proceso (el propio servicio). */
  constructor(cacheDir?: string, remote?: EmbedRemote | null) {
    this.cacheDir = cacheDir ?? process.env.PILAS_MODELS_DIR ?? join(homedir(), ".pilas", "models", "hf");
    this.remote = remote === undefined ? remoteFromEnv() : (remote ?? undefined);
    this.mode = this.remote ? "compartido" : "local";
  }

  /** Empieza a cargar el modelo, o a esperar al servicio (idempotente). */
  warmup(): Promise<unknown> {
    return this.remote ? this.warmupRemote() : this.warmupLocal();
  }

  private warmupLocal(): Promise<Runtime> {
    if (!this.runtime) {
      this.status = "loading";
      const t0 = performance.now();
      this.runtime = (async () => {
        const tf: any = await import("@huggingface/transformers");
        tf.env.cacheDir = this.cacheDir;
        const tokenizer = await tf.AutoTokenizer.from_pretrained(EMBED_MODEL);
        const model = await tf.AutoModel.from_pretrained(EMBED_MODEL, { dtype: "q4", device: "cpu" });
        return { tokenizer, model, meanPooling: tf.mean_pooling };
      })().then(
        (rt) => {
          this.status = "ready";
          this.loadMs = Math.round(performance.now() - t0);
          return rt;
        },
        (err) => {
          this.status = "error";
          this.error = message(err);
          throw err;
        },
      );
      this.runtime.catch(() => undefined); // el error se consulta en `status`
    }
    return this.runtime;
  }

  /** Espera a que el servicio tenga el modelo listo. Si no contesta (~6 s), respaldo local. */
  private warmupRemote(): Promise<unknown> {
    if (!this.remoteReady) {
      this.status = "loading";
      const t0 = performance.now();
      this.remoteReady = (async () => {
        let misses = 0;
        for (;;) {
          let health: any;
          try {
            health = await this.call("GET", "/health", undefined, 3000);
          } catch (err) {
            // Arranca junto con esta tarea (aún no escucha) o lo están reiniciando.
            if (++misses >= 12) throw new Unreachable(message(err));
            await sleep(500);
            continue;
          }
          if (health?.status === "ready") return;
          if (health?.status === "error") throw new Error(health.error || "el servicio de embeddings no pudo cargar el modelo");
          await sleep(300);
        }
      })().then(
        () => {
          this.status = "ready";
          this.loadMs = Math.round(performance.now() - t0);
        },
        (err) => {
          if (err instanceof Unreachable) return this.fallbackLocal(err.message);
          this.status = "error";
          this.error = message(err);
          throw err;
        },
      );
      this.remoteReady.catch(() => undefined);
    }
    return this.remoteReady;
  }

  /** El servicio no está: desde ahora el modelo se carga y se usa en este proceso. */
  private fallbackLocal(why: string): Promise<Runtime> {
    if (this.remote) {
      console.error(`[pilas] el servicio de embeddings no responde (${why}): cargo el modelo en este proceso`);
      this.remote = undefined;
      this.mode = "local";
    }
    return this.warmupLocal();
  }

  /** Espera a que esté listo, como mucho `ms`. Devuelve si quedó listo. */
  async ready(ms: number): Promise<boolean> {
    if (this.status === "ready") return true;
    if (this.status === "error") return false;
    const timer = new Promise<false>((r) => setTimeout(() => r(false), ms));
    return Promise.race([this.warmup().then(() => this.status === "ready", () => false), timer]);
  }

  embedQuery(text: string): Promise<Float32Array> {
    return this.embedText(QUERY_PREFIX + text);
  }

  embedDocument(text: string): Promise<Float32Array> {
    return this.embedText(DOC_PREFIX + text);
  }

  /** Texto ya con su prefijo. Serializado: una inferencia a la vez (ONNX en CPU ya usa varios hilos). */
  embedText(text: string): Promise<Float32Array> {
    const job = this.queue.then(async () => {
      if (this.remote) {
        await this.warmup().catch(() => undefined);
        if (this.remote) return this.embedRemote(text);
      }
      return this.embedLocalNow(text);
    });
    this.queue = job.catch(() => undefined);
    return job;
  }

  /** Al servicio. Si se cayó, se reintenta (Pilas lo vuelve a levantar); si no vuelve, respaldo local. */
  private async embedRemote(text: string): Promise<Float32Array> {
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await this.call("POST", "/embed", { texts: [text] }, 60_000);
        const v = r?.vectors?.[0];
        if (typeof v !== "string") throw new Error("el servicio de embeddings respondió sin vector");
        return vectorFromBase64(v);
      } catch (err) {
        if (!(err instanceof Unreachable)) throw err;
        if (attempt >= 4) {
          await this.fallbackLocal(err.message);
          return this.embedLocalNow(text);
        }
        await sleep(600 * attempt);
      }
    }
  }

  private async embedLocalNow(text: string): Promise<Float32Array> {
    const rt = await this.warmupLocal();
    const inputs = rt.tokenizer([text], { padding: true, truncation: true, max_length: 2048 });
    const out = await rt.model(inputs);
    const t = out.sentence_embedding ?? rt.meanPooling(out.last_hidden_state, inputs.attention_mask);
    return normalize(Float32Array.from(t.data as ArrayLike<number>));
  }

  /** Petición al servicio. `Unreachable` si no hay conexión (no si tarda o responde con error). */
  private async call(method: "GET" | "POST", path: string, body: unknown, timeoutMs: number): Promise<any> {
    const remote = this.remote;
    if (!remote) throw new Unreachable("sin servicio");
    let res: Response;
    try {
      res = await fetch(remote.url + path, {
        method,
        headers: { authorization: `Bearer ${remote.token}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err: any) {
      if (err?.name === "TimeoutError" || err?.name === "AbortError") throw new Error(`el servicio de embeddings tardó más de ${timeoutMs / 1000} s`);
      throw new Unreachable(message(err?.cause ?? err));
    }
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || `el servicio de embeddings respondió ${res.status}`);
    return data;
  }
}

export function normalize(v: Float32Array): Float32Array {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}
