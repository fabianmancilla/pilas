import { memo, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Mermaid } from "./Mermaid";
import "highlight.js/styles/github.css";

/** Texto plano de los hijos de un nodo (para copiar el contenido de un bloque de código). */
function plainText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(plainText).join("");
  if (typeof node === "object" && "props" in node) return plainText((node as { props: { children?: ReactNode } }).props.children);
  return "";
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  // El hijo es <code class="language-xxx hljs">
  const child = Array.isArray(children) ? children[0] : children;
  const className: string = (child as { props?: { className?: string } })?.props?.className ?? "";
  const lang = /language-([\w+-]+)/.exec(className)?.[1];
  const text = plainText(children).replace(/\n$/, "");

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* portapapeles no disponible */
    }
  }

  const block = (
    <div className="md-code">
      <div className="md-code-bar">
        <span>{lang ?? "texto"}</span>
        <button onClick={() => void copy()}>{copied ? "copiado ✓" : "copiar"}</button>
      </div>
      <pre>{children}</pre>
    </div>
  );
  // Los diagramas se dibujan; si no se puede (a medias, con errores), se ve su código.
  return lang === "mermaid" ? <Mermaid code={text} fallback={block} /> : block;
}

const link: Components["a"] = ({ href, children }) => (
  <a
    href={href}
    title={href}
    onClick={(e) => {
      e.preventDefault();
      if (href && /^(https?:|mailto:)/i.test(href)) void openUrl(href);
    }}
  >
    {children}
  </a>
);

const components: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  a: link,
  table: ({ children }) => (
    <div className="md-table">
      <table>{children}</table>
    </div>
  ),
  // Imágenes remotas: no se cargan solas (privacidad); se muestran como enlace.
  img: ({ src, alt }) => (
    <a
      href={typeof src === "string" ? src : undefined}
      onClick={(e) => {
        e.preventDefault();
        if (typeof src === "string" && /^https?:/i.test(src)) void openUrl(src);
      }}
    >
      🖼 {alt || "imagen"}
    </a>
  ),
};

/** Con `base` (un documento de la tarea en la vista previa): sus imágenes se ven, las relativas
 *  resueltas contra la carpeta del archivo (`pilas-vista`, preview.rs). */
function componentsFor(base: string): Components {
  return {
    ...components,
    img: ({ src, alt }) => {
      const s = typeof src === "string" ? src : "";
      let url = "";
      try {
        url = /^(https?:|data:image\/)/i.test(s) ? s : new URL(s, base).href;
      } catch {
        url = "";
      }
      return url ? <img className="md-img" src={url} alt={alt ?? ""} loading="lazy" /> : <span>🖼 {alt || "imagen"}</span>;
    },
  };
}

const remarkPlugins = [remarkGfm];
const rehypePlugins = [[rehypeHighlight, { detect: false }]] as never;

/**
 * Markdown de los mensajes (GFM: tablas, listas de tareas, tachado; código con resaltado; diagramas
 * Mermaid). No interpreta HTML crudo (react-markdown lo escapa), así que el texto del modelo no puede
 * inyectar HTML. `base`: ver Vista previa (componentsFor).
 */
export const Markdown = memo(function Markdown({ text, base }: { text: string; base?: string }) {
  const comps = useMemo(() => (base ? componentsFor(base) : components), [base]);
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={comps}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
