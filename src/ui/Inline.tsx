import type { ReactNode } from "react";

/** Texto de una línea con `código` y **negritas**: los títulos de los pasos, las notas de la memoria. No es Markdown (para
 *  eso, components/Markdown.tsx). */
export function Inline({ text }: { text: string }) {
  const out: ReactNode[] = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    // Lo resaltado puede traer código adentro («**No hay `package.json`**»).
    out.push(m[1] !== undefined ? <code key={m.index}>{m[1]}</code> : <b key={m.index}>{m[2].includes("`") ? <Inline text={m[2]} /> : m[2]}</b>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return <>{out}</>;
}
