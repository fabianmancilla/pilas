/**
 * Árbol de procesos de un hijo de larga vida (Claude Code): lanzarlo y, al cancelar, matarlo entero.
 *
 * Windows: igual que siempre. `spawn` normal y `taskkill /T /F`; al cerrar Pilas, el Job Object mata a
 * Pi y a todo lo que lanzó.
 *
 * macOS/Linux (el equivalente):
 * - El hijo va en su propio grupo de procesos (`detached: true` = `setsid`), así un `kill -- -grupo`
 *   alcanza también a los nietos que quedaron huérfanos (un `cmd &` cuyo bash ya salió).
 * - Al cancelar, un `sh` recorre el árbol con `ps` (pid, ppid, pgid) y manda TERM al grupo, a cada
 *   descendiente y a los grupos que abrieron los descendientes (el Bash de Claude Code se lanza en
 *   grupo propio y un killpg del grupo de `claude` no lo alcanza); a los 2 s, KILL a lo que quede.
 * - Orfandad: Pilas mete a Pi en un grupo y lo mata con `killpg(SIGKILL)` al cerrar la conversación
 *   o, si la app se cae, desde su vigía (src-tauri/src/platform/unix.rs). Un hijo con grupo propio se
 *   escaparía de ese killpg, y con SIGKILL Pi no corre `process.on("exit")`. Por eso cada motor lanza
 *   UN vigía: un `sh` en su propio grupo (no muere con el de Pi) que lee por stdin los grupos vivos y,
 *   cuando la tubería se cierra —el motor salió o murió, por la causa que sea—, mata esos árboles.
 *   Se descartó no usar `detached` y matar solo por `ppid` (pgrep -P recursivo): pierde a los nietos
 *   reasignados a launchd/init, que es justo lo que queda vivo tras un `cmd &`.
 */
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams, type SpawnOptions, type SpawnOptionsWithoutStdio } from "node:child_process";

const WIN = process.platform === "win32";
/** El `sh` de matar y del vigía no depende del PATH del usuario. */
const SH_ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };

// `sh -c SH nombre matar <grupo|pid>...` mata esos árboles; `sh -c SH nombre vigia` lee «+ g» / «- g»
// por stdin y, al cerrarse, mata los grupos que sigan anotados.
const SH = String.raw`
arbol() {
  ps -A -o pid= -o ppid= -o pgid= | awk -v gs="$*" '
    BEGIN { n = split(gs, a, " "); for (i = 1; i <= n; i++) if (a[i] > 1) raiz[a[i]] = 1 }
    { p[NR] = $1; pp[NR] = $2; g[NR] = $3; if (($1 in raiz) || ($3 in raiz)) en[$1] = 1 }
    END {
      do { mas = 0; for (i = 1; i <= NR; i++) if (!(p[i] in en) && (pp[i] in en)) { en[p[i]] = 1; mas = 1 } } while (mas)
      for (i = 1; i <= NR; i++) if (p[i] in en) { print "p", p[i]; if ((g[i] in en) || (g[i] in raiz)) print "g", g[i] }
      for (r in raiz) print "g", r
    }'
}
senal() {
  printf '%s\n' "$lista" | while read -r t x; do
    case "$x" in ''|*[!0-9]*) continue ;; esac
    [ "$x" -gt 1 ] && [ "$x" != "$$" ] || continue
    if [ "$t" = g ]; then kill -"$1" -- "-$x"; else kill -"$1" "$x"; fi
  done 2>/dev/null
}
matar() {
  [ $# -gt 0 ] || return 0
  lista=$(arbol "$@")
  senal TERM
  sleep 2
  lista="$lista
$(arbol "$@")"
  senal KILL
}
case "$1" in
  matar) shift; matar "$@" ;;
  vigia)
    grupos=""
    while read -r op g; do
      case "$op" in
        +) grupos="$grupos $g" ;;
        -) grupos=$(for x in $grupos; do [ "$x" = "$g" ] || printf '%s ' "$x"; done) ;;
      esac
    done
    matar $grupos ;;
esac
`;

/** Grupos lanzados por `spawnTree` que pueden seguir vivos (el pgid es el pid del hijo). */
const tracked = new Set<number>();
let guard: ChildProcess | undefined;
let sweeper: ReturnType<typeof setInterval> | undefined;

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

/** El vigía de este motor (se lanza la primera vez; si murió, otro con los grupos vivos). */
function tell(line: string) {
  if (!guard || guard.exitCode !== null || guard.signalCode !== null) {
    try {
      const g = spawn("/bin/sh", ["-c", SH, "pilas-vigia-arbol", "vigia"], { detached: true, stdio: ["pipe", "ignore", "ignore"], env: SH_ENV });
      g.on("error", () => undefined);
      g.stdin!.on("error", () => undefined); // si el vigía ya no está, escribirle no tumba al motor
      // Ni el vigía ni su tubería mantienen vivo al motor.
      g.unref();
      (g.stdin as unknown as { unref?: () => void }).unref?.();
      guard = g;
      for (const pgid of tracked) g.stdin!.write(`+ ${pgid}\n`);
      if (line.startsWith("+ ")) return; // ya va en la lista de arriba
    } catch {
      return;
    }
  }
  guard.stdin!.write(`${line}\n`);
}

/** Olvida los grupos que ya no tienen procesos (para no matar otro grupo que reuse el número). */
function sweep() {
  for (const pgid of tracked) {
    if (groupAlive(pgid)) continue;
    tracked.delete(pgid);
    tell(`- ${pgid}`);
  }
  if (!tracked.size && sweeper) {
    clearInterval(sweeper);
    sweeper = undefined;
  }
}

/** Como `spawn`, pero el hijo y lo que lance se pueden matar juntos con `killTree`. */
export function spawnTree(cmd: string, args: readonly string[], opts: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams;
export function spawnTree(cmd: string, args: readonly string[], opts: SpawnOptions): ChildProcess;
export function spawnTree(cmd: string, args: readonly string[], opts: SpawnOptions): ChildProcess {
  if (WIN) return spawn(cmd, args, opts);
  const c = spawn(cmd, args, { ...opts, detached: true });
  const pgid = c.pid;
  if (pgid === undefined) return c; // no arrancó: llega el evento "error"
  tracked.add(pgid);
  tell(`+ ${pgid}`);
  c.once("exit", () => setTimeout(sweep, 200).unref());
  if (!sweeper) {
    sweeper = setInterval(sweep, 10_000);
    sweeper.unref();
  }
  return c;
}

/** Mata al hijo y a todos sus descendientes (no espera: en Windows tampoco espera a `taskkill`). */
export function killTree(c: ChildProcess | undefined) {
  if (!c || c.exitCode !== null || c.pid === undefined) return;
  if (WIN) {
    spawn("taskkill", ["/pid", String(c.pid), "/T", "/F"], { windowsHide: true });
    return;
  }
  // En su propio grupo: termina aunque el motor salga enseguida (claude-rpc sale tras matar).
  try {
    const k = spawn("/bin/sh", ["-c", SH, "pilas-matar-arbol", "matar", String(c.pid)], { detached: true, stdio: "ignore", env: SH_ENV });
    k.on("error", () => c.kill("SIGTERM"));
    k.unref();
  } catch {
    c.kill("SIGTERM");
  }
}

/** Solo pruebas: el pid del vigía de este motor. */
export function guardPid(): number | undefined {
  return guard?.pid;
}
