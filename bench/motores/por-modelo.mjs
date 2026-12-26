// ¿Con qué motor rinde mejor cada modelo? Arranca cada configuración (llama.cpp, Strata u otro servidor compatible con
// OpenAI), le pasa las mismas pruebas y guarda velocidad, memoria y tiempo de una conversación de agente. Un motor a la
// vez. De aquí sale la tabla de docs/MOTORES-LOCALES.md §6 (en Windows).
//
//   node por-modelo.mjs <configs.json> [etiqueta,etiqueta…] [--rapido]      → por-modelo.jsonl
//
// configs.json: [{ "etiqueta", "modelo", "exe", "args": […], "env": {…}, "contexto", "peticion": {…}, "sinPensar": {…} }]
//   `args`, sin puerto. `peticion` va en cada pedido con muestreo (el del registro); `sinPensar`, en todos: cómo se le
//   dice a esa plantilla que razone lo menos posible. El servidor escucha en PUERTO (8098).
// Pruebas: 4 cortas (temp 0 y con el muestreo del modelo), editar, leer ~10K y ~26K/39K con escritura detrás, y
// «agente»: 6 turnos que reutilizan lo ya leído (como Pi): cada uno trae ~2.5K tokens nuevos y pide ~260.
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { appendFileSync, createWriteStream, readFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

const AQUI = dirname(fileURLToPath(import.meta.url));
const [archivo, lista, ...resto] = process.argv.slice(2);
const rapido = resto.includes("--rapido");
const PORT = Number(process.env.PUERTO ?? 8098);
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = join(AQUI, "por-modelo.jsonl");
const REGISTROS = join(os.tmpdir(), "pilas-por-modelo");
mkdirSync(REGISTROS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ps = (c) => { try { return execFileSync("powershell.exe", ["-NoProfile", "-Command", c], { encoding: "utf8", windowsHide: true, timeout: 60000 }).trim(); } catch { return ""; } };
const num = (s) => +String(s).replace(",", ".") || 0;
const reserva = () => num(ps("[math]::Round((Get-CimInstance Win32_OperatingSystem).FreeVirtualMemory/1MB,2).ToString([cultureinfo]::InvariantCulture)"));
const gpuGB = () => num(ps("$c=(Get-Counter '\\GPU Adapter Memory(*)\\Dedicated Usage','\\GPU Adapter Memory(*)\\Shared Usage').CounterSamples; [math]::Round((($c|Measure-Object CookedValue -Sum).Sum)/1GB,2).ToString([cultureinfo]::InvariantCulture)"));
const media = (a) => { const v = a.filter((x) => x > 0); return v.length ? +(v.reduce((x, y) => x + y, 0) / v.length).toFixed(1) : null; };

const CORTAS = {
  codigo: "Escribe en TypeScript una función `parseCsv(text: string): string[][]` que respete comillas dobles escapadas y saltos de línea dentro de comillas. Solo el código, sin explicación.",
  prosa: "Explica en español, en unos 8 párrafos, cómo funciona un árbol B+ y por qué las bases de datos lo usan para índices.",
  refactor: "Refactoriza este código para que sea más legible y añade manejo de errores:\n\n```js\nasync function f(u){let r=await fetch(u);let j=await r.json();let o=[];for(let i=0;i<j.items.length;i++){if(j.items[i].active){o.push({id:j.items[i].id,n:j.items[i].name.trim().toLowerCase()})}}return o}\n```",
  lista: "Resume en una lista de 10 puntos las diferencias entre TCP y UDP, con un ejemplo de uso real para cada punto.",
};
const CLAVES = ["ROBLE-4471", "FARO-9038", "CIELO-2256"];
const suj = ["El almacén", "La oficina", "El equipo de ruta", "La planta norte", "El turno de noche", "La sucursal"], ver = ["registró", "revisó", "entregó", "aplazó", "confirmó", "devolvió"], obj = ["paquetes", "facturas", "piezas de repuesto", "contratos", "sensores", "cajas de muestras"];
const entradas = (n, s) => Array.from({ length: n }, (_, i) => `Entrada ${s}-${i}: ${suj[(i * 7 + s) % 6]} ${ver[(i * 5 + s) % 6]} ${((i * 37 + s) % 900) + 12} ${obj[(i * 11 + s) % 6]} a las ${(i * 3) % 24}:${String((i * 13) % 60).padStart(2, "0")}.`);
function textoLargo(n, s) {
  const l = entradas(n, s);
  [0.05, 0.5, 0.95].forEach((p, k) => l.splice(Math.floor(n * p), 0, `AVISO: la clave ${k + 1} es ${CLAVES[k]}.`));
  return `Registro de actividad:\n\n${l.join("\n")}\n\nEn el registro hay tres avisos con claves. Escribe primero las tres claves en orden, separadas por comas, y después un análisis de unas 200 palabras sobre qué tipo de actividad refleja el registro.`;
}
const funciones = (n, s) => Array.from({ length: n }, (_, i) => `export function calcular${s}_${i}(lineas: Linea[], tasa: number, limite = ${i * 10 + s}): number {\n  let suma = 0;\n  for (const l of lineas) {\n    if (l.cantidad > ${i} && l.precio < limite) suma += l.precio * l.cantidad;\n    else if (l.tipo === "${obj[(i + s) % 6]}") suma -= l.descuento ?? 0;\n  }\n  return Math.round(suma * (1 + tasa) * 100) / 100;\n}`).join("\n\n");

/** Un pedido en streaming: mide desde el cliente (primer token y total) y guarda lo que diga el motor. */
async function pide(c, messages, max, muestreo) {
  const t = Date.now();
  let first = 0, last = 0, text = "", piensa = "", usage = {}, tm = {}, fin = null, error;
  try {
    const r = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(900000),
      body: JSON.stringify({
        model: c.nombreApi ?? c.modelo, messages, max_tokens: max, stream: true, stream_options: { include_usage: true }, seed: 1,
        ...(muestreo ? c.peticion : { temperature: 0 }), ...(c.sinPensar ?? { chat_template_kwargs: { enable_thinking: false } }),
      }),
    });
    if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 300)}`);
    const dec = new TextDecoder(); let buf = "";
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith("data:") || line === "data: [DONE]") continue;
        let j; try { j = JSON.parse(line.slice(5)); } catch { continue; }
        if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 300));
        const d = j.choices?.[0]?.delta ?? {};
        const p = (d.content ?? ""), q = (d.reasoning_content ?? "") + (d.reasoning ?? "");
        if (p || q) { if (!first) first = Date.now(); last = Date.now(); text += p; piensa += q; }
        if (j.choices?.[0]?.finish_reason) fin = j.choices[0].finish_reason;
        if (j.usage) usage = j.usage;
        if (j.timings) tm = j.timings;
      }
    }
  } catch (e) { error = String(e).slice(0, 300); }
  const end = Date.now(), gen = usage.completion_tokens ?? tm.predicted_n;
  return {
    s: (end - t) / 1000, ttft: first ? (first - t) / 1000 : null, entrada: usage.prompt_tokens, cache: usage.prompt_tokens_details?.cached_tokens ?? tm.cache_n, gen, fin,
    tg: tm.predicted_per_second ?? (first && gen > 1 && end > first ? (gen - 1) / ((last - first) / 1000) : null), pp: tm.prompt_per_second, leidos: tm.prompt_n,
    d: tm.draft_n, a: tm.draft_n_accepted, piensa: piensa.length || undefined, claves: CLAVES.filter((x) => (piensa + text).includes(x)).length || undefined, texto: text, error,
  };
}

async function corre(c) {
  console.log(`\n=== ${c.etiqueta} ${new Date().toLocaleTimeString()}`);
  const libre0 = reserva(), gpu0 = gpuGB();
  const log = createWriteStream(join(REGISTROS, `${c.etiqueta}.log`));
  const extra = c.exe.includes("llama-server") ? ["--host", "127.0.0.1", "--port", String(PORT), "--no-webui", "--jinja"] : ["--host", "127.0.0.1", "--port", String(PORT)];
  const srv = spawn(c.exe, [...c.args, ...extra], { stdio: ["ignore", "pipe", "pipe"], cwd: c.cwd ?? dirname(c.exe), env: { ...process.env, ...(c.env ?? {}) }, windowsHide: true });
  srv.stdout.pipe(log); srv.stderr.pipe(log);
  let salio = null; srv.on("exit", (code) => (salio = code ?? -1));
  const t0 = Date.now();
  let listo = false;
  while (Date.now() - t0 < 600000 && salio === null) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) { const j = await r.json().catch(() => ({})); if (!j.status || j.status === "ok") { listo = true; break; } } } catch {}
    await sleep(500);
  }
  const rec = { cuando: new Date().toISOString(), etiqueta: c.etiqueta, modelo: c.modelo, motor: c.motor, args: c.args.join(" "), arranque: +((Date.now() - t0) / 1000).toFixed(1), reservaAntes: libre0, gpuAntes: gpu0, pruebas: [] };
  const con = (nombre, r) => { rec.pruebas.push({ nombre, ...r }); if (r.error) console.log(`  ERROR ${nombre}: ${r.error}`); return r; };
  let ram = Infinity; const vigia = setInterval(() => (ram = Math.min(ram, os.freemem() / 2 ** 30)), 500);
  try {
    if (!listo) throw new Error(`no arrancó (salida ${salio})`);
    con("calentar", await pide(c, [{ role: "user", content: "Di hola en una frase." }], 24, false));
    rec.gpuCargado = gpuGB();
    for (const m of [false, true]) for (const [k, p] of Object.entries(CORTAS)) con(`${k}-${m ? "m" : "0"}`, await pide(c, [{ role: "user", content: p }], 400, m));
    con("editar", await pide(c, [{ role: "user", content: "Renombra el parámetro `tasa` a `impuesto` en todas las funciones y devuelve el archivo completo, sin explicación:\n\n```ts\n" + funciones(8, 3) + "\n```" }], 900, false));
    if (!rapido) {
      const largos = c.contexto >= 65536 ? [300, 1100] : [300, 750];
      for (const n of largos) { const r = con(`largo${n}`, await pide(c, [{ role: "user", content: textoLargo(n, 100 + n) }], 260, true)); rec.pruebas.at(-1).claves = r.claves = r.claves ?? 0; }
    }
    // Conversación de agente: sistema ~5K y 6 turnos; cada turno agrega lo que «devolvió la herramienta».
    const conv = [{ role: "system", content: "Eres un agente que trabaja en el repositorio de una tienda. Responde siempre en español y con detalle. Estas son las notas del proyecto:\n\n" + entradas(140, 77).join("\n") }];
    const t1 = Date.now();
    for (let i = 0; i < 6; i++) {
      conv.push({ role: "user", content: i % 2 === 0
        ? `Resultado de leer el registro ${i}:\n\n${entradas(70, 200 + i * 13).join("\n")}\n\nAnaliza en unas 200 palabras qué pasó y qué revisarías después.`
        : `Resultado de leer src/calculos${i}.ts:\n\n\`\`\`ts\n${funciones(16, i)}\n\`\`\`\n\nReescribe las tres primeras funciones con \`reduce\` y nombres claros. Solo el código.` });
      const r = con(`agente-${i}`, await pide(c, conv, 260, true));
      conv.push({ role: "assistant", content: r.texto || "(sin respuesta)" });
      if (r.error) break;
    }
    rec.agente = +((Date.now() - t1) / 1000).toFixed(1);
  } catch (e) { rec.error = String(e).slice(0, 400); }
  rec.gpuFinal = gpuGB(); rec.reservaCargado = reserva(); clearInterval(vigia); rec.ramMin = +ram.toFixed(1);
  if (salio !== null) rec.salio = salio;
  spawnSync("taskkill", ["/T", "/F", "/PID", String(srv.pid)], { windowsHide: true });
  await sleep(4000);
  appendFileSync(OUT, JSON.stringify(rec) + "\n");
  const de = (re) => rec.pruebas.filter((p) => re.test(p.nombre) && !p.error);
  const ag = de(/^agente/);
  console.log(`  arranque ${rec.arranque} s · GPU ${(rec.gpuCargado - gpu0).toFixed(1)} → ${(rec.gpuFinal - gpu0).toFixed(1)} GB · reserva ${libre0} → ${rec.reservaCargado} GB · RAM mín ${rec.ramMin} GB${rec.error ? " · ERROR " + rec.error : ""}`);
  console.log(`  escribe: temp0 ${media(de(/^(codigo|prosa|refactor|lista)-0$/).map((p) => p.tg))} [${de(/^(codigo|prosa|refactor|lista)-0$/).map((p) => p.tg?.toFixed(0)).join(" ")}] · muestreo ${media(de(/^(codigo|prosa|refactor|lista)-m$/).map((p) => p.tg))} [${de(/^(codigo|prosa|refactor|lista)-m$/).map((p) => p.tg?.toFixed(0)).join(" ")}] · editar ${de(/^editar/)[0]?.tg?.toFixed(0)}`);
  for (const p of de(/^largo/)) console.log(`  ${p.nombre}: ${p.entrada} tokens · lee ${p.pp?.toFixed(0) ?? "?"} (cliente ${(p.entrada / p.ttft).toFixed(0)}) · escribe ${p.tg?.toFixed(1)} · claves ${p.claves}/3`);
  if (ag.length) console.log(`  agente: ${rec.agente} s · ${ag.map((p) => `${p.s.toFixed(1)}s(${p.entrada}/${p.cache ?? "?"}c, ${p.gen}t, ttft ${p.ttft?.toFixed(1)}, ${p.tg?.toFixed(0)})`).join(" ")}`);
}

const configs = JSON.parse(readFileSync(archivo, "utf8"));
const quiero = lista && !lista.startsWith("--") ? lista.split(",") : configs.map((c) => c.etiqueta);
for (const e of quiero) { const c = configs.find((x) => x.etiqueta === e); if (!c) { console.log("no existe", e); continue; } await corre(c); }
process.exit(0);
