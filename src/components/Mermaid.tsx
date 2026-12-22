/**
 * Diagramas Mermaid (```mermaid) dibujados en su lugar. La librería pesa: se carga solo cuando aparece
 * el primer diagrama. `securityLevel: "strict"`: el texto del diagrama no puede meter HTML ni scripts
 * (Mermaid lo limpia con DOMPurify). Mientras el modelo lo escribe, un diagrama a medias no se puede
 * dibujar: se queda el último que sí salió y, si nunca salió, se ve el código.
 */
import { useEffect, useRef, useState } from "react";
import { isNight, useNight } from "../ui/look";

type MermaidApi = typeof import("mermaid").default;
let api: Promise<MermaidApi> | null = null;
function load(): Promise<MermaidApi> {
  api ??= import("mermaid").then((m) => m.default);
  return api;
}
/** Con los colores del tema que se ve (de día o de noche). */
function dress(m: MermaidApi) {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  m.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    // Un diagrama con errores no deja su «bomba» pegada al final de la ventana.
    suppressErrorRendering: true,
    theme: "base",
    fontFamily: v("--font") || "Segoe UI, sans-serif",
    themeVariables: {
      darkMode: isNight(),
      background: v("--card"),
      primaryColor: v("--sunken"),
      primaryBorderColor: v("--border-strong"),
      primaryTextColor: v("--text"),
      secondaryColor: v("--accent-soft"),
      tertiaryColor: v("--code-bg"),
      lineColor: v("--muted"),
      textColor: v("--text"),
      edgeLabelBackground: v("--card"),
      noteBkgColor: v("--warn-soft"),
      noteTextColor: v("--text"),
      noteBorderColor: v("--warn-line"),
    },
  });
  return m;
}

let seq = 0;

export function Mermaid({ code, fallback }: { code: string; fallback: React.ReactNode }) {
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const id = useRef(`mmd-${++seq}`);
  const night = useNight();
  useEffect(() => {
    let off = false;
    // Espera a que el texto se asiente (mientras se escribe llega a pedazos).
    const t = setTimeout(() => {
      load()
        .then((m) => dress(m).render(`${id.current}-${Date.now()}`, code))
        .then(({ svg }) => {
          if (off) return;
          setSvg(svg);
          setError(null);
        })
        .catch((e: unknown) => !off && setError(String((e as Error)?.message ?? e).split("\n")[0]));
    }, 250);
    return () => {
      off = true;
      clearTimeout(t);
    };
  }, [code, night]);
  if (!svg) {
    return (
      <>
        {fallback}
        {error && <div className="md-mermaid-err">No pude dibujar el diagrama: {error}</div>}
      </>
    );
  }
  // Mermaid lo encoge al ancho disponible: un flujo horizontal en un panel angosto quedaba con letra de
  // 6 px. Se encoge hasta 3/4 de su tamaño; más ancho que eso, se desplaza de lado.
  const natural = Number(/max-width:\s*([\d.]+)px/.exec(svg)?.[1] ?? 0);
  const style = natural ? ({ "--mmd-min": `${Math.round(natural * 0.75)}px` } as React.CSSProperties) : undefined;
  // El SVG lo genera Mermaid en modo estricto (sin HTML ni scripts del texto).
  return <div className="md-mermaid" role="img" aria-label="Diagrama" style={style} dangerouslySetInnerHTML={{ __html: svg }} />;
}
