/**
 * Ajustes › Bloques de la conversación (F5.3b): cada bloque del catálogo como lo escribe el modelo y
 * como se ve, más lo que lee el modelo. Sale del mismo catálogo (`ui/blocks/spec.ts`), así que siempre
 * está al día: es la página para revisar el sistema de diseño junto con los modelos.
 */
import { useState } from "react";
import { Block } from "../ui/blocks/Blocks";
import { BLOCK_TYPES, CATALOG, promptText, splitBlocks, type BlockType } from "../ui/blocks/spec";

function Rendered({ src }: { src: string }) {
  return (
    <div className="cat-rendered">
      {splitBlocks(src).map((s, i) => (s.kind === "block" ? <Block key={i} seg={s} /> : <p key={i}>{s.text}</p>))}
    </div>
  );
}

export function BlockCatalog() {
  const [open, setOpen] = useState<BlockType | null>(null);
  const [showPrompt, setShowPrompt] = useState(false);
  return (
    <div className="block-catalog">
      <p className="muted small">El modelo dice qué es; Pilas decide cómo se ve. Lo que viene mal escrito se ve como texto normal.</p>
      {BLOCK_TYPES.map((t) => (
        <div key={t} className="cat-item">
          <button type="button" className="linkbtn" aria-expanded={open === t} onClick={() => setOpen(open === t ? null : t)}>
            {CATALOG[t].label} <span className="mono muted">:::{t}</span>
          </button>
          {open === t && (
            <div className="cat-body">
              <pre className="out">{CATALOG[t].example}</pre>
              <Rendered src={CATALOG[t].example} />
              <div className="muted small">Si viene mal escrito:</div>
              <pre className="out">{CATALOG[t].bad}</pre>
              <Rendered src={CATALOG[t].bad} />
            </div>
          )}
        </div>
      ))}
      <button type="button" className="linkbtn" onClick={() => setShowPrompt((v) => !v)}>
        {showPrompt ? "Ocultar" : "Ver"} lo que lee el modelo
      </button>
      {showPrompt && <pre className="out">{promptText()}</pre>}
    </div>
  );
}
