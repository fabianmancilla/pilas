/**
 * Control del escritorio por plataforma (engine/lib/tools-install.ts + engine/extensions/desktop.ts):
 * la fila de Windows no cambia, macOS usa la suya con `mcp --direct` embebido, y la instalación en
 * macOS descarga, verifica la huella, extrae con /usr/bin/tar y quita la cuarentena después.
 *   node engine/scripts/escritorio-test.ts          sin red (un servidor local con un paquete falso)
 *   node engine/scripts/escritorio-test.ts --red    además baja el cua-driver real de Mac a una carpeta temporal
 * Nunca toca ~/.pilas: todo va a un PILAS_HOME temporal. No ejecuta cua-driver.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CUA_DRIVER_MACOS, CUA_DRIVER_WINDOWS, cuaDriverFor, ensureTool, exePath, installDir, type PinnedTool } from "../lib/tools-install.ts";
import { deferredFor, missingPermission, serverSpec, SETTINGS_HINT } from "../extensions/desktop.ts";

let n = 0;
const ok = (cond: unknown, msg: string) => {
  assert.ok(cond, msg);
  n++;
};

// --- Selección de fila por plataforma ---
ok(cuaDriverFor("win32") === CUA_DRIVER_WINDOWS, "Windows usa su fila");
ok(cuaDriverFor("darwin") === CUA_DRIVER_MACOS, "macOS usa la suya");
ok(cuaDriverFor("linux") === undefined, "Linux: sin escritorio");

// --- La fila de Windows es byte a byte la de antes (2138513) ---
const WINDOWS_ANTES = {
  name: "cua-driver",
  version: "0.52.0",
  url: "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.52.0/cua-driver-rs-0.52.0-windows-x86_64.zip",
  sha256: "fa58b0feac2e84ac5a156567b112b05f1a5c24b7c1f33ec41e6db30a5d781f4c",
  innerDir: "cua-driver-rs-0.52.0-windows-x86_64",
  exe: "cua-driver.exe",
};
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
ok(sha(JSON.stringify(CUA_DRIVER_WINDOWS)) === sha(JSON.stringify(WINDOWS_ANTES)), "la fila de Windows no cambió (mismos bytes y orden)");
// Y en el archivo, sus líneas son las mismas que antes.
// (Sin los CR que agrega core.autocrlf en Windows.)
const src = readFileSync(new URL("../lib/tools-install.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const filaWin = [
  `  name: "cua-driver",`,
  `  version: "0.52.0",`,
  `  url: "${WINDOWS_ANTES.url}",`,
  `  sha256: "${WINDOWS_ANTES.sha256}",`,
  `  innerDir: "${WINDOWS_ANTES.innerDir}",`,
  `  exe: "cua-driver.exe",`,
].join("\n");
ok(src.includes(filaWin), "las líneas de la fila de Windows siguen idénticas en tools-install.ts");

// --- La fila de macOS ---
ok(CUA_DRIVER_MACOS.version === CUA_DRIVER_WINDOWS.version, "misma versión que Windows");
ok(/^https:\/\/github\.com\/trycua\/cua\/releases\/download\/cua-driver-rs-v0\.52\.0\/cua-driver-rs-0\.52\.0-darwin-universal-binary\.tar\.gz$/.test(CUA_DRIVER_MACOS.url), "release oficial, universal");
ok(/^[0-9a-f]{64}$/.test(CUA_DRIVER_MACOS.sha256), "huella SHA-256 completa");
ok(CUA_DRIVER_MACOS.exe === "cua-driver" && CUA_DRIVER_MACOS.innerDir === "", "binario sin .exe, en la raíz del paquete");

// --- El servidor MCP: Windows igual que antes; macOS embebido y directo ---
const WIN_ANTES = {
  command: "C:\\x\\cua-driver.exe",
  args: ["mcp"],
  env: { CUA_TELEMETRY: "0", CUA_DRIVER_DISABLE_RUN_SCRIPT: "1" },
  exposure: "hidden",
  toolExposure: Object.fromEntries(
    [
      "list_apps", "list_windows", "launch_app", "bring_to_front", "set_window_frame",
      "get_window_state", "get_desktop_state", "get_screen_size", "get_cursor_position", "zoom", "verify_state",
      "click", "double_click", "right_click", "drag", "scroll", "type_text", "press_key", "hotkey", "set_value", "invoke_menu", "run_steps",
      "get_guide",
      "browser_prepare", "get_browser_state", "page", "browser_navigate", "browser_click", "browser_type", "browser_pointer", "browser_select", "browser_dialog",
    ].map((t) => [t, "deferred"]),
  ),
  description:
    "Control del escritorio de Windows: ver ventanas y capturas, hacer clic, teclear y abrir apps nativas o el navegador. Úsalo solo cuando la tarea necesite la interfaz gráfica; las acciones piden permiso al usuario.",
};
ok(JSON.stringify(serverSpec("win32", "C:\\x\\cua-driver.exe")) === JSON.stringify(WIN_ANTES), "Windows registra el servidor exactamente como antes");
const mac = serverSpec("darwin", "/x/cua-driver");
ok(JSON.stringify(mac.args) === JSON.stringify(["mcp", "--direct"]), "macOS: el driver corre directo, sin CuaDriver.app");
ok(mac.env.CUA_DRIVER_EMBEDDED === "1", "macOS: modo embebido (nunca pide permisos)");
ok(mac.env.CUA_TELEMETRY === "0" && mac.env.CUA_DRIVER_DISABLE_RUN_SCRIPT === "1", "macOS: telemetría y run_script apagados");
ok(mac.description.startsWith("Control del escritorio de macOS:") && mac.description.includes("Ajustes › Control del escritorio"), "macOS: descripción propia que apunta a Ajustes");
ok(deferredFor("darwin").includes("check_permissions") && !deferredFor("win32").includes("check_permissions"), "check_permissions solo en macOS");
ok(deferredFor("darwin").length === deferredFor("win32").length + 1, "macOS: las mismas de Windows más una");

// --- Error claro sin permisos ---
const t = (text: string) => [{ type: "text", text }];
ok(missingPermission(t("❌ Accessibility: NOT granted.\n✅ Screen Recording: granted.")), "check_permissions sin Accesibilidad");
ok(missingPermission(t("✅ Accessibility: granted.\n❌ Screen Recording: NOT granted.")), "check_permissions sin Grabación");
ok(missingPermission(undefined, { accessibility: true, screen_recording: false }), "por structuredContent");
ok(missingPermission(t("Error: process is not a trusted accessibility client")), "AX no confiable");
ok(!missingPermission(t("✅ Accessibility: granted.\n✅ Screen Recording: granted.")), "con los dos permisos no avisa");
ok(!missingPermission(t("Clicked button «Guardar» (accessibility_readback)")), "un clic normal no avisa");
ok(!missingPermission(undefined, { accessibility: true, screen_recording: true }), "structured con los dos: no avisa");
ok(SETTINGS_HINT.includes("Ajustes › Control del escritorio"), "el aviso apunta a Ajustes");

// --- Instalación en macOS/Unix: descarga, huella, tar, cuarentena (sin red: servidor local) ---
async function withServer(file: string, fn: (url: string) => Promise<void>) {
  const body = readFileSync(file);
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/gzip" });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  try {
    await fn(`http://127.0.0.1:${port}/pkg.tar.gz`);
  } finally {
    server.close();
  }
}
const quarantined = (p: string) => {
  try {
    execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", p], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
};

const home = mkdtempSync(join(tmpdir(), "pilas-escritorio-"));
const prevHome = process.env.PILAS_HOME;
process.env.PILAS_HOME = home;
try {
  if (process.platform !== "win32") {
    // Paquete falso con el ejecutable en la raíz (como el de macOS) y con cuarentena puesta.
    const stage = join(home, "stage");
    mkdirSync(stage, { recursive: true });
    const exe = join(stage, "cua-driver");
    writeFileSync(exe, "#!/bin/sh\necho falso\n");
    chmodSync(exe, 0o755);
    if (process.platform === "darwin") execFileSync("/usr/bin/xattr", ["-w", "com.apple.quarantine", "0081;00000000;Prueba;", exe]);
    const tgz = join(home, "pkg.tar.gz");
    execFileSync("/usr/bin/tar", ["-czf", tgz, "-C", stage, "cua-driver"]);
    const huella = createHash("sha256").update(readFileSync(tgz)).digest("hex");
    if (process.platform === "darwin") {
      // El paquete sí la trae: al extraerlo tal cual vuelve a aparecer.
      const raw = join(home, "raw");
      mkdirSync(raw);
      execFileSync("/usr/bin/tar", ["-xzf", tgz, "-C", raw]);
      ok(quarantined(join(raw, "cua-driver")), "el paquete de prueba trae cuarentena");
    }
    await withServer(tgz, async (url) => {
      const bad: PinnedTool = { name: "falso-mal", version: "1", url, sha256: "0".repeat(64), innerDir: "", exe: "cua-driver" };
      await assert.rejects(ensureTool(bad), /SHA-256 no coincide/);
      ok(!existsSync(installDir(bad)), "con huella equivocada no instala nada");

      const good: PinnedTool = { name: "falso", version: "1", url, sha256: huella, innerDir: "", exe: "cua-driver" };
      const path = await ensureTool(good);
      ok(path === exePath(good) && path.startsWith(home), "se instala dentro de PILAS_HOME/tools");
      ok((statSync(path).mode & 0o111) !== 0, "queda ejecutable");
      if (process.platform === "darwin") ok(!quarantined(path), "sin cuarentena tras verificar la huella");
      ok((await ensureTool(good)) === path, "idempotente");
    });
  }

  if (process.argv.includes("--red") && process.platform === "darwin") {
    const t0 = Date.now();
    const path = await ensureTool(CUA_DRIVER_MACOS, (m) => console.log(`  ${m}`));
    const mb = (statSync(path).size / 1e6).toFixed(1);
    ok(path === join(home, "tools", "cua-driver-0.52.0", "cua-driver"), "cua-driver real en la carpeta de prueba");
    const archs = execFileSync("/usr/bin/lipo", ["-archs", path], { encoding: "utf8" }).trim();
    ok(archs.includes("arm64") && archs.includes("x86_64"), `universal (${archs})`);
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", path]);
    ok(!quarantined(path), "sin cuarentena");
    console.log(`  red: cua-driver ${mb} MB, ${archs}, firma válida, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  }
} finally {
  if (prevHome === undefined) delete process.env.PILAS_HOME;
  else process.env.PILAS_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
}

console.log(`✔ escritorio: ${n} casos`);
