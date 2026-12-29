// Prueba de que Pilas no se cambia desde cualquier conversación (lib/propio.ts): node engine/scripts/propio-test.ts
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { appRoots, inPilasRepo, ownBlock, ownOf } from "../lib/propio.ts";

let fails = 0;
function check(name: string, ok: boolean, got?: unknown) {
  console.log(`${ok ? "ok  " : "FALLA"} ${name}${ok ? "" : ` → ${JSON.stringify(got)}`}`);
  if (!ok) fails++;
}

const base = realpathSync(mkdtempSync(join(tmpdir(), "pilas-propio-")));
const oldHome = process.env.PILAS_HOME;
try {
  const datos = join(base, "datos");
  process.env.PILAS_HOME = datos;
  for (const d of [["agent", "skills", "uno"], ["agent", "memory"], ["adjuntos", "t1"]]) mkdirSync(join(datos, ...d), { recursive: true });
  const repo = (name: string, id?: string) => {
    const dir = join(base, name);
    mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(join(dir, "src-tauri"), { recursive: true });
    if (id) writeFileSync(join(dir, "src-tauri", "tauri.conf.json"), JSON.stringify({ identifier: id }, null, 2));
    writeFileSync(join(dir, "README.md"), "hola\n");
    return dir;
  };
  const pilas = repo("con-otro-nombre", "com.efeemece.pilas");
  const clon = repo("clon", "com.efeemece.pilas");
  const tienda = repo("tienda");
  const otraTauri = repo("otra-app", "dev.ejemplo.app");
  const D = datos.replace(/\\/g, "/");
  const P = pilas.replace(/\\/g, "/");

  check("reconoce el repositorio por lo que contiene", inPilasRepo(join(pilas, "src", "no-existe.ts")) && inPilasRepo(clon));
  check("otra app de Tauri no es Pilas", !inPilasRepo(otraTauri) && !inPilasRepo(tienda));
  symlinkSync(pilas, join(tienda, "enlace"), "junction");
  check("por un enlace también", ownOf(join(tienda, "enlace", "README.md"), tienda)?.kind === "codigo");
  check("la app instalada: el paquete donde vive el motor", appRoots("/x/Pilas.app/Contents/Resources/engine/").includes("/x/Pilas.app"), appRoots("/x/Pilas.app/Contents/Resources/engine/"));
  check("en desarrollo el motor es el del repositorio", !appRoots(join(pilas, "engine")).includes(pilas));

  const run = (command: string, from = tienda, cwd = from, scripts?: { path: string; text: string }[]) => ownBlock("bash", { command }, cwd, { from, scripts: () => scripts ?? [] });
  const no = (name: string, command: string, from?: string, cwd?: string) => check(`no: ${name}`, !!run(command, from, cwd), command);
  const si = (name: string, command: string, from?: string, cwd?: string) => check(`sí: ${name}`, run(command, from, cwd) === undefined, run(command, from, cwd));

  // ── Su código, desde otro proyecto ──
  check("no: editar", /proyecto de Pilas/.test(ownBlock("edit", { path: join(pilas, "README.md") }, tienda, { from: tienda }) ?? ""));
  check("no: escribir uno nuevo con ruta relativa", !!ownBlock("write", { path: "../con-otro-nombre/nuevo.ts" }, tienda, { from: tienda }));
  check("sí: editar lo suyo", ownBlock("edit", { path: "README.md" }, tienda, { from: tienda }) === undefined);
  check("no: mandar a Claude Code a editarlo", !!ownBlock("claude_code", { cwd: pilas, task: "x" }, tienda, { from: tienda }));
  check("sí: que Claude Code lo lea", ownBlock("claude_code", { cwd: pilas, task: "x", mode: "plan" }, tienda, { from: tienda }) === undefined);
  no("agregar con >>", `echo prueba >> ${P}/README.md`);
  no("redirigir pegado", `echo prueba >${P}/README.md`);
  no("sed -i", `sed -i '' 's/a/b/' ${P}/README.md`);
  no("cd y commit", `cd ${P} && git commit -am x`);
  no("git -C", `git -C ${P} checkout -b nueva`);
  no("tee", `echo x | tee -a ${P}/README.md`);
  no("con una variable", `R=${P}; echo x >> "$R/README.md"`);
  no("copiar encima", `cp README.md ${P}/README.md`);
  no("borrar", `rm -f ${P}/README.md`);
  no("python en línea", `python3 -c "open('${P}/x','w').write('x')"`);
  no("python por heredoc", `python3 - <<'EOF'\np='${P}/x'\nopen(p,'w').write('x')\nEOF`);
  no("bash -c", `bash -c 'echo x > ${P}/x'`);
  no("instalar sus dependencias", `cd ${P} && npm install`);
  no("Claude ya entró a esa carpeta con cd", "git commit -am x", tienda, pilas);
  no("dentro de un for", `for f in a b; do touch ${P}/$f; done`);
  check("no: un script que lo hace", !!run("bash arregla.sh", tienda, tienda, [{ path: join(tienda, "arregla.sh"), text: `#!/bin/sh\ncd ${P}\nsed -i '' s/a/b/ README.md\n` }]));
  si("leer", `cat ${P}/README.md && git -C ${P} log --oneline | head -5`);
  si("buscar", `cd ${P} && rg -n "hola" . 2>/dev/null | wc -l`);
  si("copiar de ahí a lo suyo", `cp ${P}/README.md ./copia.md`);
  si("clonarlo aparte", `git clone ${P} ./otra-copia`);
  si("python que solo lee", `python3 -c "print(open('${P}/README.md').read())"`);
  si("una nota que lo menciona", `cat > nota.md <<'EOF'\nEl repo vive en ${P}\nrm ${P}/README.md\nEOF`);
  si("un commit que lo menciona", `git commit -m "Quita la ruta ${P}/README.md del ejemplo"`);
  si("un texto con >", `echo "a > ${P}/x"`);
  si("correr un programa de ahí (el skill de Office)", `cd ${P} && node run.mjs pptx_read ~/Desktop/x.pptx --outline | python3 -c "import json,sys;print(json.load(sys.stdin))"`);
  si("lo suyo", `npm test && echo x >> README.md && git commit -am x`);

  // ── Su código, desde su proyecto ──
  si("desde su proyecto", `echo x >> ${P}/README.md && git commit -am x`, pilas);
  si("desde su proyecto, en un worktree", `cd ${clon.replace(/\\/g, "/")} && npm test`, pilas);
  check("sí: editar desde su proyecto", ownBlock("edit", { path: "README.md" }, pilas, { from: pilas }) === undefined);

  // ── Sus datos y la app: desde ninguno ──
  for (const from of [tienda, pilas]) {
    const who = from === pilas ? " (desde su proyecto)" : "";
    no(`borrar en la base${who}`, `sqlite3 ${D}/pilas.db "delete from tasks"`, from);
    no(`crear una tarea en la base${who}`, `cd ${D} && sqlite3 pilas.db "INSERT INTO tasks(id) VALUES('x')" && sqlite3 ${D}/pilas.db "INSERT INTO tasks(id) VALUES('x')"`, from);
    no(`sus ajustes${who}`, `echo '{}' > ${D}/agent/settings.json`, from);
    no(`la memoria con python${who}`, `python3 -c "import sqlite3;c=sqlite3.connect('${D}/agent/memory/memory.db');c.execute('update notes set text=1');c.commit()"`, from);
    check(`no: editar sus ajustes${who}`, /pantallas/.test(ownBlock("edit", { path: join(datos, "agent", "settings.json") }, from, { from }) ?? ""));
  }
  si("consultar la base", `sqlite3 -readonly ${D}/pilas.db "select * from tasks" && sqlite3 ${D}/pilas.db ".schema tasks"`);
  si("escribir un script en un skill", `mkdir -p ${D}/agent/skills/uno/scripts && echo x > ${D}/agent/skills/uno/scripts/a.sh`);
  check("sí: editar un adjunto", ownBlock("edit", { path: join(datos, "adjuntos", "t1", "a.md") }, tienda, { from: tienda }) === undefined);
  const banco = join(datos, "pruebas-agentes", "revisor", "20261225-1200");
  mkdirSync(banco, { recursive: true });
  check("sí: un agente a prueba trabaja en su carpeta, que está entre los datos", ownBlock("write", { path: "a.txt" }, banco, { from: banco }) === undefined && ownBlock("bash", { command: "echo x > a.txt && npm test" }, banco, { from: banco }) === undefined);
  check("no: pero no cambia los datos", !!ownBlock("bash", { command: "echo x > ../../../pilas.db" }, banco, { from: banco }));
  if (process.platform === "darwin") {
    no("cambiar la app instalada", "cp guard.ts /Applications/Pilas.app/Contents/Resources/engine/guard/index.ts", pilas);
    no("quitar la app", "rm -rf /Applications/Pilas.app");
    si("mirar su firma", "codesign -dv /Applications/Pilas.app; codesign --verify /Applications/Pilas.app");
    no("volver a firmarla", "codesign --force -s - /Applications/Pilas.app");
    si("abrirla", "open -a Pilas; open /Applications/Pilas.app");
  }
  // ── Git Bash escribe `C:\…` como `/c/…` (solo en Windows; en macOS y Linux es una carpeta normal) ──
  if (process.platform === "win32") {
    const G = (p: string) => p.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`);
    const GD = G(datos);
    const GP = G(pilas);
    no("borrar en la base con /c/…", `rm ${GD}/pilas.db`);
    no("con /C/… en mayúscula", `rm ${GD.replace(/^\/[a-z]/, (c) => c.toUpperCase())}/pilas.db`);
    no("con una variable en /c/…", `S=${GD}; rm "$S/pilas.db"`);
    no("cd a sus datos en /c/…", `cd ${GD} && rm pilas.db`);
    no("copiar a sus datos en /c/…", `cp x ${GD}/x`);
    no("sed -i con /c/…", `sed -i s/a/b/ ${GD}/agent/settings.json`);
    no("redirigir a /c/…", `echo x > ${GD}/x`);
    no("heredoc a /c/…", `cat > ${GD}/x <<EOF\nhola\nEOF`);
    no("python en línea con /c/…", `python3 -c "open('${GD}/x','w').write('x')"`);
    no("cd a su código en /c/… y commit", `cd ${GP} && git commit -am x`);
    no("git -C con /c/…", `git -C ${GP} commit -am x`);
    check("no: escribir con /c/…", !!ownBlock("write", { path: `${GD}/x`, content: "y" }, tienda, { from: tienda }));
    check("no: editar su código con /c/…", !!ownBlock("edit", { path: `${GP}/README.md`, oldText: "a", newText: "b" }, tienda, { from: tienda }));
    check("no: Claude Code con cwd en /c/…", !!ownBlock("claude_code", { cwd: GP, task: "x" }, tienda, { from: tienda }));
    si("leer con /c/…", `cat ${GD}/agent/settings.json && ls ${GP} && git -C ${GP} log --oneline | head -5`);
    si("copiar de sus datos con /c/… a lo propio", `cp ${GD}/agent/settings.json ./copia.json`);
    si("escribir en la carpeta de la conversación con /c/…", `echo x > ${G(tienda)}/nota.txt`);
  }
  delete process.env.PILAS_HOME;
  no("sus datos con ~", `echo x > ~/.pilas/agent/settings.json`);
  no("sus datos con $HOME", 'rm "$HOME/.pilas/pilas.db"');
  no("sus datos con $USERPROFILE", 'rm "$USERPROFILE/.pilas/pilas.db"');
  no("sus datos con Path.home()", `python3 -c "from pathlib import Path;(Path.home()/'.pilas'/'x').write_text('x')"`);
  si("otra carpeta de tu casa", `echo x > ${homedir().replace(/\\/g, "/")}/no-existe-pilas/x`);

  // ── PowerShell ──
  const ps = (command: string) => ownBlock("powershell", { command }, tienda, { from: tienda });
  check("no: PowerShell que escribe", !!ps(`Set-Content -Path "${P}/README.md" -Value x`));
  check("no: PowerShell que escribe con \\", !!ps(`Set-Content -Path "${P}\\README.md" -Value x`));
  check("sí: PowerShell que lee con \\", ps(`Get-Content "${P}\\README.md" | Select-Object -First 5`) === undefined);
  check("sí: PowerShell que lee", ps(`Get-Content "${P}/README.md" | Select-Object -First 5`) === undefined, ps(`Get-Content "${P}/README.md" | Select-Object -First 5`));
  // La ruta guardada en una variable: en bash ya se seguía (`R=…; echo x >> "$R/…"`), en PowerShell no.
  check("no: PowerShell con la ruta en una variable", !!ps(`$p = "${join(homedir(), ".pilas")}"; Remove-Item "$p\\pilas.db"`));
  check("no: PowerShell con Join-Path", !!ps(`$p = Join-Path $env:USERPROFILE ".pilas"; Remove-Item "$p\\pilas.db"`));
  check("sí: PowerShell que lee de una variable", ps(`$p = "${P}/README.md"; Get-Content "$p" | Select-Object -First 5`) === undefined);

  const why = ownBlock("bash", { command: `echo x >> ${P}/README.md` }, tienda, { from: tienda }) ?? "";
  check("dice qué hacer en lugar de buscar otra forma", /No lo intentes de otra forma: dile al usuario qué falta/.test(why), why);
} finally {
  if (oldHome === undefined) delete process.env.PILAS_HOME;
  else process.env.PILAS_HOME = oldHome;
  rmSync(base, { recursive: true, force: true });
}

if (fails) {
  console.error(`\n${fails} fallas`);
  process.exit(1);
}
console.log("\nlo propio de Pilas OK");
