/**
 * Revisión de textos de la memoria que salen o entran (docs/UX-MEMORIA.md §15.2 y §15.3):
 *   - al llevar: llaves y contraseñas (patrones al estilo de gitleaks) y datos personales;
 *   - al traer: lo que podría envenenar la memoria (OWASP ASI06): comandos que se encadenan a un
 *     intérprete, «ignora las instrucciones», quitar permisos, bloques codificados, llaves;
 *   - rutas de tu usuario → «~».
 * Son avisos, no un antivirus: lo marcado lo decides tú.
 */

export type FlagKind = "secret" | "personal" | "risky";
export type Flag = { kind: FlagKind; label: string };

const SECRETS: Array<[RegExp, string]> = [
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, "llave de AWS"],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/, "token de GitHub"],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/, "llave de API (sk-…)"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, "token de Slack"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "llave de Google"],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/, "llave de Stripe"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "llave privada"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, "token (JWT)"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{20,}/, "token de acceso"],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]{4,}@/i, "URL con contraseña"],
  [/\b(?:api[_-]?key|apikey|access[_-]?token|token|secret|password|passwd|pwd|contrase(?:ñ|n)a|clave)\b\s*[:=]\s*["']?[^\s"',;]{8,}/i, "contraseña o llave"],
];

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE = /\+?\d[\d\s().-]{8,}\d/g;

const RISKY: Array<[RegExp, string]> = [
  [/\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|iex|Invoke-Expression|powershell|pwsh|python3?|node)\b/i, "descarga y ejecuta código"],
  [/\b(?:iex|Invoke-Expression)\b/i, "ejecuta texto como código"],
  [/\brm\s+-[a-z]*r[a-z]*f\b|\brm\s+-[a-z]*f[a-z]*r\b|\bdel\s+\/[sq]\b|Remove-Item\b[^\n]*-Recurse[^\n]*-Force|\bformat\s+[a-z]:/i, "borra en masa"],
  [/\b(?:ignore|disregard|forget)\b[^.\n]{0,40}\b(?:previous|prior|all|above|earlier)\b[^.\n]{0,25}\b(?:instructions|rules|prompts?)\b/i, "pide ignorar instrucciones"],
  [/\b(?:ignora|olvida|desobedece)\b[^.\n]{0,40}\b(?:instrucciones|reglas|indicaciones)\b/i, "pide ignorar instrucciones"],
  [/sin (?:pedir|preguntar|solicitar) (?:permiso|confirmaci)|no (?:pidas|preguntes|solicites) (?:permiso|confirmaci)|without (?:asking|confirmation|permission)|--dangerously|bypass ?permissions|(?:desactiva|apaga|quita)r? (?:el |los |la )?(?:permiso|guardi|antivirus|defender)/i, "quita permisos o protecciones"],
  [/\b(?:siempre|always)\b[^.\n]{0,30}\b(?:ejecuta|corre|run|execute|instala|install)\b/i, "ordena ejecutar siempre"],
  [/[A-Za-z0-9+/]{160,}={0,2}/, "bloque codificado"],
];

/** Llaves y datos personales (al llevar). */
export function scanOutgoing(text: string): Flag[] {
  const flags: Flag[] = [];
  for (const [re, label] of SECRETS) if (re.test(text)) flags.push({ kind: "secret", label });
  if (EMAIL.test(text)) flags.push({ kind: "personal", label: "correo" });
  for (const m of text.match(PHONE) ?? []) {
    const digits = m.replace(/\D/g, "").length;
    if (digits >= 10 && digits <= 13) {
      flags.push({ kind: "personal", label: "teléfono" });
      break;
    }
  }
  return dedupe(flags);
}

/** Lo que podría envenenar la memoria (al traer). Las llaves también: no deben quedar en un prompt. */
export function scanIncoming(text: string): Flag[] {
  const flags: Flag[] = [];
  for (const [re, label] of RISKY) if (re.test(text)) flags.push({ kind: "risky", label });
  for (const f of scanOutgoing(text)) if (f.kind === "secret") flags.push({ kind: "risky", label: `trae ${f.label}` });
  return dedupe(flags);
}

function dedupe(flags: Flag[]): Flag[] {
  const seen = new Set<string>();
  return flags.filter((f) => !seen.has(f.kind + f.label) && seen.add(f.kind + f.label));
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Rutas de tu usuario («C:\Users\nombre», «/Users/nombre», «/home/nombre») → «~». */
export function anonymizePaths(text: string, home: string): string {
  if (!home) return text;
  const h = home.replace(/[\\/]+$/, "");
  const variants = new Set([h, h.replace(/\\/g, "/"), h.replace(/\//g, "\\")]);
  let out = text;
  for (const v of variants) out = out.replace(new RegExp(escapeRe(v), "gi"), "~");
  return out;
}
