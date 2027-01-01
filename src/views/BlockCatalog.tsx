/**
 * Ajustes › Bloques de la conversación (F5.3b): cada bloque del catálogo como lo escribe el modelo y
 * como se ve, más lo que lee el modelo. Sale del mismo catálogo (`ui/blocks/spec.ts`), así que siempre
 * está al día: es la página para revisar el sistema de diseño junto con los modelos.
 */
import { Fold } from "../ui";
import { Block } from "../ui/blocks/Blocks";
import { BLOCK_TYPES, CATALOG, promptText, splitBlocks } from "../ui/blocks/spec";

function Rendered({ src }: { src: string }) {
  return (
    <div className="cat-rendered">
      {splitBlocks(src).map((s, i) => (s.kind === "block" ? <Block key={i} seg={s} /> : <p key={i}>{s.text}</p>))}
    </div>
  );
}

export function BlockCatalog() {
  return (
    <>
      <p className="muted small">El modelo dice qué es; Pilas decide cómo se ve. Lo que viene mal escrito se ve como texto normal.</p>
      <div className="block-catalog">
        {BLOCK_TYPES.map((t) => (
          <Fold key={t} label={CATALOG[t].label} value={<span className="mono">:::{t}</span>}>
            <div className="cat-body">
              <pre className="out">{CATALOG[t].example}</pre>
              <Rendered src={CATALOG[t].example} />
              <div className="muted small">Si viene mal escrito:</div>
              <pre className="out">{CATALOG[t].bad}</pre>
              <Rendered src={CATALOG[t].bad} />
            </div>
          </Fold>
        ))}
        <Fold label="Lo que lee el modelo" value="sus instrucciones">
          <pre className="out">{promptText()}</pre>
        </Fold>
      </div>
    </>
  );
}
