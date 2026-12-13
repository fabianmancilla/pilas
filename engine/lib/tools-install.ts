/**
 * Herramientas externas fijadas que Pilas descarga y administra sola (sin instaladores del sistema).
 * Cada una: versión exacta + URL oficial + SHA-256. Se instalan en ~/.pilas/tools/<nombre>-<versión>/
 * (o en `PILAS_HOME`/tools).
 * Cambiar de versión = editar esta tabla (y probar) — nunca "la última".
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { pilasDir } from "./pilas-home.ts";
import { Readable } from "node:stream";

export type PinnedTool = {
  name: string;
  version: string;
  url: string;
  sha256: string;
  /** carpeta dentro del zip que contiene los archivos */
  innerDir: string;
  /** ejecutable principal, relativo a la carpeta instalada */
  exe: string;
};

export const CUA_DRIVER: PinnedTool = {
  name: "cua-driver",
  version: "0.52.0",
  url: "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.52.0/cua-driver-rs-0.52.0-windows-x86_64.zip",
  sha256: "fa58b0feac2e84ac5a156567b112b05f1a5c24b7c1f33ec41e6db30a5d781f4c",
  innerDir: "cua-driver-rs-0.52.0-windows-x86_64",
  exe: "cua-driver.exe",
};

export const toolsDir = () => join(pilasDir(), "tools");
export const installDir = (t: PinnedTool) => join(toolsDir(), `${t.name}-${t.version}`);
export const exePath = (t: PinnedTool) => join(installDir(t), t.exe);
export const isInstalled = (t: PinnedTool) => existsSync(exePath(t));

const inflight = new Map<string, Promise<string>>();

/** Descarga, verifica el SHA-256 y descomprime. Devuelve la ruta del ejecutable. Idempotente. */
export function ensureTool(t: PinnedTool, onProgress?: (msg: string) => void): Promise<string> {
  if (isInstalled(t)) return Promise.resolve(exePath(t));
  const key = `${t.name}-${t.version}`;
  let p = inflight.get(key);
  if (!p) {
    p = install(t, onProgress).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

async function install(t: PinnedTool, onProgress?: (msg: string) => void): Promise<string> {
  mkdirSync(toolsDir(), { recursive: true });
  const tmp = join(toolsDir(), `.${t.name}-${t.version}.${process.pid}.tmp`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  try {
    onProgress?.(`Descargando ${t.name} ${t.version}…`);
    const res = await fetch(t.url, { redirect: "follow" });
    if (!res.ok || !res.body) throw new Error(`descarga falló: HTTP ${res.status}`);
    const zip = join(tmp, "pkg.zip");
    const hash = createHash("sha256");
    const body = Readable.fromWeb(res.body as any);
    body.on("data", (c: Buffer) => hash.update(c));
    await pipeline(body, createWriteStream(zip));
    const got = hash.digest("hex");
    if (got !== t.sha256) throw new Error(`SHA-256 no coincide (esperaba ${t.sha256.slice(0, 12)}…, llegó ${got.slice(0, 12)}…)`);

    onProgress?.(`Descomprimiendo ${t.name}…`);
    const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    await new Promise<void>((resolve, reject) =>
      execFile(tar, ["-xf", zip, "-C", tmp], { windowsHide: true }, (err) => (err ? reject(err) : resolve())),
    );
    const inner = join(tmp, t.innerDir);
    if (!existsSync(join(inner, t.exe))) throw new Error(`el paquete no trae ${t.exe} (contenido: ${readdirSync(tmp).join(", ")})`);
    rmSync(installDir(t), { recursive: true, force: true });
    renameSync(inner, installDir(t));
    onProgress?.(`${t.name} ${t.version} listo.`);
    return exePath(t);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
