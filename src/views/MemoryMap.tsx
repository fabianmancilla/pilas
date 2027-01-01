/**
 * Memoria › Mapa (docs/UX-MEMORIA.md §15.1): las notas como un grafo. Cada punto es una nota; el color,
 * su tema (agrupadas por significado, sin modelo de lenguaje) o su proyecto; las líneas unen las que se
 * parecen. A la derecha, los temas: al elegir uno se resalta, se puede llevar (exportar) o volver
 * etiqueta. Al elegir un punto, la nota con sus vecinas.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent, type WheelEvent as RWheelEvent } from "react";
import { Button, cantRead, Empty, glide, Inline, IconButton, notify, Segmented, StateBadge, useRetry } from "../ui";
import { toastError } from "../components/ui";
import { navigate } from "../nav";
import { memoryGraph, memoryUpdate, SIMILAR_AT, useMemoryStamp, type MemGraph, type MemNote, type MemOverview } from "../work/memory";
import { CarryPanel } from "./MemoryCarry";
import { inScope, KIND_NAME, MergeCard, scopeName } from "./Memory";

const PALETTE = 12;
type ColorBy = "topic" | "project";
type P = { x: number; y: number };

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Acomodo por fuerzas (Fruchterman–Reingold) con un tirón hacia el centro de su grupo: las notas del
 * mismo tema quedan juntas aunque no tengan líneas entre sí. Determinista (misma memoria, mismo mapa).
 */
function layout(ids: string[], group: Map<string, number>, edges: Array<{ a: string; b: string; w: number }>): Map<string, P> {
  const n = ids.length;
  const pos = new Map<string, P>();
  if (!n) return pos;
  const rnd = mulberry32(n * 7919 + edges.length);
  const groups = [...new Set(ids.map((id) => group.get(id) ?? -1))];
  const centers = new Map<number, P>();
  groups.forEach((g, i) => {
    const a = (i / Math.max(1, groups.length)) * Math.PI * 2;
    const r = groups.length > 1 ? 1 : 0;
    centers.set(g, { x: Math.cos(a) * r, y: Math.sin(a) * r });
  });
  const P_ = ids.map((id) => {
    const c = centers.get(group.get(id) ?? -1)!;
    return { x: c.x + (rnd() - 0.5) * 0.6, y: c.y + (rnd() - 0.5) * 0.6 };
  });
  const idx = new Map(ids.map((id, i) => [id, i]));
  const E = edges.map((e) => [idx.get(e.a)!, idx.get(e.b)!, e.w] as const).filter(([a, b]) => a !== undefined && b !== undefined);
  const k = Math.sqrt(4 / n);
  const iters = n > 400 ? 90 : n > 150 ? 160 : 260;
  let temp = 0.25;
  const dx = new Float64Array(n);
  const dy = new Float64Array(n);
  for (let it = 0; it < iters; it++) {
    dx.fill(0);
    dy.fill(0);
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let x = P_[i].x - P_[j].x;
        let y = P_[i].y - P_[j].y;
        let d2 = x * x + y * y;
        if (d2 < 1e-6) {
          x = (rnd() - 0.5) * 0.01;
          y = (rnd() - 0.5) * 0.01;
          d2 = x * x + y * y;
        }
        const f = (k * k) / d2;
        dx[i] += x * f;
        dy[i] += y * f;
        dx[j] -= x * f;
        dy[j] -= y * f;
      }
    }
    for (const [a, b, w] of E) {
      const x = P_[a].x - P_[b].x;
      const y = P_[a].y - P_[b].y;
      const d = Math.sqrt(x * x + y * y) || 1e-3;
      const f = ((d * d) / k) * w;
      dx[a] -= (x / d) * f;
      dy[a] -= (y / d) * f;
      dx[b] += (x / d) * f;
      dy[b] += (y / d) * f;
    }
    for (let i = 0; i < n; i++) {
      const c = centers.get(group.get(ids[i]) ?? -1)!;
      dx[i] += (c.x - P_[i].x) * 0.9 * (1 / k);
      dy[i] += (c.y - P_[i].y) * 0.9 * (1 / k);
      dx[i] -= P_[i].x * 0.05;
      dy[i] -= P_[i].y * 0.05;
      const d = Math.sqrt(dx[i] * dx[i] + dy[i] * dy[i]) || 1;
      const m = Math.min(d, temp);
      P_[i].x += (dx[i] / d) * m;
      P_[i].y += (dy[i] / d) * m;
    }
    temp = Math.max(0.004, temp * 0.97);
  }
  ids.forEach((id, i) => pos.set(id, P_[i]));
  return pos;
}

export function MapTab({ data, scope, onChanged }: { data: MemOverview; scope: string; onChanged: () => void }) {
  const stamp = useMemoryStamp();
  const [graph, setGraph] = useState<MemGraph | null>(null);
  const { error, setError, n: again, retry } = useRetry();
  const [colorBy, setColorBy] = useState<ColorBy>("topic");
  const [topic, setTopic] = useState<number | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  // En una sola columna la nota abre debajo del mapa: se trae a la vista (al lado, ya se ve y no mueve nada).
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => void (selected && card.current?.scrollIntoView({ block: "nearest", behavior: glide() })), [selected]);
  const [carry, setCarry] = useState<{ ids: string[]; title: string } | null>(null);
  const [tagging, setTagging] = useState("");
  // Grafo local (doble clic en una nota): solo ella y sus vecinas a dos pasos. Pasar el ratón resalta vecinas.
  const [local, setLocal] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  // Filtros: qué notas se ven (todas, solo las nuevas o solo las que están en duda) y si se ven las líneas.
  const [only, setOnly] = useState<"all" | "new" | "doubt">("all");
  const [lines, setLines] = useState(true);
  const [merging, setMerging] = useState<string[] | null>(null);
  useEffect(() => {
    let alive = true;
    memoryGraph().then(
      (g) => {
        if (!alive) return;
        setGraph(g);
        setError(null);
      },
      (e) => alive && setError(cantRead("el mapa", e)),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stamp, again]);
  useEffect(() => {
    setTopic(null);
    setSelected(null);
    setLocal(null);
    setMerging(null);
  }, [scope]);

  const notes = useMemo(() => data.notes.filter((n) => n.kind !== "episode" && n.state !== "archived" && inScope(n, scope === "trash" ? "all" : scope)), [data, scope]);
  const byId = useMemo(() => new Map(notes.map((n) => [n.id, n])), [notes]);
  const placed = useMemo(() => notes.filter((n) => graph && graph.assign[n.id] !== undefined), [notes, graph]);
  const edges = useMemo(() => {
    if (!graph) return [];
    const out = graph.similar.filter((p) => byId.has(p.a) && byId.has(p.b)).map((p) => ({ a: p.a, b: p.b, w: Math.max(0.2, (p.score - graph.threshold) / (1 - graph.threshold)) * 1.5 + 0.3, score: p.score, distinct: p.distinct }));
    return out;
  }, [graph, byId]);
  // Colores: tema (del mapa) o proyecto (alcance).
  const scopeIndex = useMemo(() => {
    const names = [...new Set(placed.map((n) => scopeName(n, data)))].sort();
    return new Map(names.map((s, i) => [s, i]));
  }, [placed, data]);
  const groupOf = useMemo(() => {
    const m = new Map<string, number>();
    for (const n of placed) m.set(n.id, colorBy === "topic" ? (graph?.assign[n.id] ?? -1) : (scopeIndex.get(scopeName(n, data)) ?? -1));
    return m;
  }, [placed, colorBy, graph, scopeIndex, data]);
  const shown = useMemo(() => {
    if (!local) return placed;
    const keep = new Set([local]);
    for (let hop = 0; hop < 2; hop++) {
      const frontier = [...keep];
      for (const e of edges) {
        if (frontier.includes(e.a)) keep.add(e.b);
        if (frontier.includes(e.b)) keep.add(e.a);
      }
    }
    return placed.filter((n) => keep.has(n.id));
  }, [local, placed, edges]);
  const shownEdges = useMemo(() => {
    const ids = new Set(shown.map((n) => n.id));
    return edges.filter((e) => ids.has(e.a) && ids.has(e.b));
  }, [shown, edges]);
  const pos = useMemo(() => layout(shown.map((n) => n.id), groupOf, shownEdges), [shown, groupOf, shownEdges]);
  // El filtro no vuelve a acomodar el mapa: cada nota se queda donde estaba y las demás se esconden.
  const visible = useMemo(() => (only === "all" ? shown : shown.filter((n) => n.state === only)), [shown, only]);
  const visibleEdges = useMemo(() => {
    if (!lines) return [];
    const ids = new Set(visible.map((n) => n.id));
    return shownEdges.filter((e) => ids.has(e.a) && ids.has(e.b));
  }, [visible, shownEdges, lines]);
  const counts = useMemo(() => ({ new: shown.filter((n) => n.state === "new").length, doubt: shown.filter((n) => n.state === "doubt").length }), [shown]);

  const topics = useMemo(() => {
    if (!graph) return [];
    const count = new Map<number, number>();
    for (const n of placed) count.set(graph.assign[n.id], (count.get(graph.assign[n.id]) ?? 0) + 1);
    return graph.topics.filter((t) => count.get(t.id)).map((t) => ({ ...t, here: count.get(t.id)! }));
  }, [graph, placed]);
  const scopesLegend = useMemo(() => [...scopeIndex.entries()].map(([name, i]) => ({ name, i, n: placed.filter((x) => scopeName(x, data) === name).length })), [scopeIndex, placed, data]);
  const neighbors = useMemo(() => {
    if (!selected) return [];
    return edges
      .filter((e) => e.a === selected || e.b === selected)
      .map((e) => ({ id: e.a === selected ? e.b : e.a, score: e.score, distinct: e.distinct }))
      .sort((a, b) => b.score - a.score);
  }, [selected, edges]);
  const topicIds = (t: number) => placed.filter((n) => graph!.assign[n.id] === t).map((n) => n.id);

  const tagTopic = async (t: number, tag: string) => {
    const clean = tag.trim();
    if (!clean) return;
    try {
      const ids = topicIds(t);
      for (const id of ids) {
        const n = byId.get(id)!;
        if (!n.tags.includes(clean.toLowerCase())) await memoryUpdate(id, { tags: [...n.tags, clean] });
      }
      setTagging("");
      onChanged();
      notify(`#${clean.toLowerCase().replace(/\s+/g, "-")} en ${ids.length === 1 ? "1 nota: ahora puedes filtrarla y llevarla" : `${ids.length} notas: ahora puedes filtrarlas y llevarlas`} por etiqueta`);
    } catch (e) {
      toastError(e);
    }
  };

  if (error) return <Empty error={error} onRetry={retry} />;
  if (!graph) return <div className="mm-scroll scroll"><div className="mm-inner"><p className="mm-loading">Acomodando el mapa…</p></div></div>;

  const sel = selected ? byId.get(selected) : undefined;
  const around = (id: string) => [id, ...edges.filter((e) => e.a === id || e.b === id).map((e) => (e.a === id ? e.b : e.a))];
  const lit = new Set<string>(selected ? [selected, ...neighbors.map((x) => x.id)] : topic !== null ? topicIds(topic) : hover ? around(hover) : []);
  const missing = notes.length - placed.length;

  return (
    <div className="mm-scroll scroll">
      <div className="mm-inner mm-inner--wide">
        <div className="mm-map-bar">
          <span className="mm-why">
            {placed.length} {placed.length === 1 ? "nota" : "notas"} · {topics.length} {topics.length === 1 ? "tema" : "temas"} · {edges.length} {edges.length === 1 ? "par parecido" : "pares parecidos"}
            {missing > 0 && ` · ${missing} sin vector (no aparecen)`}
          </span>
          {local && (
            <span className="mm-local">
              Solo alrededor de «{(byId.get(local)?.text ?? "").slice(0, 40)}{(byId.get(local)?.text.length ?? 0) > 40 ? "…" : ""}»
              <button type="button" className="linkbtn" onClick={() => setLocal(null)}>
                ver todo
              </button>
            </span>
          )}
          <span className="rule" />
          <Segmented
            size="sm"
            label="Qué notas se ven"
            value={only}
            onChange={(v) => {
              setOnly(v);
              setSelected(null);
            }}
            options={[
              { value: "all", label: "Todas" },
              { value: "new", label: `Nuevas ${counts.new}`, title: "Lo que Pilas guardó hace poco y nadie revisó" },
              { value: "doubt", label: `En duda ${counts.doubt}`, title: "Lo que ya no entra solo: su archivo no está, nadie la confirmó en 90 días o no ayudó" },
            ]}
          />
          <Button
            size="sm"
            variant="ghost"
            icon="graph"
            className={lines ? "is-pressed" : undefined}
            aria-pressed={lines}
            title={lines ? "Esconder las líneas entre notas parecidas" : "Ver las líneas entre notas parecidas"}
            onClick={() => setLines((v) => !v)}
          >
            Líneas
          </Button>
          <span className="mm-colorby">
            <span className="mm-why">Color por</span>
            <Segmented
            label="Color por"
            value={colorBy}
            onChange={setColorBy}
            options={[
              { value: "topic", label: "Tema" },
              { value: "project", label: "Proyecto" },
            ]}
            />
          </span>
        </div>
        {carry && <CarryPanel data={data} ids={carry.ids} title={carry.title} onClose={() => setCarry(null)} />}
        {merging && (
          <MergeCard
            key={merging.join()}
            data={data}
            ids={merging}
            onClose={() => setMerging(null)}
            onChanged={() => {
              setSelected(null);
              onChanged();
            }}
          />
        )}
        {placed.length < 3 ? (
          <Empty icon="mem" title={notes.length === 0 ? "Aún no hay notas en este alcance" : "Faltan notas para dibujar el mapa"}>
            {notes.length === 0
              ? "El mapa junta las notas que se parecen: aparece cuando hay al menos tres."
              : "Hacen falta al menos tres con su significado calculado; eso pasa solo, cuando el modelo que busca por significado está listo."}
          </Empty>
        ) : (
          <div className="mm-map">
            {visible.length === 0 && <p className="mm-map-none">{only === "doubt" ? "Nada en duda aquí." : "Nada nuevo por revisar aquí."}</p>}
            <Graph
              notes={visible}
              pos={pos}
              edges={visibleEdges}
              merged={graph.merged}
              color={(id) => groupOf.get(id) ?? -1}
              lit={lit}
              selected={selected}
              onPick={(id) => {
                setSelected(id);
                if (id) setTopic(null);
              }}
              onHover={setHover}
              onLocal={(id) => {
                setLocal(id);
                setSelected(id);
                setTopic(null);
              }}
            />
            <aside className="mm-map-side">
              {sel ? (
                <div className="surface mm-map-note" ref={card}>
                  <div className="mm-card-head">
                    <span className={`mm-swatch c${(groupOf.get(sel.id) ?? 0) % PALETTE}`} aria-hidden="true" />
                    <span className="mm-why">
                      {KIND_NAME[sel.kind]} · {scopeName(sel, data)}
                    </span>
                    <span className="rule" />
                    <IconButton icon="x" label="Soltar" onClick={() => setSelected(null)} />
                  </div>
                  <p className="mm-map-text"><Inline text={sel.text} /></p>
                  <p className="mm-why">
                    {topics.find((t) => t.id === graph.assign[sel.id])?.label && <>Tema: {topics.find((t) => t.id === graph.assign[sel.id])!.label} · </>}
                    usada {sel.uses} {sel.uses === 1 ? "vez" : "veces"}
                  </p>
                  <div className="mm-row-actions">
                    {local !== sel.id && neighbors.length > 0 && (
                      <Button size="sm" variant="ghost" icon="graph" onClick={() => setLocal(sel.id)} title="Doble clic en un punto hace lo mismo">
                        Solo sus vecinas
                      </Button>
                    )}
                    <Button size="sm" onClick={() => navigate({ kind: "memory", tab: "know", scope, note: sel.id })}>
                      Abrir
                    </Button>
                  </div>
                  {neighbors.length > 0 && (
                    <>
                      <h3 className="mm-side-h">Se parece a</h3>
                      <ul className="mm-neigh">
                        {neighbors.slice(0, 8).map((x) => (
                          <li key={x.id}>
                            <button type="button" className="mm-tl-link" onClick={() => setSelected(x.id)}>
                              <Inline text={byId.get(x.id)?.text ?? ""} />
                            </button>
                            <span className="mm-why">{Math.round(x.score * 100)} %</span>
                            {/* Casi lo mismo: unirlas desde aquí (con el texto que quede a la vista antes de guardar). */}
                            {x.score >= SIMILAR_AT && !x.distinct && (
                              <Button size="sm" variant="ghost" icon="merge" title="Dicen casi lo mismo: unirlas en una" onClick={() => setMerging([sel.id, x.id])}>
                                Unir…
                              </Button>
                            )}
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </div>
              ) : colorBy === "topic" ? (
                <>
                  <h3 className="mm-side-h">Temas</h3>
                  <p className="mm-hint">Agrupadas por lo que dicen. Elige uno para verlo, llevarlo o volverlo etiqueta.</p>
                  <ul className="mm-topics">
                    {topics.map((t) => (
                      <li key={t.id} className={topic === t.id ? "is-on" : undefined}>
                        <button type="button" className="mm-topic" aria-pressed={topic === t.id} onClick={() => setTopic((v) => (v === t.id ? null : t.id))}>
                          <span className={`mm-swatch c${t.id % PALETTE}`} aria-hidden="true" />
                          <span className="mm-topic-name">{t.label}</span>
                          <span className="mm-scope-n">{t.here}</span>
                        </button>
                        {topic === t.id && (
                          <div className="mm-topic-actions">
                            <Button size="sm" icon="upload" onClick={() => setCarry({ ids: topicIds(t.id), title: `Memoria · ${t.words.slice(0, 2).join(" y ") || "tema"}` })}>
                              Llevar
                            </Button>
                            <input
                              className="well mm-selbar-tag"
                              value={tagging}
                              placeholder={t.words[0] ?? "etiqueta"}
                              onChange={(e) => setTagging(e.target.value)}
                              onKeyDown={(e) => e.key === "Enter" && void tagTopic(t.id, tagging || t.words[0] || "")}
                              aria-label="Etiqueta para este tema"
                            />
                            <Button size="sm" variant="ghost" icon="tag" onClick={() => void tagTopic(t.id, tagging || t.words[0] || "")}>
                              Etiquetar
                            </Button>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <>
                  <h3 className="mm-side-h">Proyectos</h3>
                  <ul className="mm-topics">
                    {scopesLegend.map((s) => (
                      <li key={s.name}>
                        <span className="mm-topic">
                          <span className={`mm-swatch c${s.i % PALETTE}`} aria-hidden="true" />
                          <span className="mm-topic-name">{s.name}</span>
                          <span className="mm-scope-n">{s.n}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                  <p className="mm-hint">Líneas entre proyectos distintos: algo que quizá vale para todo.</p>
                </>
              )}
            </aside>
          </div>
        )}
      </div>
    </div>
  );
}

function Graph({
  notes,
  pos,
  edges,
  merged,
  color,
  lit,
  selected,
  onPick,
  onHover,
  onLocal,
}: {
  notes: MemNote[];
  pos: Map<string, P>;
  edges: Array<{ a: string; b: string; score: number; w: number }>;
  merged: Array<{ from: string; into: string }>;
  color: (id: string) => number;
  lit: Set<string>;
  selected: string | null;
  onPick: (id: string | null) => void;
  onHover: (id: string | null) => void;
  onLocal: (id: string) => void;
}) {
  const W = 1000;
  // El alto del dibujo sale de su caja: lo que arrastras va con el puntero.
  const [H, setH] = useState(640);
  const pad = 40;
  // Coordenadas del acomodo → del dibujo.
  const box = useMemo(() => {
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    for (const p of pos.values()) {
      x0 = Math.min(x0, p.x);
      y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x);
      y1 = Math.max(y1, p.y);
    }
    // Llena el dibujo, estirándolo a lo más 1.6 veces de un lado: lo que dice el mapa es quién queda cerca de quién.
    const kx = (W - pad * 2) / (x1 - x0 || 1), ky = (H - pad * 2) / (y1 - y0 || 1), top = Math.min(kx, ky) * 1.6;
    const sx = Math.min(kx, top), sy = Math.min(ky, top);
    return { x0, y0, sx, sy, ox: (W - (x1 - x0) * sx) / 2, oy: (H - (y1 - y0) * sy) / 2 };
  }, [pos, H]);
  const at = (id: string) => {
    const p = pos.get(id)!;
    return { x: (p.x - box.x0) * box.sx + box.ox, y: (p.y - box.y0) * box.sy + box.oy };
  };
  const [view, setView] = useState({ x: 0, y: 0, w: W });
  const tall = (view.w * H) / W;
  useEffect(() => {
    setView({ x: 0, y: 0, w: W });
  }, [pos]);
  const drag = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    const el = svg.current!;
    const fit = () => {
      const r = el.getBoundingClientRect();
      if (r.width) setH(Math.round((W * r.height) / r.width));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const toView = (clientX: number, clientY: number) => {
    const r = svg.current!.getBoundingClientRect();
    return { x: view.x + ((clientX - r.left) / r.width) * view.w, y: view.y + ((clientY - r.top) / r.height) * tall };
  };
  const onWheel = (e: RWheelEvent) => {
    const f = e.deltaY > 0 ? 1.15 : 1 / 1.15;
    const p = toView(e.clientX, e.clientY);
    const w = Math.min(W * 2, Math.max(W / 8, view.w * f));
    setView({ x: p.x - ((p.x - view.x) / view.w) * w, y: p.y - ((p.y - view.y) / view.w) * w, w });
  };
  const onDown = (e: RPointerEvent) => {
    drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false };
  };
  const onMove = (e: RPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    if (!e.buttons) return void (drag.current = null); // soltó fuera, sin haber arrastrado
    if (!d.moved) {
      if (Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) <= 3) return;
      d.moved = true;
      // Se captura al arrastrar y no al apretar: con el puntero capturado, soltar ya no dice sobre qué punto fue.
      svg.current!.setPointerCapture(e.pointerId);
    }
    const r = svg.current!.getBoundingClientRect();
    const dx = ((e.clientX - d.x) / r.width) * view.w;
    const dy = ((e.clientY - d.y) / r.height) * tall;
    setView((v) => ({ ...v, x: d.vx - dx, y: d.vy - dy }));
  };
  const onUp = (e: RPointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (d && !d.moved) {
      const id = (e.target as Element).closest?.("[data-id]")?.getAttribute("data-id");
      onPick(id ?? null);
    }
  };
  const dim = lit.size > 0;
  const zoom = W / view.w;
  const r = (n: MemNote) => (11 + Math.min(12, Math.sqrt(n.uses) * 3)) / Math.sqrt(zoom);
  const ids = new Set(notes.map((n) => n.id));

  return (
    <div className="mm-graph">
      <svg
        ref={svg}
        viewBox={`${view.x} ${view.y} ${view.w} ${tall}`}
        role="img"
        aria-label={`Mapa de ${notes.length} ${notes.length === 1 ? "nota" : "notas"}`}
        onWheel={onWheel}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onMouseOver={(e) => {
          if (drag.current) return;
          onHover((e.target as Element).closest?.("[data-id]")?.getAttribute("data-id") ?? null);
        }}
        onMouseLeave={() => onHover(null)}
        onDoubleClick={(e) => {
          const id = (e.target as Element).closest?.("[data-id]")?.getAttribute("data-id");
          if (id) onLocal(id);
        }}
      >
        <g className="mm-edges">
          {edges.map((e) => {
            const a = at(e.a);
            const b = at(e.b);
            const on = !dim || (lit.has(e.a) && lit.has(e.b));
            return <line key={`${e.a}|${e.b}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y} className={on ? undefined : "is-dim"} style={{ strokeWidth: (1.2 + e.w * 1.6) / Math.sqrt(zoom) }} />;
          })}
          {merged
            .filter((m) => ids.has(m.from) && ids.has(m.into))
            .map((m) => {
              const a = at(m.from);
              const b = at(m.into);
              return <line key={`m${m.from}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y} className="is-merged" />;
            })}
        </g>
        <g className="mm-nodes">
          {notes.map((n) => {
            const p = at(n.id);
            const on = !dim || lit.has(n.id);
            return (
              <circle
                key={n.id}
                data-id={n.id}
                cx={p.x}
                cy={p.y}
                r={r(n)}
                className={`c${((color(n.id) % PALETTE) + PALETTE) % PALETTE}${on ? "" : " is-dim"}${selected === n.id ? " is-sel" : ""}${n.state === "pending" || n.state === "doubt" ? " is-doubt" : ""}${n.kind === "lesson" ? " is-lesson" : ""}`}
              >
                <title>{`${KIND_NAME[n.kind]}: ${n.text.length > 160 ? `${n.text.slice(0, 160)}…` : n.text}`}</title>
              </circle>
            );
          })}
        </g>
      </svg>
      <div className="mm-graph-legend">
        <span>
          <svg width="10" height="10" aria-hidden="true">
            <circle cx="5" cy="5" r="4" className="c0" />
          </svg>
          dato
        </span>
        <span>
          <svg width="10" height="10" aria-hidden="true">
            <circle cx="5" cy="5" r="4" className="c0 is-lesson" />
          </svg>
          lección
        </span>
        <span>tamaño = cuánto se usa</span>
        <span>rueda = acercar · arrastrar = mover · doble clic = solo sus vecinas</span>
        {(view.w !== W || view.x !== 0 || view.y !== 0) && (
          <button type="button" className="linkbtn" onClick={() => setView({ x: 0, y: 0, w: W })}>
            ver todo
          </button>
        )}
      </div>
      {selected === null && lit.size === 0 && <StateBadgeHint />}
    </div>
  );
}

function StateBadgeHint() {
  return (
    <span className="mm-graph-hint">
      <StateBadge tone="routine">Elige un punto</StateBadge>
    </span>
  );
}
