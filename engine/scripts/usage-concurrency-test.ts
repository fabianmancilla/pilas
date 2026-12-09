// Escrituras concurrentes de `skills/.usage.json` (F2.10): N procesos marcan usos a la vez mientras
// otro lee sin parar. Uso: node engine/scripts/usage-concurrency-test.ts [procesos] [usosPorProceso]
// Verifica: no se pierde ningún uso, el lector nunca ve el archivo a medias y no quedan temporales
// ni candados.
import { fork } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkillStore } from "../lib/skills-store.ts";

const [, , mode, dirArg, countArg] = process.argv;

if (mode === "--escritor") {
  const store = new SkillStore(dirArg);
  const n = Number(countArg);
  for (let i = 0; i < n; i++) store.markUsed(i % 2 ? "deploy-tauri" : "pilas-dev");
  process.exit(0);
}

if (mode === "--lector") {
  const file = join(dirArg, ".usage.json");
  let reads = 0;
  let broken = 0;
  const until = Date.now() + Number(countArg);
  while (Date.now() < until) {
    try {
      JSON.parse(readFileSync(file, "utf8"));
      reads++;
    } catch (e: any) {
      if (e?.code !== "ENOENT" && e?.code !== "EPERM" && e?.code !== "EBUSY") broken++;
    }
  }
  process.stdout.write(JSON.stringify({ reads, broken }));
  process.exit(0);
}

const procs = Number(process.argv[2] ?? 6);
const each = Number(process.argv[3] ?? 60);
const dir = join(tmpdir(), `pilas-usage-${process.pid}`);
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const self = new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

const t0 = Date.now();
const reader = fork(self, ["--lector", dir, "4000"], { stdio: ["ignore", "pipe", "inherit", "ipc"] });
const readerDone = new Promise((ok) => reader.on("exit", ok));
let readerOut = "";
reader.stdout!.on("data", (d) => (readerOut += d));
const writers = Array.from({ length: procs }, () => fork(self, ["--escritor", dir, String(each)], { stdio: "inherit" }));
const codes = await Promise.all(writers.map((w) => new Promise<number | null>((ok) => w.on("exit", ok))));
const ms = Date.now() - t0;
await readerDone;

const usage = JSON.parse(readFileSync(join(dir, ".usage.json"), "utf8"));
const total = Object.values(usage).reduce((n: number, u: any) => n + u.uses, 0);
const leftovers = readdirSync(dir).filter((f) => f !== ".usage.json");
const r = JSON.parse(readerOut || "{}");
let failed = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "OK   " : "FALLA"} ${what}`);
  if (!ok) failed++;
};
check(codes.every((c) => c === 0), `${procs} escritores terminaron bien (${ms} ms, ${(ms / (procs * each)).toFixed(1)} ms por uso)`);
check(total === procs * each, `usos contados: ${total} de ${procs * each}`);
check(r.broken === 0, `el lector leyó ${r.reads} veces y lo vio a medias ${r.broken}`);
check(leftovers.length === 0, `sin temporales ni candados (${leftovers.join(", ") || "nada"})`);
rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FALLAS` : "\ntodo OK");
process.exit(failed ? 1 : 0);
