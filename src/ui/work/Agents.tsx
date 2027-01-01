/**
 * Subagentes en la conversación (docs/UX-CONVERSACION.md §12): una tarjeta por subagente, donde lo
 * lanzó el modelo. Su figura lleva el estado en la esquina; junto, su nombre, el encargo y cuánto lleva;
 * debajo, un renglón con lo que hace ahora, que al terminar se vuelve lo que entregó. Abre sus pasos con
 * la hora de cada uno. «Corregir» y «Detener» viven en la tarjeta (sin ventanas encima).
 *
 * De dónde sale cada cosa: la llamada a `Agent` (siempre está, también en conversaciones viejas), la
 * foto en vivo de `pilas-bridge.ts` (estado, tokens, archivo de su conversación) y lo que pi-subagents
 * guardó al terminar (`subagents:record`, leído con la sesión). Los pasos salen de su propio archivo.
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Button } from "../Button";
import { AgentFigure } from "../AgentFigure";
import { Filo } from "../Badge";
import { Icon, type IconName } from "../icons";
import { useSmoothHeight, refuse } from "../motion";
import { focusHere } from "../focus";
import { steerSubagent, stopSubagent, type SubagentView } from "../../pi/bridge";
import type { Item, SubagentRecord } from "../../pi/store";
import { fmtUsd } from "../../work/api";
import { agentFace, type Figure } from "../../work/figures";
import { tokensText } from "../../work/load";
import { usePrices, type Prices } from "../../work/billing";
import { modelName, useAgentList } from "../../work/workers";
import { notify } from "../toast";
import { claudeCall } from "./claudeCall";
import { describeTool, plain } from "./describe";
import type { Step, ToolItem } from "./group";
import { agoShort, clock, hm, hms, span, whenAt, whenRange } from "./time";

/** «13:43–13:58 · 15 min», o «13:43 · 24 s» si fue en el mismo minuto. */
export const fromTo = (a: number, b: number) => `${whenRange(a, b)} · ${span(b - a)}`;
import { useSubagentSteps } from "./subagentSteps";
import { useTick } from "./tick";
import { Inline, plainPreview, StepRow } from "./Work";

/** `wait`: espera lugar para empezar (en cola). `stop`: lo detuviste tú (no es una falla). */
export type AgentState = "run" | "wait" | "done" | "fail" | "stop";

/** Lo que se sabe de un subagente, juntando la llamada, la foto en vivo y lo guardado. */
export type AgentInfo = {
  id: string | null;
  key: string;
  label: string;
  desc: string;
  state: AgentState;
  start: number;
  end?: number;
  model?: string;
  result?: string;
  error?: string;
  sessionFile?: string;
  lastSteer?: string;
  /** Cuándo dio su última señal (`lastAt` de pilas-bridge.ts). */
  pulse?: number;
  /** Un comando de fondo (Claude Code): sin pasos ni «Corregir». */
  command: boolean;
  /** Se le puede corregir el rumbo (los de Claude Code no). */
  canSteer: boolean;
  /** Claude Code lanzado por otro modelo: su avance llega con la llamada, no en un archivo. */
  lines?: string[];
  turns?: number;
  /** Lo que va gastando: «48 mil tokens · $0.12». */
  spent?: string;
};

const STOPPED = new Set(["stopped", "aborted"]);

/** «Agent completed in 6.2s (1 tool uses, 311 token).\n\n<resultado>» → el resultado. */
const resultOf = (output: string) => output.replace(/^Agent [^\n]*\n+/, "").trim();

export function agentInfos(tools: ToolItem[], live: SubagentView[], records: Record<string, SubagentRecord>, pays?: Prices["pays"]): AgentInfo[] {
  const claimed = new Set<string>();
  return tools.map((t) => {
    if (t.name === "claude_code") {
      const c = claudeCall(t);
      const state: AgentState = t.status === "running" ? "run" : t.status === "error" ? (/cancelado/i.test(t.output) ? "stop" : "fail") : "done";
      return {
        id: null,
        key: t.id,
        label: "Claude Code",
        desc: c.desc,
        state,
        start: t.startedAt,
        end: state === "run" ? undefined : t.durationMs ? t.startedAt + t.durationMs : undefined,
        model: c.model,
        result: c.result,
        error: state === "fail" ? t.output : undefined,
        command: false,
        canSteer: false,
        lines: c.lines,
        turns: c.turns,
      };
    }
    const detailId = typeof t.details?.agentId === "string" ? (t.details.agentId as string) : null;
    const desc = String(t.args.description ?? "");
    let v = detailId ? live.find((a) => a.id === detailId) : undefined;
    // Mientras corre, la llamada todavía no trae el id: se reconoce por su descripción.
    if (!v && !detailId) v = live.find((a) => !claimed.has(a.id) && a.description === desc);
    if (v) claimed.add(v.id);
    const id = detailId ?? v?.id ?? null;
    const rec = id ? records[id] : undefined;
    const status = v?.status ?? rec?.status ?? (typeof t.details?.status === "string" ? (t.details.status as string) : undefined);
    const state: AgentState = status
      ? status === "running"
        ? "run"
        : status === "queued"
          ? "wait"
          : STOPPED.has(status)
            ? "stop"
            : status === "error"
              ? "fail"
              : "done"
      : t.status === "running"
        ? "run"
        : t.status === "error"
          ? "fail"
          : "done";
    const start = v?.startedAt ?? rec?.startedAt ?? t.startedAt;
    const command = v?.kind === "command" || t.details?.background === "command";
    const end = state === "run" || state === "wait" ? undefined : (v?.completedAt ?? rec?.completedAt ?? (t.durationMs ? t.startedAt + t.durationMs : undefined));
    return {
      id,
      key: t.id,
      // El tipo con el que se lanzó; `displayName` del resultado a veces dice solo «Agent».
      label: String(v?.type ?? t.args.subagent_type ?? t.details?.displayName ?? (command ? "Comando" : "Subagente")),
      desc: desc || v?.description || "",
      state,
      start,
      end,
      spent: [v?.tokens?.total && `${tokensText(v.tokens.total)} tokens`, v?.costUsd && v.model && pays?.(v.model) && fmtUsd(v.costUsd)].filter(Boolean).join(" · ") || undefined,
      model: v?.model ?? (typeof t.details?.modelName === "string" ? (t.details.modelName as string) : undefined),
      result: v?.result ?? rec?.result ?? (t.status === "done" && t.output ? resultOf(t.output) : undefined),
      error: v?.error ?? (t.status === "error" ? t.output : undefined),
      sessionFile: v?.sessionFile ?? rec?.sessionFile,
      lastSteer: v?.lastSteer,
      pulse: v?.lastAt,
      command,
      canSteer: v?.canSteer !== false && !command,
    };
  });
}

/** Los pasos del subagente como los de la tarea: herramientas y lo que pensó. */
export function stepsOf(items: Item[]): Step[] {
  const out: Step[] = [];
  for (const it of items) {
    if (it.kind === "tool") out.push({ kind: "tool", id: it.id, item: it });
    else if (it.kind === "assistant" && it.thinking.trim()) out.push({ kind: "thought", id: `t:${it.id}`, text: it.thinking, streaming: false, at: it.at });
  }
  return out;
}

/** Sin un paso nuevo en este tiempo, un subagente que «trabaja» se marca como callado. */
const QUIET_MS = 150_000;

/** Qué hace ahora (o lo último que hizo) y hace cuánto. */
function nowLine(steps: Step[], now: number): { text: string; ago: number; running: boolean; icon: ReturnType<typeof describeTool>["icon"] } | null {
  const tools = steps.filter((s): s is Extract<Step, { kind: "tool" }> => s.kind === "tool");
  const last = tools[tools.length - 1];
  if (!last) return null;
  const t = last.item;
  const d = describeTool(t);
  const running = t.status === "running";
  const since = running ? t.startedAt : t.startedAt + (t.durationMs ?? 0);
  return { text: running ? d.act : d.title, ago: Math.max(0, now - since), running, icon: d.icon };
}

/** Desde cuándo vale la pena decir «hace 8 s»: antes, el renglón ya dice lo que pasa. */
const AGO_MS = 5_000;

const WORD: Record<AgentState, string> = { run: "Trabajando", wait: "En cola", done: "Listo", fail: "Falló", stop: "Detenido" };

/** Si un texto recortado a unos renglones (`-webkit-line-clamp`) no se alcanza a leer entero. */
function useCut(ref: RefObject<HTMLElement | null>, text: string): boolean {
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const look = () => setCut(el.scrollHeight > el.clientHeight + 1);
    look();
    const ro = new ResizeObserver(look);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, text]);
  return cut;
}

/** Cómo se llama y cómo se ve: tus agentes y los de serie, con su figura; Claude Code y los comandos, con un ícono. */
export function useFace(a: AgentInfo): { name: string; figure: Figure | IconName } {
  const list = useAgentList();
  if (a.command) return { name: a.label, figure: "term" };
  if (a.lines) return { name: a.label, figure: "code" };
  const f = agentFace(a.label, list);
  return { name: f.label, figure: f.figure };
}

/** Corregir a un subagente mientras trabaja: lo lee en su siguiente paso. */
export function Steer({ name, send, onDone }: { name: string; send: (text: string) => Promise<{ success: boolean; error?: string }>; onDone: () => void }) {
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => focusHere(box.current), []);
  const busy = useRef(false);
  const go = async () => {
    const said = text.trim();
    if (busy.current) return;
    if (!said) return refuse(box.current), box.current?.focus();
    busy.current = true;
    const r = await send(said).catch((e) => ({ success: false, error: String(e) }));
    busy.current = false;
    if (!r.success) return notify(`No pude corregir a ${name}: ${r.error}`, { tone: "error" });
    onDone();
    notify(`${name} recibe tu corrección en su siguiente paso.`);
  };
  return (
    <div className="sa-steer">
      <textarea
        ref={box}
        rows={1}
        value={text}
        aria-label={`Corregir a ${name}`}
        placeholder={`Qué debe cambiar ${name}…`}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void go();
          } else if (e.key === "Escape") {
            e.stopPropagation();
            onDone();
          }
        }}
      />
      <Button size="sm" variant="primary" icon="send" onClick={() => void go()}>
        Enviar
      </Button>
      <Button size="sm" onClick={onDone}>
        Cancelar
      </Button>
    </div>
  );
}

export const AgentCard = memo(function AgentCard({ a, onView }: { a: AgentInfo; onView: (title: string, text: string) => void }) {
  const live = a.state === "run";
  useTick(live);
  const { name, figure } = useFace(a);
  const data = useSubagentSteps(a.sessionFile, live, a.pulse);
  const steps = useMemo(() => stepsOf(data?.items ?? []), [data]);
  const [open, setOpen] = useState(false);
  const [steering, setSteering] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useSmoothHeight(box, a.state);
  // Solo lo que cambió a la vista llega con movimiento; una conversación que abres ya está quieta.
  const [first] = useState(a.state);
  const now = Date.now();
  const said = a.lines?.[a.lines.length - 1];
  const line = live && !said ? nowLine(steps, now) : null;
  const quiet = !!line && line.ago > QUIET_MS && !line.running;
  const doing = said ?? line?.text ?? (live ? (a.command ? "Corriendo…" : "Empezando…") : a.state === "wait" ? "En cola: empieza cuando se libere un lugar" : "");
  const result = !live && !a.error && a.result ? plainPreview(a.result).slice(0, 600) : "";
  const resultRef = useRef<HTMLDivElement>(null);
  const cut = useCut(resultRef, result);
  const corner = live ? <Filo st="work" at={a.pulse} /> : a.state === "done" ? <Filo st="done" /> : a.state === "fail" ? <Icon name="fail" /> : a.state === "stop" ? <Icon name="stop" /> : null;

  const stop = async () => {
    if (!a.id) return;
    const r = await stopSubagent(a.id).catch((e) => ({ success: false, error: String(e) }));
    const who = a.command ? `el comando «${a.desc}»` : name;
    notify(r.success ? `Detuviste ${a.command ? who : `a ${who}`}: queda lo que alcanzó a hacer.` : `No pude detener ${a.command ? who : `a ${who}`}: ${r.error}`, r.success ? {} : { tone: "error" });
  };

  return (
    <div ref={box} className={`sa sa-${a.state}${first !== a.state ? " is-fresh" : ""}`} id={a.id ? `sa-${a.id}` : undefined} data-agent={a.id ?? undefined} data-item={a.key}>
      <AgentFigure figure={figure} size={30} asleep={a.state === "wait"} corner={corner} />
      <div className="sa-head">
        <b className="sa-name" title={a.model ? `${name} · ${modelName(a.model)}` : undefined}>
          {name}
        </b>
        <span className="sr">{WORD[a.state]}</span>
        <span className="sa-desc" title={a.desc}>
          {a.desc}
        </span>
        <span className="sa-time" title={a.end ? `De ${hms(a.start)} a ${hms(a.end)}` : `Empezó a las ${hms(a.start)}`}>
          {live ? clock(now - a.start) : a.end ? span(a.end - a.start) : a.state === "wait" ? "" : whenAt(a.start)}
        </span>
      </div>
      <div className="sa-line">
        {live || a.state === "wait" ? (
          <div className={`sa-now${quiet ? " is-quiet" : ""}`}>
            <span key={doing} className="txt">
              <Inline text={doing} />
            </span>
            {line && line.ago > AGO_MS && <span className="ago">{quiet ? `sin novedades ${agoShort(line.ago)}` : agoShort(line.ago)}</span>}
          </div>
        ) : a.error ? (
          <pre className="sa-error">{a.error.slice(0, 600)}</pre>
        ) : result ? (
          <div ref={resultRef} className="sa-result">
            <Inline text={result} />
          </div>
        ) : (
          <div className="sa-now">
            <span className="txt">{WORD[a.state]}</span>
          </div>
        )}
        <span className="sa-acts">
          {result && cut && (
            <button type="button" className="linkbtn" onClick={() => onView(`${name}: ${a.desc}`, a.result!)}>
              Ver completo
            </button>
          )}
          {(live || a.state === "wait") && a.id && (
            <>
              {live && !steering && a.canSteer && (
                <button type="button" className="linkbtn" onClick={() => setSteering(true)}>
                  Corregir
                </button>
              )}
              <button type="button" className="linkbtn danger" onClick={() => void stop()}>
                Detener
              </button>
            </>
          )}
          {a.command ? null : a.lines ? (
            live ? (
              <button type="button" className="sa-toggle" aria-expanded={open} disabled={!a.lines.length} onClick={() => setOpen((v) => !v)}>
                <Icon name="chev" small className="chev" />
                Lo último que hizo
              </button>
            ) : (
              !!a.turns && <span className="sa-meta">{a.turns === 1 ? "1 turno" : `${a.turns} turnos`}</span>
            )
          ) : a.state === "wait" || (live && !a.sessionFile) ? null : (
            <button type="button" className="sa-toggle" aria-expanded={open} disabled={!a.sessionFile} onClick={() => setOpen((v) => !v)} title={a.sessionFile ? undefined : "Sus pasos no quedaron guardados"}>
              <Icon name="chev" small className="chev" />
              {a.sessionFile ? (steps.length === 1 ? "1 paso" : `${steps.length} pasos`) : "sin pasos"}
            </button>
          )}
        </span>
      </div>
      {a.lastSteer && live && (
        <div className="sa-steered">
          <Icon name="send" small />
          <span>Le corregiste: «{a.lastSteer}»</span>
        </div>
      )}
      {steering && <Steer name={name} send={(text) => steerSubagent(a.id!, text)} onDone={() => setSteering(false)} />}
      {open && (
        <div className="sa-steps">
          {(a.model || a.end) && <div className="sa-meta">{[a.model && modelName(a.model), a.end ? fromTo(a.start, a.end) : `empezó a las ${hm(a.start)}`, a.spent].filter(Boolean).join(" · ")}</div>}
          {live && a.lines?.map((l, i) => <div key={i} className="sa-said">{l}</div>)}
          {steps.map((s) => (
            <StepRow key={s.id} step={s} onView={onView} />
          ))}
          {!steps.length && !a.lines && <div className="sa-empty">{data?.error ? `No pude leer sus pasos: ${data.error}` : "Todavía no hace nada."}</div>}
        </div>
      )}
    </div>
  );
});

/** Los subagentes que el modelo lanzó juntos: encabezado si son varios, y una tarjeta por cada uno. */
export function AgentsPart({ tools, live, records, onView }: { tools: ToolItem[]; live: SubagentView[]; records: Record<string, SubagentRecord>; onView: (title: string, text: string) => void }) {
  const infos = agentInfos(tools, live, records, usePrices().pays);
  const n = (s: AgentState) => infos.filter((a) => a.state === s).length;
  const [running, waiting, done, failed, stopped] = [n("run"), n("wait"), n("done"), n("fail"), n("stop")];
  const over = [done && `${done} ${done === 1 ? "listo" : "listos"}`, failed && `${failed} ${failed === 1 ? "falló" : "fallaron"}`, stopped && `${stopped} ${stopped === 1 ? "detenido" : "detenidos"}`];
  const ended = infos.map((a) => a.end ?? 0);
  const start = Math.min(...infos.map((a) => a.start));
  const end = running || waiting ? 0 : Math.max(...ended);
  const many = infos.length > 1;
  // Los que se acaban de lanzar llegan creciendo, y los que se suman también; al abrir la conversación ya están.
  const box = useRef<HTMLDivElement>(null);
  const [fresh] = useState(() => running > 0 && Date.now() - start < 2000);
  useSmoothHeight(box, String(infos.length), fresh);
  const word = infos.every((a) => a.command) ? "comandos de fondo" : infos.some((a) => a.command) ? "tareas de fondo" : "agentes";
  return (
    <div ref={box} className={`surface sa-group${many ? "" : " is-one"}${fresh ? " is-new" : ""}`}>
      {many && (
        <div className="sa-ghead">
          <Icon name="agent" />
          <b>
            {infos.length} {word}
          </b>
          <span className="sa-gsub">
            {running || waiting
              ? [running && `${running} trabajando`, waiting && `${waiting} en cola`, ...over].filter(Boolean).join(" · ")
              : [...(failed || stopped ? over : ["listos"]), end && fromTo(start, end)].filter(Boolean).join(" · ")}
          </span>
        </div>
      )}
      {infos.map((a) => (
        <AgentCard key={a.key} a={a} onView={onView} />
      ))}
    </div>
  );
}

/** Texto plano de lo que hace ahora un subagente (para la lista de Contexto). */
export function useAgentNow(a: AgentInfo): string {
  const live = a.state === "run";
  useTick(live);
  const data = useSubagentSteps(a.sessionFile, live, a.pulse);
  const steps = useMemo(() => stepsOf(data?.items ?? []), [data]);
  const word = a.state === "wait" ? "en cola" : a.state === "stop" ? "detenido" : a.state === "fail" ? "falló" : "listo";
  if (!live) return a.end ? `${word} · ${fromTo(a.start, a.end).split(" · ")[0]}` : word;
  const said = a.lines?.[a.lines.length - 1];
  if (said) return said;
  const line = nowLine(steps, Date.now());
  return line ? plain(line.text) : a.command ? "corriendo…" : "empezando…";
}
