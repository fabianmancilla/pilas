// Compara un servidor llama.cpp con y sin decodificación especulativa: mismas peticiones greedy,
// mismo texto esperado (sin pérdida), velocidad de escritura y tasa de aceptación.
// uso: node spec.mjs <etiqueta> -- <llama-server.exe> <args...>
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const i = process.argv.indexOf("--");
const nombre = process.argv[2];
const [exe, ...args] = process.argv.slice(i + 1);
const PORT = 8093;
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = new URL("./spec.jsonl", import.meta.url);

const PROMPTS = [
  "Escribe en TypeScript una función `parseCsv(text: string): string[][]` que respete comillas dobles escapadas y saltos de línea dentro de comillas. Solo el código, sin explicación.",
  "Explica en español, en unos 8 párrafos, cómo funciona un árbol B+ y por qué las bases de datos lo usan para índices.",
  "Refactoriza este código para que sea más legible y añade manejo de errores:\n\n```js\nasync function f(u){let r=await fetch(u);let j=await r.json();let o=[];for(let i=0;i<j.items.length;i++){if(j.items[i].active){o.push({id:j.items[i].id,n:j.items[i].name.trim().toLowerCase()})}}return o}\n```",
  "Resume en una lista de 10 puntos las diferencias entre TCP y UDP, con un ejemplo de uso real para cada punto.",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const srv = spawn(exe, [...args, "--host", "127.0.0.1", "--port", String(PORT), "--no-webui"], { stdio: ["ignore", "pipe", "pipe"] });
let logTail = "";
const keep = (d) => { logTail = (logTail + d.toString()).slice(-4000); };
srv.stdout.on("data", keep); srv.stderr.on("data", keep);
let salio = null; srv.on("exit", (c) => (salio = c));

const t0 = Date.now();
let listo = false;
while (Date.now() - t0 < 240000 && salio === null) {
  try { const r = await fetch(`${BASE}/health`); if (r.ok) { listo = true; break; } } catch {}
  await sleep(1000);
}
const rec = { cuando: new Date().toISOString(), nombre, args: args.join(" "), arranque: (Date.now() - t0) / 1000, resultados: [] };
if (!listo) {
  rec.error = `no arrancó (salida ${salio})`; rec.log = logTail.slice(-1500);
} else {
  for (const [k, p] of PROMPTS.entries()) {
    const t = Date.now();
    const r = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: p }], max_tokens: 400, temperature: 0, top_k: 1, seed: 1, chat_template_kwargs: { enable_thinking: false }, ...(process.env.LOGPROBS ? { logprobs: true, top_logprobs: 3 } : {}) }),
    });
    const j = await r.json();
    const tm = j.timings ?? {};
    const m = j.choices?.[0]?.message ?? {};
    rec.resultados.push({
      k, s: (Date.now() - t) / 1000, gen: j.usage?.completion_tokens, tg: tm.predicted_per_second && +tm.predicted_per_second.toFixed(1),
      pp: tm.prompt_per_second && +tm.prompt_per_second.toFixed(1), draft: tm.draft_n, aceptados: tm.draft_n_accepted,
      texto: (m.reasoning_content ?? "") + "\n---\n" + (m.content ?? ""), error: j.error?.message,
      lp: j.choices?.[0]?.logprobs?.content?.map((t) => [t.token, +t.logprob.toFixed(4), (t.top_logprobs ?? []).map((x) => [x.token, +x.logprob.toFixed(4)])]),
    });
  }
}
srv.kill();
await sleep(3000);
appendFileSync(OUT, JSON.stringify(rec) + "\n");
const tgs = rec.resultados.map((r) => r.tg).filter(Boolean);
const d = rec.resultados.reduce((a, r) => a + (r.draft ?? 0), 0), acc = rec.resultados.reduce((a, r) => a + (r.aceptados ?? 0), 0);
console.log(JSON.stringify({ nombre, arranque: rec.arranque, error: rec.error, tg: tgs, tgMedia: tgs.length ? +(tgs.reduce((a, b) => a + b, 0) / tgs.length).toFixed(1) : null, aceptacion: d ? +(acc / d).toFixed(3) : null, errores: rec.resultados.map((r) => r.error).filter(Boolean) }));
if (rec.error) console.log(rec.log);
