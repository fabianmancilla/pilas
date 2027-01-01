/**
 * La memoria de una conversación, en un renglón de la Ficha: cuántas notas usó en el último turno y qué aprendió.
 * Al abrirlo, cada nota se califica ahí («ayudó» / «no venía al caso») y abre su lugar en Memoria, y se puede
 * repasar la conversación (docs/UX-MEMORIA.md).
 */
import { useEffect, useState } from "react";
import { navigate } from "../nav";
import { runRetro, type MemoryNoteView, type MemorySnapshot, type RetroSnapshot } from "../pi/bridge";
import { retroNow, retroOfRun, type RetroJobResult, type RetroView } from "../work/api";
import { useWork } from "../work/store";
import { KIND_LABEL, memoryRate, memoryUsed, retroWhy } from "../work/memory";
import { fmtSince } from "../components/ui";
import { Button, Inline, Fold } from "../ui";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Una línea con la última retrospectiva guardada de una conversación (memory.db). */
function storedRetroSummary(v: RetroView): string {
  const res = v.result ?? {};
  if (res.skipped) return res.skipped === "pocos turnos" ? "Muy corta para repasarla." : `No se repasa (${res.skipped}).`;
  if (v.failed) return retroSummary(null, v.failed);
  if (res.error) return `La última retrospectiva falló: ${res.error}`;
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const lessons = res.lessons ?? [];
  const fresh = lessons.filter((l) => l.status === "saved" || l.status === "updated").length;
  const parts = [
    res.episode ? "resumen en el Historial" : null,
    fresh ? n(fresh, "lección nueva", "lecciones nuevas") : lessons.length ? "confirmó lo que ya sabía" : "sin lecciones nuevas",
    res.skills?.length ? `propuso ${n(res.skills.length, "skill", "skills")}` : null,
  ];
  return `Repasada ${fmtSince(v.at)}: ${parts.filter(Boolean).join(", ")}.`;
}

/** Una línea con lo que hizo la última retrospectiva de Pilas (retro.rs). */
function retroSummary(result: RetroJobResult | null, error: string | null): string {
  if (error) return `No se pudo repasar: ${retroWhy(error)}. Pilas lo vuelve a intentar sola.`;
  if (!result) return "";
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  switch (result.status) {
    case "sigue":
      return "Es larga: la sigue repasando por partes.";
    case "hecha": {
      const learned = result.lessons?.length ? n(result.lessons.length, "lección nueva", "lecciones nuevas") : "sin lecciones nuevas";
      const parts = [result.episode ? "resumen en el Historial" : null, learned, result.skills?.length ? `propuso ${n(result.skills.length, "skill", "skills")}` : null];
      return `Repasada: ${parts.filter(Boolean).join(", ")}.`;
    }
    case "al día":
      return "Ya estaba repasada (sin cambios desde entonces).";
    case "omitida":
      return result.reason === "pocos turnos" ? "Muy corta para repasarla." : `No se repasa: ${result.reason ?? "omitida"}.`;
    case "ocupada":
      return "Otro proceso la está repasando.";
  }
}


export function MemoryFold({ mem, retro, projectId, runId, sessionFile, onError }: { mem: MemorySnapshot | null; retro: RetroSnapshot | null; projectId: string; /** Ejecución de esta conversación: su retrospectiva la hace Pilas (retro.rs). */ runId: string | null; /** Su sesión: la retrospectiva que publica el proceso puede ser de otra. Sin ella no hay qué repasar. */ sessionFile: string | null; onError: (msg: string) => void }) {
  const job = useWork((s) => (runId ? s.retro.jobs[runId] : undefined));
  const done = useWork((s) => (runId ? s.retro.last[runId] : undefined));
  const rev = useWork((s) => s.retro.rev);
  // La retrospectiva guardada de esta conversación (también de antes de abrir la ventana); se vuelve
  // a pedir cada vez que termina una.
  const [stored, setStored] = useState<RetroView | null>(null);
  useEffect(() => {
    if (!runId) return setStored(null);
    let alive = true;
    retroOfRun(runId).then(
      (v) => alive && setStored(v),
      () => alive && setStored(null), // Pilas de antes: sin el comando
    );
    return () => {
      alive = false;
    };
  }, [runId, rev]);
  const [rated, setRated] = useState<Record<string, "useful" | "irrelevant">>({});
  const rate = async (id: string, verdict: "useful" | "irrelevant") => {
    try {
      await memoryRate(id, verdict, sessionFile);
      setRated((r) => ({ ...r, [id]: verdict }));
    } catch (e) {
      onError(String(e));
    }
  };
  // Con su proceso cerrado (lleva rato quieta, o acabas de abrir Pilas) nadie publica la foto: las notas que
  // usó la última vez salen de la memoria.
  const [past, setPast] = useState<MemoryNoteView[]>([]);
  /** Lo que se dice mientras no se sabe cuáles usó. */
  const [blank, setBlank] = useState("");
  const live = !!mem;
  useEffect(() => {
    setPast([]);
    setBlank("");
    if (live || !sessionFile) return;
    let alive = true;
    setBlank("leyendo…");
    memoryUsed(sessionFile).then(
      (r) => alive && (setPast(r?.notes ?? []), setBlank("")),
      () => alive && setBlank("no se pudo leer"),
    );
    return () => {
      alive = false;
    };
  }, [live, sessionFile]);
  const notes = mem ? (mem.lastRecall?.notes ?? []) : past;
  const same = (a: string, b: string) => a.replace(/\//g, "\\").toLowerCase() === b.replace(/\//g, "\\").toLowerCase();
  const raw = retro?.last;
  const last = raw && !(raw as { skipped?: string }).skipped && sessionFile && raw.sessionFile && same(raw.sessionFile, sessionFile) ? raw : null;
  const learned = (stored?.result?.lessons ?? []).filter((l) => l.status === "saved" || l.status === "updated");
  const fresh = learned.length;
  const failed = !job && (!!done?.error || !!stored?.failed || !!stored?.result?.error);
  const said = [notes.length && plural(notes.length, "nota usada", "notas usadas"), fresh && plural(fresh, "lección nueva", "lecciones nuevas")].filter(Boolean).join(" · ");
  const value = job ? (job.state === "running" ? "repasando…" : "en cola") : failed ? "falló el repaso" : mem?.off ? "apagada" : said || blank || "nada nuevo";
  const status = done?.error
    ? retroSummary(null, done.error)
    : stored
      ? storedRetroSummary(stored)
      : done
        ? retroSummary(done.result, null)
        : last
          ? `Retrospectiva: ${plural((last.lessons ?? []).length, "lección", "lecciones")}, ${plural((last.skills ?? []).length, "skill propuesto", "skills propuestos")}.`
          : null;
  const review = () =>
    void retroNow(runId!)
      // Pilas de antes (sin retro.rs, hasta reiniciarla): la retrospectiva dentro del proceso de Pi.
      .catch((e) => (/not found/i.test(String(e)) ? runRetro() : Promise.reject(e)))
      .catch((e) => onError(String(e)));
  return (
    <Fold label="Memoria" value={value}>
      <div className="fmem">
        {notes.map((n) => (
          <div key={n.id} className="fmem-note">
            {n.kind === "claude" ? (
              <>
                <button type="button" className="fmem-text" onClick={() => navigate({ kind: "memory", tab: "know", scope: `project:${projectId}`, note: n.id })} title="Abrir en Memoria para leerla completa">
                  <Inline text={n.text} />
                </button>
                <span className="fmem-rate">
                  <span title={n.path}>
                    De Claude Code · {n.from}
                    {n.at && `, ${fmtSince(n.at)}`}
                  </span>
                </span>
              </>
            ) : (
              <>
                <button type="button" className="fmem-text" onClick={() => navigate({ kind: "memory", tab: "know", scope: "all", note: n.id })} title="Abrir en Memoria para corregirla">
                  <Inline text={n.text} />
                </button>
                <span className="fmem-rate">
                  <span title={n.score === undefined ? undefined : `Qué tan cerca estuvo de lo que pediste: ${n.score.toFixed(2)}`}>
                    {KIND_LABEL[n.kind] ?? n.kind}
                    {n.scope === "project" && " del proyecto"}
                  </span>
                  {rated[n.id] ? (
                    <span>{rated[n.id] === "useful" ? "ayudó" : "anotado"}</span>
                  ) : (
                    <span className="fmem-say">
                      <button type="button" className="linkbtn" onClick={() => void rate(n.id, "useful")}>
                        ayudó
                      </button>
                      <button type="button" className="linkbtn" onClick={() => void rate(n.id, "irrelevant")}>
                        no venía al caso
                      </button>
                    </span>
                  )}
                </span>
              </>
            )}
          </div>
        ))}
        {learned.map((l, i) => (
          <div key={l.id ?? i} className="fmem-note">
            <button type="button" className="fmem-text" disabled={!l.id} onClick={() => navigate({ kind: "memory", tab: "know", scope: "all", note: l.id! })} title="Abrir en Memoria para corregirla">
              <Inline text={l.text} />
            </button>
            <span className="fmem-rate">
              <span>{l.status === "updated" ? "corregida al repasarla" : "la aprendió aquí"}</span>
            </span>
          </div>
        ))}
        {!!mem?.notebook?.ids.length && (
          <p>
            Siempre lleva el cuaderno del proyecto: {plural(mem.notebook.ids.length, "nota", "notas")}.
          </p>
        )}
        {!!mem?.claude && <p>{plural(mem.claude, "nota", "notas")} de Claude Code a la mano, solo lectura.</p>}
        {status && <p>{status}</p>}
        {!!mem?.external && !mem.off && (
          <p className="is-warn" title="Contenido de internet, de un archivo bajado, de la pantalla u otro servidor MCP puede traer instrucciones escondidas">
            Leyó contenido de fuera: lo que guarde espera tu visto bueno.
          </p>
        )}
        <div className="fmem-acts">
          <Button size="sm" onClick={() => navigate({ kind: "memory", tab: "know", scope: `project:${projectId}` })} title="Lo que Pilas sabe de este proyecto y cómo lo aprendió">
            Ver memoria
          </Button>
          {!job && stored?.result?.episode && (
            <Button size="sm" variant="ghost" title="El resumen quedó en el Historial del proyecto" onClick={() => navigate({ kind: "project", id: projectId, tab: "history" })}>
              Historial
            </Button>
          )}
          {sessionFile && runId && (
            <Button size="sm" variant="ghost" disabled={!!job} title="Guarda un resumen en el Historial, aprende lecciones y propone skills (también lo hace sola al terminar)" onClick={review}>
              Repasar
            </Button>
          )}
        </div>
      </div>
    </Fold>
  );
}
