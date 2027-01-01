/** Las opciones que manda el guardián (engine/extensions/permissions.ts › OPTIONS). */
export const PERM_ONCE = "Permitir una vez";
export const PERM_SESSION = "Permitir en esta sesión";
export const PERM_DENY = "Rechazar";

/** «🔐 Pilas quiere publicar en origin:\ngit push origin main» → quién, qué y el detalle. */
export function parsePermission(title: string): { what: string; detail: string } {
  const [head, ...rest] = title.replace(/^🔐\s*/, "").split("\n");
  return { what: head.replace(/:\s*$/, ""), detail: rest.join("\n").trim() };
}
