/**
 * Motor de embeddings de Pilas: EmbeddingGemma-300m (q4) en CPU, dentro del proceso.
 * Elegido con bench/embeddings (88% R@1, ~18 ms por consulta, ~320 MB).
 *
 * - Carga perezosa y en segundo plano: nunca bloquea el arranque de Pi.
 * - Si el modelo no está en ~/.pilas/models/hf, transformers.js lo descarga solo.
 * - Si algo falla, `status` queda en "error" y la memoria usa búsqueda por palabras.
 */
import { homedir } from "node:os";
import { join } from "node:path";

export const EMBED_MODEL = "onnx-community/embeddinggemma-300m-ONNX";
export const EMBED_DIMS = 768;
const QUERY_PREFIX = "task: search result | query: ";
const DOC_PREFIX = "title: none | text: ";

export type EmbedderStatus = "idle" | "loading" | "ready" | "error";

type Runtime = {
  tokenizer: (texts: string[], opts: Record<string, unknown>) => any;
  model: (inputs: any) => Promise<any>;
  meanPooling: (h: any, mask: any) => any;
};

export class Embedder {
  status: EmbedderStatus = "idle";
  error: string | undefined;
  loadMs: number | undefined;
  private runtime: Promise<Runtime> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly cacheDir: string;

  constructor(cacheDir?: string) {
    this.cacheDir = cacheDir ?? process.env.PILAS_MODELS_DIR ?? join(homedir(), ".pilas", "models", "hf");
  }

  /** Empieza a cargar el modelo (idempotente). */
  warmup(): Promise<Runtime> {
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
          this.error = err instanceof Error ? err.message : String(err);
          throw err;
        },
      );
      this.runtime.catch(() => undefined); // el error se consulta en `status`
    }
    return this.runtime;
  }

  /** Espera a que esté listo, como mucho `ms`. Devuelve si quedó listo. */
  async ready(ms: number): Promise<boolean> {
    if (this.status === "ready") return true;
    if (this.status === "error") return false;
    const timer = new Promise<false>((r) => setTimeout(() => r(false), ms));
    return Promise.race([this.warmup().then(() => true, () => false), timer]);
  }

  embedQuery(text: string): Promise<Float32Array> {
    return this.embed(QUERY_PREFIX + text);
  }

  embedDocument(text: string): Promise<Float32Array> {
    return this.embed(DOC_PREFIX + text);
  }

  /** Serializado: una inferencia a la vez (ONNX en CPU ya usa varios hilos). */
  private embed(text: string): Promise<Float32Array> {
    const job = this.queue.then(async () => {
      const rt = await this.warmup();
      const inputs = rt.tokenizer([text], { padding: true, truncation: true, max_length: 2048 });
      const out = await rt.model(inputs);
      const t = out.sentence_embedding ?? rt.meanPooling(out.last_hidden_state, inputs.attention_mask);
      return normalize(Float32Array.from(t.data as ArrayLike<number>));
    });
    this.queue = job.catch(() => undefined);
    return job;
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
