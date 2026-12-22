/**
 * La cola de los subagentes de Pilas que lanza Claude Code (engine/lib/pi-subagent.ts), con un Pi falso:
 *   node engine/scripts/pi-subagent-test.ts
 * Con 12 pedidos corren 10 y esperan 2 (sin proceso); al terminar uno entra el que llegó primero; uno en cola se
 * puede detener; detener la tarea también saca a los que esperan y no deja procesos vivos; y el rechazo por ritmo
 * de z.ai llega a Pilas.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PiSubagents, subagentSlots } from "../lib/pi-subagent.ts";
import { providerError, tooManyAtOnce } from "../lib/provider-error.ts";

const dir = mkdtempSync(join(tmpdir(), "pilas-cola-"));
const go = join(dir, "go");
const log = join(dir, "arranques.log");
mkdirSync(go);
process.env.FAKE_PI_GO = go;
process.env.FAKE_PI_LOG = log;
const fake = fileURLToPath(new URL("./fixtures/fake-pi-rpc.mjs", import.meta.url));

const until = async (what: string, ok: () => boolean) => {
  for (const t = Date.now(); !ok(); ) {
    if (Date.now() - t > 20_000) throw new Error(`no pasó: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};
/** Los que arrancaron: [tarea, pid]. */
const starts = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split(" ")) : []);
const started = () => starts().map(([task]) => task);
const living = () =>
  starts().filter(([, pid]) => {
    try {
      process.kill(Number(pid), 0);
      return true;
    } catch {
      return false;
    }
  });
const finish = (task: string) => writeFileSync(join(go, task), "");

try {
  // De fábrica, los mismos 10 que pi-subagents; `subagents.json` manda y lo dañado se ignora.
  assert.equal(subagentSlots(dir), 10);
  for (const [text, n] of [['{"maxConcurrent": 3}', 3], ['{"maxConcurrent": 0}', 10], ["{", 10], ['{"toolDescriptionMode":"compact"}', 10]] as const) {
    writeFileSync(join(dir, "subagents.json"), text);
    assert.equal(subagentSlots(dir), n, text);
  }

  const sent: any[] = [];
  const ended: string[] = [];
  const subs = new PiSubagents(
    { send: (o) => void sent.push(o), mode: () => "auto", agentDir: dir, cwd: dir, dir: () => join(dir, "tareas"), changed: () => undefined, ended: (v) => void ended.push(`${v.description}:${v.status}`) },
    [fake],
    [{ id: "zai/glm-5.4" }],
  );
  const view = (d: string) => subs.views().find((v) => v.description === d)!;
  const count = (s: string) => subs.views().filter((v) => v.status === s).length;
  const calls = Array.from({ length: 12 }, (_, i) => subs.run({ description: `s${i}`, task: `s${i}`, model: "zai/glm-5.4" }, new AbortController().signal));

  await until("arrancan los 10 primeros", () => started().length === 10);
  assert.deepEqual([count("running"), count("queued"), subs.live().length], [10, 2, 12]);
  assert.deepEqual([view("s10").status, view("s11").status], ["queued", "queued"]);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(started().length, 10, "los que esperan no abren proceso");

  // Termina uno: entra el que llegó primero, y su reloj empieza ahí.
  const waitedFrom = view("s10").startedAt;
  finish("s3");
  assert.match((await calls[3]).text, /^hecho s3/);
  await until("entra s10", () => started().includes("s10"));
  assert.deepEqual([view("s10").status, view("s11").status, count("running")], ["running", "queued", 10]);
  assert.ok(view("s10").startedAt > waitedFrom, "lo que esperó no cuenta como trabajo");

  // Uno nuevo no se adelanta al que ya esperaba; y uno en cola se detiene sin haber corrido.
  const late = subs.run({ description: "s12", task: "s12", model: "zai/glm-5.4" }, new AbortController().signal);
  assert.equal(subs.stop(view("s11").id), undefined);
  const r11 = await calls[11];
  assert.ok(r11.isError && /antes de empezar/.test(r11.text), r11.text);
  assert.equal(view("s11").status, "stopped");
  assert.equal(subs.stop(view("s11").id), "ya no está corriendo");
  finish("s0");
  await until("entra s12", () => started().includes("s12"));
  assert.ok(!started().includes("s11"), "el detenido nunca arrancó");

  // Claude cancela la llamada de uno que esperaba.
  const cancel = new AbortController();
  const gone = subs.run({ description: "s13", task: "s13", model: "zai/glm-5.4" }, cancel.signal);
  assert.equal(view("s13").status, "queued");
  cancel.abort();
  assert.match((await gone).text, /Se canceló la llamada/);

  // Detener la tarea: también los que esperan, y nadie entra en su lugar.
  const last = subs.run({ description: "s14", task: "s14", model: "zai/glm-5.4" }, new AbortController().signal);
  assert.equal(subs.stopAll("Detuviste la tarea."), 11);
  await Promise.all([...calls, late, last]);
  assert.equal(subs.live().length, 0);
  assert.ok(!started().includes("s14"));
  assert.equal(ended.length, 15, "cada uno queda en la conversación una vez");
  // Y ninguno sigue vivo por detrás: la llamada regresa un poco antes de que su proceso acabe de cerrarse.
  assert.equal(starts().length, 12);
  await until("mueren todos los procesos", () => living().length === 0);

  // El rechazo por ritmo llega a Pilas con el turno: con eso baja el cupo (src-tauri/src/broker.rs).
  const whys = sent.filter((o) => o.widgetKey === "pilas:turno").map((o) => JSON.parse(o.widgetLines[0]));
  assert.ok(whys.length >= 12 && whys.every((w) => w.why === "limite" && String(w.release).startsWith("L-")), JSON.stringify(whys[0]));

  // Qué es «vas muy rápido» y qué no: el 429 del plan agotado (visto en el historial) no baja el cupo.
  const err = (code: string, message = "x") => `429: ${JSON.stringify({ code, message })}`;
  assert.deepEqual(["1302", "1303", "1305"].map((c) => tooManyAtOnce(err(c))), [true, true, true]);
  assert.equal(tooManyAtOnce(err("1308", "Usage limit reached for 5 hour. Your limit will reset at 2026-12-17 13:02:03")), false);
  for (const other of [undefined, "", "Request was aborted", "terminated: read ECONNRESET", '500: {"code":"1302"}']) assert.equal(tooManyAtOnce(other), false, String(other));
  assert.equal(providerError(err("1302", "High concurrency")).status, 429);
  console.log("ok: cola de 10 para los subagentes que lanza Claude Code, y rechazos por ritmo");
} finally {
  // Windows tarda un momento en soltar la carpeta de un proceso que acaba de morir.
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
process.exit(0);
