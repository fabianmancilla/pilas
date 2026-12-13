// Prueba de engine/lib/process-tree.ts: cancelar a Claude Code mata TODO su árbol, no solo a `claude`.
//   node engine/scripts/process-tree-test.ts
// Con un Claude Code falso que lanza un nieto `sleep 60`, comprueba que el nieto muere en menos de 3 s:
// - en el mismo grupo que `claude` (lo normal) y en un grupo propio (como el Bash de Claude Code);
// - si el motor muere con SIGKILL (así cierra Pilas la conversación), por el vigía;
// - y que el vigía no mantiene vivo al motor ni se queda corriendo después.
// Solo macOS/Linux: en Windows lo cubren `taskkill /T /F` y el Job Object.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardPid, killTree, spawnTree } from "../lib/process-tree.ts";

if (process.platform === "win32") {
  console.log("omitida en Windows: ahí el árbol lo mata taskkill /T /F (sin cambios)");
  process.exit(0);
}

const [, , mode, dirArg] = process.argv;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Claude Code falso: lanza un nieto `sleep 60` (en el grupo de `claude`, o en uno propio) y anota su pid. */
function fakeClaude(dir: string, ownGroup: boolean): string {
  const file = join(dir, ownGroup ? "claude-grupo.mjs" : "claude.sh");
  writeFileSync(
    file,
    ownGroup
      ? `import { spawn } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nconst s = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });\nwriteFileSync(process.argv[2], String(s.pid));\nsetInterval(() => {}, 1000);\n`
      : `#!/bin/sh\nsleep 60 </dev/null >/dev/null 2>&1 &\necho $! > "$1"\nwait\n`,
  );
  return file;
}

function launch(dir: string, ownGroup: boolean): { c: ChildProcess; pidFile: string } {
  const pidFile = join(dir, `nieto-${Math.random().toString(36).slice(2)}`);
  const script = fakeClaude(dir, ownGroup);
  const [bin, args] = ownGroup ? [process.execPath, [script, pidFile]] : ["/bin/sh", [script, pidFile]];
  return { c: spawnTree(bin, args, { stdio: ["pipe", "pipe", "pipe"] }), pidFile };
}

async function readPid(file: string): Promise<number> {
  for (let i = 0; i < 100; i++) {
    try {
      const n = Number(readFileSync(file, "utf8").trim());
      if (n > 1) return n;
    } catch {
      // aún no
    }
    await sleep(50);
  }
  throw new Error(`el Claude falso no anotó a su nieto (${file})`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

/** Espera a que el proceso muera; devuelve los ms que tardó o -1 si sigue vivo al vencer el plazo. */
async function diesWithin(pid: number, ms: number): Promise<number> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (!alive(pid)) return Date.now() - t0;
    await sleep(50);
  }
  return alive(pid) ? -1 : Date.now() - t0;
}

// Motor de prueba (lo lanza la prueba como proceso aparte):
//   --motor <dir>  lanza un Claude falso, escribe «nieto vigía» y se queda vivo (la prueba lo mata con -9)
//   --corto <dir>  lanza un hijo que sale al instante, espera y escribe el pid del vigía; debe salir solo
if (mode === "--motor") {
  const { pidFile } = launch(dirArg, false);
  process.stdout.write(`${await readPid(pidFile)} ${guardPid()}\n`);
  setInterval(() => {}, 1000);
} else if (mode === "--corto") {
  const c = spawnTree("/bin/sh", ["-c", "exit 0"], { stdio: "ignore" });
  await new Promise((r) => c.once("exit", r));
  await sleep(400); // que pase la limpieza de grupos vacíos
  process.stdout.write(`${guardPid()}\n`);
} else {
  const dir = mkdtempSync(join(tmpdir(), "pilas-arbol-"));
  const strays: number[] = [];
  let fail = 0;
  const check = (name: string, ok: boolean, extra?: unknown) => {
    console.log(`${ok ? "ok  " : "FALLA"}  ${name}${ok || extra === undefined ? "" : `  → ${JSON.stringify(extra)}`}`);
    if (!ok) fail++;
  };
  const self = new URL(import.meta.url).pathname;
  const motor = (m: string) => spawn(process.execPath, [self, m, dir], { stdio: ["ignore", "pipe", "inherit"] });
  const firstLine = (p: ChildProcess) =>
    new Promise<string>((ok) => {
      let out = "";
      p.stdout!.on("data", (d: Buffer) => {
        out += d.toString();
        if (out.includes("\n")) ok(out.trim());
      });
      p.once("exit", () => ok(out.trim()));
    });

  try {
    for (const ownGroup of [false, true]) {
      const { c, pidFile } = launch(dir, ownGroup);
      const nieto = await readPid(pidFile);
      strays.push(nieto);
      const where = ownGroup ? "en un grupo propio" : "en el grupo de claude";
      check(`nieto ${where} vivo antes de cancelar`, alive(nieto));
      killTree(c);
      const ms = await diesWithin(nieto, 3000);
      check(`cancelar mata al nieto ${where} en < 3 s${ms >= 0 ? ` (${ms} ms)` : ""}`, ms >= 0, { nieto, ms });
      const hijo = await diesWithin(c.pid!, 3000);
      check(`cancelar mata a claude (${where})`, hijo >= 0, { pid: c.pid });
    }

    // El motor muere con SIGKILL (no corre ningún «exit»): el vigía mata el árbol de claude.
    const m = motor("--motor");
    const [nieto, vigia] = (await firstLine(m)).split(" ").map(Number);
    strays.push(nieto);
    check("motor: nieto vivo y vigía lanzado", nieto > 1 && alive(nieto) && vigia > 1 && alive(vigia), { nieto, vigia });
    m.kill("SIGKILL");
    const ms = await diesWithin(nieto, 3000);
    check(`si el motor muere con SIGKILL, el vigía mata al nieto en < 3 s${ms >= 0 ? ` (${ms} ms)` : ""}`, ms >= 0, { nieto, ms });
    check("y el vigía termina después", vigia > 1 && (await diesWithin(vigia, 3000)) >= 0, { vigia });

    // El vigía no retiene al motor: sale solo, y el vigía detrás de él.
    const t0 = Date.now();
    const corto = motor("--corto");
    const exited = new Promise<number | null>((ok) => corto.once("exit", ok));
    const v = Number(await firstLine(corto));
    const code = await Promise.race([exited, sleep(5000).then(() => "colgado" as const)]);
    check("el motor sale solo con el vigía corriendo", code === 0, { code, ms: Date.now() - t0 });
    if (code === "colgado") corto.kill("SIGKILL");
    check("el vigía termina cuando sale el motor", v > 1 && (await diesWithin(v, 3000)) >= 0, { vigia: v });
  } catch (e) {
    check("sin excepciones", false, String(e));
  } finally {
    for (const pid of strays) if (pid > 1 && alive(pid)) process.kill(pid, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(fail ? `\n${fail} FALLA(S)` : "\nTodo OK");
  process.exit(fail ? 1 : 0);
}
