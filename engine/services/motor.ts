/**
 * Repartidor de modelos locales: un puerto fijo para Pi y, detrás, el motor de cada modelo (Splash en Mac, Strata
 * en Windows, o llama.cpp con todos los que corren en él). Uno encendido a la vez. Lo arranca y lo apaga Rust
 * (src-tauri/src/local.rs) en lugar del router de llama.cpp, y contesta lo mismo que él:
 *
 *   GET  /health                    → {status: "ok"}
 *   GET  /models[?reload=1]         → {data: [{id, status: {value, failed}}]}   (`reload`: relee la configuración)
 *   POST /models/unload {model}     → apaga el motor que lo tiene
 *   *    /v1/…  {model, …}          → enciende su motor si hace falta y le pasa la petición tal cual
 *
 *   PILAS_MOTOR_CONFIG=<json> PILAS_MOTOR_PORT=<puerto> PILAS_MOTOR_KEY=<llave> node engine/services/motor.ts
 *
 * No sabe qué motor es: la configuración trae el comando de cada uno («{puerto}» es el que le toca y «{llave}»,
 * la de Pilas, que así no queda escrita en ese archivo) y qué modelo va en cuál. Solo escucha en 127.0.0.1 y pide la llave. Termina cuando se cierra su stdin (Pilas murió).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as tcp, type AddressInfo } from "node:net";

/** `pausa`: adónde pedirle que suelte la memoria sin olvidar lo que ya leyó (guarda eso en el disco). */
type Motor = { cmd: string[]; env?: Record<string, string>; varios?: boolean; pausa?: string };
type Config = { inactivoSeg: number; motores: Record<string, Motor>; modelos: Record<string, string> };

const key = process.env.PILAS_MOTOR_KEY ?? "";
const file = process.env.PILAS_MOTOR_CONFIG ?? "";
if (key.length < 16 || !file) {
  console.error("motor: faltan PILAS_MOTOR_KEY o PILAS_MOTOR_CONFIG");
  process.exit(2);
}
/** Muse tarda ~3.5 min la primera vez que se enciende (prepara sus piezas); después, segundos. */
const START_MS = Number(process.env.PILAS_MOTOR_START_MS ?? 10 * 60_000);
const MAX_BODY = 256 * 1024 * 1024; // imágenes en base64
const log = (s: string) => console.error(`[repartidor] ${s}`);

const read = (): Config => JSON.parse(readFileSync(file, "utf8"));
let config = read();

class Running {
  name: string;
  spec: string;
  port = 0;
  child: ChildProcess | null = null;
  state: "loading" | "loaded" | "dead" = "loading";
  ready: Promise<void>;
  /** Peticiones en curso: mientras haya, no se apaga para encender otro. */
  busy = 0;
  used = Date.now();
  /** Encendido, pero soltó la memoria: el siguiente pedido lo retoma en segundos. */
  paused = false;
  private free: (() => void)[] = [];

  constructor(name: string, motor: Motor) {
    this.name = name;
    this.spec = JSON.stringify(motor);
    this.ready = this.start(motor);
    this.ready.catch(() => {});
  }

  private async start(motor: Motor) {
    this.port = await freePort();
    if (this.state === "dead") throw new Error("se apagó antes de encender");
    const fill = (a: string) => a.replaceAll("{puerto}", String(this.port)).replaceAll("{llave}", key);
    const [cmd, ...args] = motor.cmd.map(fill);
    const env = Object.fromEntries(Object.entries(motor.env ?? {}).map(([k, v]) => [k, fill(v)]));
    const t0 = Date.now();
    // Mismo grupo de procesos que el repartidor: si Pilas lo mata, se va todo con él.
    const child = spawn(cmd, args, { env: { ...process.env, PILAS_MOTOR_KEY: undefined, ...env }, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
    this.child = child;
    let ended = "";
    child.on("error", (e) => (ended = e.message));
    child.on("exit", (code, signal) => {
      ended ||= `terminó solo (${signal ?? `código ${code}`})`;
      if (this.state === "loaded") log(`${this.name}: ${ended}`);
      this.state = "dead";
      if (current === this) current = null;
    });
    for (;;) {
      if (ended) throw new Error(ended);
      if (await healthy(this.port)) break;
      if (Date.now() - t0 > START_MS) {
        void this.stop();
        throw new Error(`no terminó de encender en ${Math.round(START_MS / 1000)} s`);
      }
      await sleep(250);
    }
    this.state = "loaded";
    log(`${this.name} listo en ${((Date.now() - t0) / 1000).toFixed(1)} s (puerto ${this.port})`);
  }

  begin() {
    this.busy++;
    this.paused = false;
  }
  end() {
    this.busy--;
    this.used = Date.now();
    if (this.busy === 0) for (const f of this.free.splice(0)) f();
  }
  /** Cuando ya nadie lo use. */
  idle(): Promise<void> {
    return this.busy === 0 ? Promise.resolve() : new Promise((r) => this.free.push(r));
  }

  async pause(path: string) {
    try {
      const r = await fetch(`http://127.0.0.1:${this.port}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error(`contestó ${r.status}`);
      this.paused = this.busy === 0;
      log(`${this.name} sin uso: en pausa, suelta la memoria`);
    } catch (e) {
      log(`${this.name} no pudo ponerse en pausa (${(e as Error).message}): lo apago`);
      if (this.busy === 0) await this.stop();
    }
  }

  stop(): Promise<void> {
    const child = this.child;
    this.state = "dead";
    if (current === this) current = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return (dying = process.platform === "win32" ? killTree(child.pid!) : quit(child));
  }
}

let current: Running | null = null;
/** El que se está apagando: el siguiente espera a que suelte la memoria. */
let dying: Promise<void> = Promise.resolve();
/** El último modelo que no pudo encender, para que Equipo › Modelos lo diga. */
let failed: string | null = null;
/** Encender y apagar van en fila: dos peticiones a la vez no prenden dos motores. */
let turn: Promise<unknown> = Promise.resolve();
function inTurn<T>(f: () => Promise<T>): Promise<T> {
  const p = turn.then(f, f);
  turn = p.catch(() => {});
  return p;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((ok, no) => {
    const s = tcp();
    s.once("error", no);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => ok(port));
    });
  });
}

function healthy(port: number): Promise<boolean> {
  return new Promise((ok) => {
    const r = request({ host: "127.0.0.1", port, path: "/health", timeout: 2000 }, (res) => {
      res.resume();
      ok(res.statusCode === 200);
    });
    r.on("timeout", () => r.destroy());
    r.on("error", () => ok(false));
    r.end();
  });
}

async function quit(child: ChildProcess) {
  const gone = new Promise<void>((r) => child.once("exit", () => r()));
  const tree = [child.pid!, ...descendants(child.pid!)]; // un motor puede dejar procesos propios si se le corta de golpe
  child.kill("SIGTERM");
  await Promise.race([gone, sleep(20_000)]);
  // El que se corta de golpe tarda un momento en irse y devolver su memoria: se le espera, como en Windows.
  let left = tree.filter((pid) => signal(pid, "SIGKILL"));
  const t0 = Date.now();
  while (left.length && Date.now() - t0 < 10_000) {
    await sleep(50);
    left = left.filter((pid) => signal(pid, 0));
  }
}

/** Le manda una señal (0: solo pregunta si sigue ahí). Falso si ya no está. */
function signal(pid: number, what: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(pid, what);
  } catch {
    return false;
  }
}

/**
 * Windows no tiene SIGTERM: el motor y los procesos que abrió se cierran juntos, de golpe. Espera a que se vaya
 * hasta el último: el modelo lo tiene uno de los que abrió, y encender otro antes de que suelte la memoria deja al
 * equipo sin ella. Se mira en la lista de procesos porque `process.kill(pid, 0)` da por muerto a uno que todavía la
 * está devolviendo (medido con uno de 40 GB: 0.1 s contra 2.1 s).
 */
async function killTree(pid: number) {
  const said = await output("taskkill", ["/T", "/F", "/PID", String(pid)]);
  // Dice una línea por proceso; el primer PID de cada una es el que cerró, en cualquier idioma.
  const tree = new Set([pid, ...said.split("\n").map((l) => Number(/PID (\d+)/.exec(l)?.[1])).filter(Boolean)]);
  const left = async () => (await output("tasklist", ["/NH", "/FO", "CSV"])).split("\n").some((l) => tree.has(Number(l.split('","')[1])));
  const t0 = Date.now();
  while ((await left()) && Date.now() - t0 < 20_000) await sleep(100);
}

function output(cmd: string, args: string[]): Promise<string> {
  return new Promise((ok) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let s = "";
    p.stdout.on("data", (d) => (s += d));
    p.on("error", () => ok(s));
    p.on("close", () => ok(s));
  });
}

function descendants(pid: number): number[] {
  const out = spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" }).stdout ?? "";
  const kids = new Map<number, number[]>();
  for (const l of out.split("\n")) {
    const [p, pp] = l.trim().split(/\s+/).map(Number);
    if (p) kids.set(pp, [...(kids.get(pp) ?? []), p]);
  }
  const all: number[] = [];
  const walk = (p: number) => {
    for (const k of kids.get(p) ?? []) {
      all.push(k);
      walk(k);
    }
  };
  walk(pid);
  return all;
}

/** El motor de `model`, encendido y apartado para una petición (`end()` al terminar). */
async function take(model: string): Promise<Running> {
  const name = config.modelos[model];
  if (!name) throw Object.assign(new Error(`${model} no está dado de alta en Pilas`), { status: 404 });
  const r = await inTurn(async () => {
    const motor = config.motores[name];
    if (current && (current.name !== name || current.spec !== JSON.stringify(motor))) {
      await current.idle();
      if (current) {
        log(`${current.name} sale de la memoria para usar ${name}`);
        await current.stop();
      }
    }
    if (!current) await dying;
    current ??= new Running(name, motor);
    current.begin();
    return current;
  });
  try {
    await r.ready;
    failed = null;
    return r;
  } catch (e) {
    r.end();
    if (current === r) current = null;
    failed = model;
    throw Object.assign(new Error(`${name} no pudo encender: ${(e as Error).message}`), { status: 503 });
  }
}

function reply(res: ServerResponse, status: number, body: unknown) {
  if (res.headersSent) return void res.destroy();
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
}
const fail = (res: ServerResponse, status: number, message: string) => reply(res, status, { error: { message, type: "pilas_motor", code: status } });

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error("petición demasiado grande"), { status: 413 });
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Pasa la petición y va entregando la respuesta conforme llega. Si quien pidió se va, el motor deja de escribir. */
function pass(r: Running, req: IncomingMessage, data: Buffer, res: ServerResponse): Promise<void> {
  return new Promise((done) => {
    const headers = { ...req.headers, host: `127.0.0.1:${r.port}`, "content-length": String(data.length) };
    delete headers["transfer-encoding"];
    const up = request({ host: "127.0.0.1", port: r.port, path: req.url, method: req.method, headers }, (from) => {
      res.writeHead(from.statusCode ?? 502, from.headers);
      res.flushHeaders();
      from.pipe(res);
      from.on("error", () => res.destroy());
    });
    up.on("error", (e) => (res.destroyed ? undefined : fail(res, 502, `el motor cortó la respuesta: ${e.message}`)));
    res.on("close", () => {
      up.destroy();
      done();
    });
    up.end(data);
  });
}

async function models() {
  const r = current;
  // llama.cpp atiende a varios: él sabe cuál tiene cargado.
  const inside = new Map<string, unknown>();
  if (r?.state === "loaded" && config.motores[r.name]?.varios) {
    try {
      const v = (await (await fetch(`http://127.0.0.1:${r.port}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(1500) })).json()) as { data?: { id: string; status?: unknown }[] };
      for (const m of v.data ?? []) if (m.status) inside.set(m.id, m.status);
    } catch {
      /* ocupado: se ve en la siguiente vuelta */
    }
  }
  return Object.entries(config.modelos).map(([id, name]) => ({
    id,
    object: "model",
    status: inside.get(id) ?? { value: r?.name === name && !config.motores[name]?.varios && r.state !== "dead" ? (r.paused ? "sleeping" : r.state) : "unloaded", failed: failed === id },
  }));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/health") return reply(res, 200, { status: "ok" });
  if (req.headers.authorization !== `Bearer ${key}`) return fail(res, 401, "sin autorización");
  try {
    if (req.method === "GET" && (url.pathname === "/models" || url.pathname === "/v1/models")) {
      if (url.searchParams.has("reload")) {
        config = read();
        const r = current;
        const stays = r && JSON.stringify(config.motores[r.name]) === r.spec;
        if (r && !stays && r.busy === 0) await inTurn(() => r.stop());
        // Los ajustes de los modelos de llama.cpp van en su propio archivo: que lo relea él.
        else if (r?.state === "loaded" && config.motores[r.name]?.varios)
          await fetch(`http://127.0.0.1:${r.port}/models?reload=1`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(5000) }).catch(() => undefined);
      }
      return reply(res, 200, { object: "list", data: await models() });
    }
    if (req.method === "POST" && url.pathname === "/models/unload") {
      const { model } = JSON.parse((await body(req)).toString("utf8") || "{}") as { model?: string };
      const r = current;
      if (r && (!model || config.modelos[model] === r.name)) await r.stop();
      return reply(res, 200, { success: true });
    }
    if (url.pathname.startsWith("/v1/")) {
      const data = await body(req);
      const model = (JSON.parse(data.toString("utf8") || "{}") as { model?: string }).model ?? "";
      const r = await take(model);
      try {
        // Se fue mientras encendía: no hay a quién contestarle.
        if (!res.destroyed) await pass(r, req, data, res);
      } finally {
        r.end();
      }
      return;
    }
    return fail(res, 404, "no existe");
  } catch (e) {
    return fail(res, (e as { status?: number }).status ?? 500, (e as Error).message);
  }
});
// Encender y leer una conversación larga puede tardar minutos: sin topes propios.
server.requestTimeout = 0;
server.timeout = 0;
server.on("error", (e) => {
  console.error(`motor: ${e.message}`);
  process.exit(1);
});
server.listen(Number(process.env.PILAS_MOTOR_PORT ?? 0) || 0, "127.0.0.1", () => {
  process.stdout.write(`${JSON.stringify({ port: (server.address() as AddressInfo).port })}\n`);
});

// Sin uso un rato: sale de la memoria. Si sabe ponerse en pausa, retoma en segundos; si no, se apaga y el
// siguiente pedido lo enciende y vuelve a leer la conversación completa.
setInterval(() => {
  const r = current;
  if (r?.state === "loaded" && !r.paused && r.busy === 0 && Date.now() - r.used > config.inactivoSeg * 1000) {
    const { pausa } = config.motores[r.name] ?? {};
    if (pausa) return void r.pause(pausa);
    log(`${r.name} sin uso: sale de la memoria`);
    void r.stop();
  }
}, Math.min(15_000, config.inactivoSeg * 250)).unref();

let leaving = false;
async function leave() {
  if (leaving) return;
  leaving = true;
  server.close();
  void current?.stop();
  await Promise.race([dying, sleep(22_000)]);
  process.exit(0);
}
process.on("SIGTERM", () => void leave());
process.on("SIGINT", () => void leave());
process.stdin.on("end", () => void leave());
process.stdin.on("error", () => void leave());
process.stdin.resume();
