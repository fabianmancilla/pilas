// Los ayudantes (engine/helpers/) entregan completa su respuesta aunque no quepa en la tubería: en macOS y Windows,
// salir con process.exit() a secas la corta (en macOS, a los 64 KB) y la ventana se queda vacía.
// Con una memoria grande de mentira y un lector que tarda en empezar a leer. Sin modelo ni red.
//   node engine/scripts/ayudantes-test.ts
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryStore } from "../lib/memory-store.ts";
import { fakeEmbedder } from "./fixtures/fake-embedder.ts";

let failed = 0;
const check = (ok: unknown, what: string, extra?: unknown) => {
  console.log(`${ok ? "OK   " : "FALLA"} ${what}${ok || extra === undefined ? "" : `  → ${JSON.stringify(extra).slice(0, 400)}`}`);
  if (!ok) failed++;
};

const helpers = fileURLToPath(new URL("../helpers/", import.meta.url));
const dir = realpathSync(mkdtempSync(join(tmpdir(), "pilas-ayudantes-")));
const NOTES = 300;

/** Lo que recibe la ventana, si empieza a leer tarde. */
function ask(input: unknown): Promise<{ code: number | null; text: string }> {
  return new Promise((ok) => {
    const p = spawn(process.execPath, [join(helpers, "memory.ts")], { env: { ...process.env, PI_CODING_AGENT_DIR: dir }, stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    p.on("close", (code) => ok({ code, text: Buffer.concat(chunks).toString("utf8") }));
    p.stdin.end(JSON.stringify(input));
    p.stdout.on("data", (d) => chunks.push(d));
    p.stdout.pause();
    setTimeout(() => p.stdout.resume(), 1500);
  });
}

try {
  mkdirSync(join(dir, "memory"), { recursive: true });
  const store = new MemoryStore(join(dir, "memory", "memory.db"), fakeEmbedder());
  for (let i = 0; i < NOTES; i++) await store.save({ text: `Nota ${i}: ${`dato${i} `.repeat(60)}`, kind: "fact", scope: "project", project: `/p${i % 5}`, source: null, origin: "retro", force: true } as any);
  store.db.close();

  const r = await ask({ op: "overview" });
  let notes = -1;
  try {
    notes = JSON.parse(r.text).notes.length;
  } catch {
    /* cortada */
  }
  check(r.text.length > 200_000 && notes === NOTES && r.code === 0, "una memoria grande llega completa a la ventana", { letras: r.text.length, notas: notes, salida: r.code });
  const bad = await ask({ op: "no-existe" });
  check(bad.code === 1 && /operación desconocida/.test(JSON.parse(bad.text).error), "un error también llega, con salida 1", bad);

  const raw = readdirSync(helpers).filter((f) => f.endsWith(".ts") && /process\.exit\(/.test(readFileSync(join(helpers, f), "utf8")));
  check(raw.length === 0, "ningún ayudante sale sin esperar (lib/helper-exit.ts)", raw);
} catch (e) {
  check(false, `excepción: ${e instanceof Error ? e.stack : e}`);
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failed ? `\n${failed} FALLA(S)` : "\ntodo bien");
process.exit(failed ? 1 : 0);
