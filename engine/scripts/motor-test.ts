/**
 * Prueba sin modelos del repartidor (engine/services/motor.ts) con motores falsos.
 *   node engine/scripts/motor-test.ts
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WIN = process.platform === "win32";
const dir = mkdtempSync(join(tmpdir(), "pilas-motor-"));
const KEY = "llave-de-prueba-0123456789";
const events = join(dir, "eventos.txt");
writeFileSync(events, "");
const seen = () => readFileSync(events, "utf8").trim().split("\n").filter(Boolean);
const pids = join(dir, "procesos.txt");
writeFileSync(pids, "");
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
/** El último proceso que abrió ese motor. */
const last = (name: string) => Number(readFileSync(pids, "utf8").trim().split("\n").findLast((l) => l.startsWith(`${name} `))?.split(" ")[1]);
/** Que se haya apagado: lo anota él, salvo en Windows, que lo cierra de golpe. */
function off(name: string, why?: string) {
  assert.ok(last(name) && !alive(last(name)), why ?? `${name} sigue encendido`);
  if (!WIN) assert.equal(seen().at(-1), `${name} apaga`, why);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, f: () => boolean | Promise<boolean>, ms = 8000) {
  const t = Date.now();
  while (!(await f())) {
    if (Date.now() - t > ms) throw new Error(`no pasó: ${what}\n${seen().join("\n")}`);
    await sleep(25);
  }
}

// Un motor falso: tarda en encender y en apagarse, contesta por partes y anota lo que le pasa, también si al
// encender todavía está otro. «familia» abre un proceso propio, como el router de llama.cpp o Strata.
const fake = join(dir, "falso.mjs");
writeFileSync(
  fake,
  `import { createServer } from "node:http";
import { appendFileSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
const [name, port, wait] = process.argv.slice(2);
const say = (s) => appendFileSync(${JSON.stringify(events)}, name + " " + s + "\\n");
const alive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
for (const l of readFileSync(${JSON.stringify(pids)}, "utf8").split("\\n").filter(Boolean)) {
  const pid = Number(l.split(" ")[1]);
  if (pid !== process.pid && alive(pid)) say("junto a " + l); // Windows repite los números: el suyo pudo ser de uno que ya salió
}
const note = (who, pid) => appendFileSync(${JSON.stringify(pids)}, who + " " + pid + "\\n");
note(name, process.pid);
say("enciende");
if (name === "roto") process.exit(3);
if (name === "familia") note("hijo", spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true, detached: true }).pid); // suelto: Node en Windows se los lleva consigo; llama.cpp no
process.on("SIGTERM", () => setTimeout(() => { say("apaga"); process.exit(0); }, 200));
setTimeout(() => createServer(async (q, r) => {
  if (q.url === "/health") return r.end("{}");
  if (q.headers.authorization !== "Bearer " + process.env.LLAVE) { r.statusCode = 401; return r.end(); }
  if (q.url === "/suelta") { say("pausa"); return r.end("{}"); }
  if (q.url === "/models?reload=1") { say("relee"); return r.end("{}"); }
  if (q.url === "/models") return r.end(JSON.stringify({ data: [{ id: "x", status: { value: "loaded" } }, { id: "y", status: { value: "unloaded" } }] }));
  let b = ""; for await (const c of q) b += c;
  const { parts = 2, pause = 5 } = JSON.parse(b);
  r.writeHead(200, { "content-type": "text/event-stream" });
  let gone = false; r.on("close", () => { if (!r.writableEnded) { gone = true; say("cancelada"); } });
  for (let i = 0; i < parts && !gone; i++) { r.write("data: " + name + i + "\\n\\n"); await new Promise((f) => setTimeout(f, pause)); }
  if (!gone) { r.end("data: [DONE]\\n\\n"); say("contesta"); }
}).listen(Number(port), "127.0.0.1"), Number(wait));
`,
);
const motor = (name: string, wait = 150, extra = {}) => ({ cmd: [process.execPath, fake, name, "{puerto}", String(wait)], env: { LLAVE: "{llave}" }, ...extra });
const cfg = join(dir, "config.json");
const base = { inactivoSeg: 600, motores: { a: motor("a"), b: motor("b"), roto: motor("roto"), familia: motor("familia"), llama: motor("llama", 50, { varios: true }) }, modelos: { a: "a", b: "b", roto: "roto", familia: "familia", x: "llama", y: "llama" } };
writeFileSync(cfg, JSON.stringify(base));

function launch(): Promise<{ child: ChildProcess; url: string }> {
  const child = spawn(process.execPath, [join(import.meta.dirname, "..", "services", "motor.ts")], { env: { ...process.env, PILAS_MOTOR_CONFIG: cfg, PILAS_MOTOR_KEY: KEY, PILAS_MOTOR_PORT: "0" }, stdio: ["pipe", "pipe", "ignore"] });
  return new Promise((ok, no) => {
    child.once("exit", (c) => no(new Error(`terminó con ${c}`)));
    child.stdout!.once("data", (d) => ok({ child, url: `http://127.0.0.1:${JSON.parse(String(d)).port}` }));
  });
}

const { child, url } = await launch();
const auth = { authorization: `Bearer ${KEY}` };
const ask = (model: string, more = {}, init: RequestInit = {}) => fetch(`${url}/v1/chat/completions`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ model, ...more }), ...init });
type Row = { id: string; status: { value: string; failed: boolean } };
const list = async (q = "") => Object.fromEntries(((await (await fetch(`${url}/models${q}`, { headers: auth })).json()) as { data: Row[] }).data.map((m) => [m.id, m.status]));
let n = 0;
async function caso(nombre: string, f: () => Promise<void>) {
  try {
    await f();
    n++;
  } catch (e) {
    console.error(`✗ ${nombre}`);
    child.kill("SIGKILL");
    throw e;
  }
}

await caso("pide la llave y conoce solo los modelos dados de alta", async () => {
  assert.equal((await fetch(`${url}/models`)).status, 401);
  assert.equal((await fetch(`${url}/health`)).status, 200);
  assert.equal((await ask("otro")).status, 404);
  assert.deepEqual(seen(), [], "preguntar no enciende nada");
});

await caso("enciende al primer pedido, una sola vez, y entrega por partes", async () => {
  const two = [ask("a"), ask("a")];
  await until("cargando", async () => (await list()).a.value === "loading");
  for (const r of await Promise.all(two)) assert.match(await r.text(), /data: a0\n\ndata: a1\n\ndata: \[DONE\]/);
  assert.equal(seen().filter((s) => s === "a enciende").length, 1);
  assert.equal((await list()).a.value, "loaded");
  // La primera parte llega antes de que termine.
  const r = await ask("a", { parts: 3, pause: 300 });
  const t = Date.now();
  await r.body!.getReader().read();
  assert.ok(Date.now() - t < 250, "no espera a tener toda la respuesta");
});

await caso("otro modelo: el anterior termina lo suyo y sale primero", async () => {
  await until("libre", () => seen().at(-1) !== undefined);
  const long = ask("a", { parts: 6, pause: 60 });
  await (await long).body!.getReader().read();
  const other = await (await ask("b")).text();
  assert.match(other, /b0/);
  const s = seen();
  assert.ok(s.lastIndexOf("a contesta") < s.indexOf("b enciende") && (WIN || s.lastIndexOf("a apaga") < s.indexOf("b enciende")), s.join(" · "));
  assert.deepEqual([(await list()).a.value, (await list()).b.value], ["unloaded", "loaded"]);
});

await caso("si quien pidió se va, el motor deja de escribir", async () => {
  const stop = new AbortController();
  const r = await ask("b", { parts: 100, pause: 30 }, { signal: stop.signal });
  await r.body!.getReader().read();
  stop.abort();
  await until("cancelada", () => seen().includes("b cancelada"));
});

const unload = async (model: string) => assert.equal((await fetch(`${url}/models/unload`, { method: "POST", headers: auth, body: JSON.stringify({ model }) })).status, 200);
await caso("liberar memoria lo apaga y el siguiente pedido lo vuelve a encender", async () => {
  await unload("b");
  off("b");
  assert.equal((await list()).b.value, "unloaded");
  await (await ask("b")).text();
  assert.equal(seen().filter((s) => s === "b enciende").length, 2);
});

await caso("un pedido que llega mientras otro se apaga espera a que suelte la memoria", async () => {
  const bye = unload("b");
  await until("apagándose", async () => (await list()).b.value === "unloaded");
  assert.match(await (await ask("a")).text(), /a1/);
  await bye;
});

await caso("con el motor se van los procesos que abrió", async () => {
  assert.match(await (await ask("familia")).text(), /familia1/);
  assert.ok(alive(last("hijo")));
  await unload("familia");
  off("familia");
  assert.ok(!alive(last("hijo")), "quedó el proceso que abrió");
});

await caso("uno que no enciende se dice, y no estorba a los demás", async () => {
  const r = await ask("roto");
  assert.equal(r.status, 503);
  assert.match(await r.text(), /no pudo encender: terminó solo \(código 3\)/);
  assert.equal((await list()).roto.failed, true);
  assert.match(await (await ask("a")).text(), /a1/);
});

await caso("llama.cpp atiende a varios y dice cuál tiene cargado", async () => {
  assert.match(await (await ask("y")).text(), /llama0/);
  await (await ask("x")).text();
  assert.equal(seen().filter((s) => s === "llama enciende").length, 1, "cambiar entre los suyos no lo reinicia");
  const l = await list();
  assert.deepEqual([l.x.value, l.y.value, l.a.value], ["loaded", "unloaded", "unloaded"]);
  await list("?reload=1");
  assert.equal(seen().at(-1), "llama relee", "los ajustes de sus modelos los relee él, sin reiniciarse");
  assert.ok(!readFileSync(cfg, "utf8").includes(KEY), "la llave no va en la configuración");
});

await caso("al cambiar su configuración se reinicia con la nueva", async () => {
  await (await ask("a")).text();
  const before = seen().filter((s) => s === "a enciende").length;
  await list("?reload=1");
  assert.equal((await list()).a.value, "loaded", "sin cambios, se queda");
  writeFileSync(cfg, JSON.stringify({ ...base, inactivoSeg: 1, motores: { ...base.motores, a: motor("a", 10) } }));
  assert.equal((await list("?reload=1")).a.value, "unloaded");
  await (await ask("a")).text();
  assert.equal(seen().filter((s) => s === "a enciende").length, before + 1);
});

await caso("sin uso, sale de la memoria", async () => {
  // El reloj se fija al arrancar; con 600 s revisa cada 15 s.
  await until("apagado por inactivo", async () => !alive(last("a")), 20_000);
  assert.equal((await list()).a.value, "unloaded");
  off("a");
});

await caso("si sabe ponerse en pausa, suelta la memoria sin apagarse y retoma al pedirle", async () => {
  writeFileSync(cfg, JSON.stringify({ ...base, inactivoSeg: 1, motores: { ...base.motores, a: motor("a", 10, { pausa: "/suelta" }), b: motor("b", 10, { pausa: "/no-existe" }) } }));
  await list("?reload=1");
  await (await ask("a")).text();
  const on = seen().filter((s) => s === "a enciende").length;
  await until("en pausa", async () => (await list()).a.value === "sleeping", 20_000);
  assert.equal(seen().at(-1), "a pausa");
  assert.match(await (await ask("a")).text(), /a1/);
  assert.equal((await list()).a.value, "loaded");
  assert.equal(seen().filter((s) => s === "a enciende").length, on, "no se volvió a encender");
  await until("otra pausa", async () => (await list()).a.value === "sleeping", 20_000);
  await unload("a");
  off("a", "liberar memoria sí lo apaga");
  assert.equal((await list()).a.value, "unloaded");
});

await caso("si Pilas muere, no deja nada encendido", async () => {
  await (await ask("b")).text();
  const gone = new Promise((r) => child.once("exit", r));
  child.stdin!.end();
  await gone;
  off("b");
});

assert.deepEqual(seen().filter((s) => s.includes("junto a")), [], "nunca dos encendidos a la vez");

rmSync(dir, { recursive: true, force: true });
assert.ok(!existsSync(dir));
console.log(`ok: ${n} casos`);
