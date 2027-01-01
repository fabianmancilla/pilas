import { defineConfig, type Plugin, type Rolldown } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

/** Lo más que la ventana puede pedir al abrir, en KB de 1000 y sin comprimir. Hoy pide 1,373 y 254. */
export const TOPES = { js: 1400, css: 260 };
/** Adonde vamos: al partir las vistas, TOPES baja a esto. */
export const META = { js: 560, css: 150 };

/** Lo que se descarga al pedir estos archivos: ellos y lo que importan sin esperar, con su CSS (archivo → KB). */
export function pide(todo: Rolldown.OutputBundle, archivos: string[], van = new Map<string, number>()) {
  for (const f of archivos) {
    const t = todo[f];
    if (!t || van.has(f)) continue;
    van.set(f, new Blob([t.type === "chunk" ? t.code : (t.source as string)]).size / 1000);
    if (t.type === "chunk") pide(todo, [...t.imports, ...(t.viteMetadata?.importedCss ?? [])], van);
  }
  return van;
}

/** Lo que se descarga al abrir: main.tsx y App.tsx, que main.tsx pide aparte. */
export function alAbrir(todo: Rolldown.OutputBundle) {
  const trozos = Object.values(todo).filter((t) => t.type === "chunk");
  const app = trozos.find((t) => /[\\/]src[\\/]App\.tsx$/.test(t.facadeModuleId ?? ""));
  // Si App.tsx cambiara de nombre, sin esto se pesaría la pura entrada y siempre cabría.
  if (!app) throw new Error("No encontré el trozo de src/App.tsx: no sé cuánto se pide al abrir");
  return pide(todo, [...trozos.filter((t) => t.isEntry), app].map((t) => t.fileName));
}

/** Detiene la compilación si lo que se pide al abrir no cabe. El detalle lo da `node bench/ui/medir.mjs peso`. */
const presupuesto = (): Plugin => ({
  name: "presupuesto",
  apply: "build",
  generateBundle: {
    order: "post", // ya con lo que Vite agrega al final
    handler(_, todo) {
      const archivos = [...alAbrir(todo)].sort((a, b) => b[1] - a[1]);
      for (const que of ["js", "css"] as const) {
        const suyos = archivos.filter(([f]) => f.endsWith(`.${que}`));
        const kb = suyos.reduce((n, [, x]) => n + x, 0);
        if (kb > TOPES[que]) this.error(`Al abrir se piden ${Math.round(kb)} KB de ${que.toUpperCase()} y caben ${TOPES[que]} (TOPES, en vite.config.ts): ${suyos.map(([f, x]) => `${f} ${Math.round(x)}`).join(", ")}`);
      }
    },
  },
});

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), presupuesto()],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // App local: todo carga desde disco. Lo que se pide al abrir lo cuida `presupuesto`; este aviso, los trozos sueltos.
  build: { chunkSizeWarningLimit: 1000 },
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
