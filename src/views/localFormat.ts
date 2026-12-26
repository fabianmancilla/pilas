/** Formatos de Equipo › En este equipo (TeamLocal y su editor). */
export const errText = (e: unknown) => String(e).replace(/^Error: /, "");
/** 65536 → «64K»; lo que ya viene con letra («200K», de `pi --list-models`) queda igual. */
export const ctxLabel = (v: number | string | null | undefined) => {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  if (typeof n === "string") return n || "—";
  return !n ? "—" : n >= 1000 ? `${Math.round(n / 1024)}K` : String(n);
};
export const gb = (mb: number) => `${(mb / 1024).toFixed(mb >= 10240 ? 0 : 1)} GB`;
export const size = (bytes: number) => (bytes >= 1 << 30 ? `${(bytes / (1 << 30)).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / (1 << 20)))} MB`);
export const tps = (n: number | null | undefined) => (n == null ? null : `${n >= 100 ? Math.round(n) : Math.round(n * 10) / 10} t/s`);
/** Quién publica el motor (`https://github.com/<org>/…`): `lemonade-sdk` en Windows, `ggml-org` en Mac; `null` sin motor. */
export const engineOrg = (url: string) => /^https:\/\/github\.com\/([^/]+)\//.exec(url)?.[1] ?? null;
/** El motor que atiende a un solo modelo, si el suyo es uno de esos. */
export const ownEngine = (motor: string | undefined) => (motor === "splash" ? "Splash" : motor === "strata" ? "Strata" : null);
/** El build del motor por su nombre: «llama.cpp Metal (ggml-org b13146)» → «b13146». */
export const engineBuild = (name: string) => /\bb\d+\b/.exec(name)?.[0] ?? null;
