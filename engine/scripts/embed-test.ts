/**
 * Prueba del servicio de embeddings compartido (F2.3), sin modelos de lenguaje:
 *   node engine/scripts/embed-test.ts
 * - el servicio exige su token;
 * - un cliente obtiene del servicio los mismos vectores que el modelo cargado en el proceso;
 * - si el servicio muere, el cliente sigue (respaldo local) con los mismos vectores;
 * - si nunca hubo servicio, el cliente carga el modelo él mismo.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { cosine, Embedder } from "../lib/embedder.ts";

const SERVICE = fileURLToPath(new URL("../services/embed.ts", import.meta.url));
let failures = 0;
const check = (name: string, ok: boolean, extra = "") => {
  console.log(`${ok ? "ok   " : "FALLA"} ${name}${extra ? ` — ${extra}` : ""}`);
  if (!ok) failures++;
};

const token = `prueba-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
const child = spawn(process.execPath, [SERVICE], {
  env: { ...process.env, PILAS_EMBED_TOKEN: token, PILAS_EMBED_PORT: "0", PILAS_EMBED_URL: "" },
  stdio: ["pipe", "pipe", "inherit"],
});
const port: number = await new Promise((resolve, reject) => {
  const rl = createInterface({ input: child.stdout! });
  rl.once("line", (l) => resolve(JSON.parse(l).port));
  child.once("exit", (c) => reject(new Error(`el servicio terminó (${c})`)));
});
const url = `http://127.0.0.1:${port}`;
check("el servicio escucha en 127.0.0.1", port > 0, `puerto ${port}`);

const noAuth = await fetch(`${url}/health`);
check("sin token no atiende", noAuth.status === 401, `${noAuth.status}`);
const badAuth = await fetch(`${url}/embed`, { method: "POST", headers: { authorization: "Bearer otro" }, body: "{}" });
check("con otro token no atiende", badAuth.status === 401, `${badAuth.status}`);

const t0 = performance.now();
const remote = new Embedder(undefined, { url, token });
check("cliente compartido espera al servicio", await remote.ready(120_000), `${Math.round(performance.now() - t0)} ms, modo ${remote.mode}`);
const local = new Embedder(undefined, null);
await local.ready(120_000);

const texts = ["¿cómo arranco el servicio de embeddings?", "Pilas guarda la memoria en SQLite con vectores de EmbeddingGemma."];
for (const t of texts) {
  const [a, b] = [await remote.embedQuery(t), await local.embedQuery(t)];
  check(`mismo vector de consulta que en el proceso (${t.slice(0, 24)}…)`, a.length === 768 && cosine(a, b) > 0.9999, `coseno ${cosine(a, b).toFixed(6)}`);
  const [c, d] = [await remote.embedDocument(t), await local.embedDocument(t)];
  check("mismo vector de documento", cosine(c, d) > 0.9999, `coseno ${cosine(c, d).toFixed(6)}`);
}
const health = await (await fetch(`${url}/health`, { headers: { authorization: `Bearer ${token}` } })).json();
check("el servicio cuenta lo que atendió", health.served === 4 && health.status === "ready", JSON.stringify(health));
check("el cliente compartido no cargó el modelo", remote.mode === "compartido");

// El servicio muere: el cliente reintenta y luego carga el modelo él mismo.
child.kill();
await new Promise((r) => child.once("exit", r));
const t1 = performance.now();
const after = await remote.embedQuery(texts[0]);
check("si el servicio muere, sigue con el modelo local", remote.mode === "local" && cosine(after, await local.embedQuery(texts[0])) > 0.9999, `${Math.round(performance.now() - t1)} ms`);

// Sin servicio desde el principio (puerto cerrado).
const orphan = new Embedder(undefined, { url: "http://127.0.0.1:9", token });
const t2 = performance.now();
const ok = await orphan.ready(120_000);
check("sin servicio desde el principio, carga el modelo él mismo", ok && orphan.mode === "local", `${Math.round(performance.now() - t2)} ms`);

console.log(failures ? `${failures} fallas` : "todo OK");
process.exit(failures ? 1 : 0);
