/**
 * Subagentes en la conversación (docs/UX-CONVERSACION.md §12): una tarjeta por subagente, donde lo
 * lanzó el modelo. Dice en qué estado va, qué hace ahora y desde cuándo, y abre sus pasos con la hora
 * de cada uno. «Corregir» y «Detener» viven en la tarjeta (sin ventanas encima).
 *
 * De dónde sale cada cosa: la llamada a `Agent` (siempre está, también en conversaciones viejas), la
 * foto en vivo de `pilas-bridge.ts` (estado, tokens, archivo de su conversación) y lo que pi-subagents
 * guardó al terminar (`subagents:record`, leído con la sesión). Los pasos salen de su propio archivo.
 */
import { memo, useMemo, useRef, useState } from "react";
import { Button } from "../Button";
import { StateBadge } from "../Badge";
import { Icon } from "../icons";
import { replay } from "../motion";
import { steerSubagent, stopSubagent, type SubagentView } from "../../pi/bridge";
import type { Item, SubagentRecord } from "../../pi/store";
import { notify } from "../toast";
import { claudeCall } from "./claudeCall";
import { describeTool, plain } from "./describe";
import type { Step, ToolItem } from "./group";
import { agoShort, hm, hms, span } from "./time";

/** «13:43–13:58 · 15 min», o «13:43 · 24 s» si fue en el mismo minuto. */
export const fromTo = (a: number, b: number) => `${hm(a)}${hm(b) !== hm(a) ? `–${hm(b)}` : ""} · ${span(b - a)}`;
import { useSubagentSteps } from "./subagentSteps";
import { clock, Inline, plainPreview, StepRow, useTick } from "./Work";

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
  /** Un comando de fondo (Claude Code): sin pasos ni «Corregir». */
  command: boolean;
  /** Se le puede corregir el rumbo (los de Claude Code no). */
  canSteer: boolean;
  /** Claude Code lanzado por otro modelo: su avance llega con la llamada, no en un archivo. */
  lines?: string[];
  turns?: number;
};

const STOPPED = new Set(["stopped", "aborted"]);

/** «Agent completed in 6.2s (1 tool uses, 311 token).\n\n<resultado>» → el resultado. */
const resultOf = (output: string) => output.replace(/^Agent [^\n]*\n+/, "").trim();

export function agentInfos(tools: ToolItem[], live: SubagentView[], records: Record<string, SubagentRecord>): AgentInfo[] {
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
    const end = state === "run" || state === "wait" ? undefined : (v?.completedAt ?? rec?.completedAt ?? (t.durationMs ? t.startedAt + t.durationMs : undefined));
    return {
      id,
      key: t.id,
      // El tipo con el que se lanzó; `displayName` del resultado a veces dice solo «Agent».
      label: String(v?.type ?? t.args.subagent_type ?? t.details?.displayName ?? "Subagente"),
      desc: desc || v?.description || "",
      state,
      start,
      end,
      model: v?.model ?? (typeof t.details?.modelName === "string" ? (t.details.modelName as string) : undefined),
      result: v?.result ?? rec?.result ?? (t.status === "done" && t.output ? resultOf(t.output) : undefined),
      error: v?.error ?? (t.status === "error" ? t.output : undefined),
      sessionFile: v?.sessionFile ?? rec?.sessionFile,
      lastSteer: v?.lastSteer,
      command: v?.kind === "command" || t.details?.background === "command",
      canSteer: v?.canSteer !== false && t.details?.background !== "command",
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

const BADGE: Record<AgentState, { tone: "run" | "ok" | "fail" | "queued"; text: string; icon?: "check" | "fail" | "stop" | "clock" }> = {
  run: { tone: "run", text: "Trabajando" },
  wait: { tone: "queued", text: "En cola", icon: "clock" },
  done: { tone: "ok", text: "Listo", icon: "check" },
  fail: { tone: "fail", text: "Falló", icon: "fail" },
  stop: { tone: "queued", text: "Detenido", icon: "stop" },
};

export const AgentCard = memo(function AgentCard({ a, onView }: { a: AgentInfo; onView: (title: string, text: string) => void }) {
  const live = a.state === "run";
  useTick(live);
  const data = useSubagentSteps(a.sessionFile, live);
  const steps = useMemo(() => stepsOf(data?.items ?? []), [data]);
  const [open, setOpen] = useState(false);
  const [steering, setSteering] = useState(false);
  const [draft, setDraft] = useState("");
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const now = Date.now();
  const said = a.lines?.[a.lines.length - 1];
  const line = live ? (said ? { text: said, ago: 0, running: true, icon: "code" as const } : nowLine(steps, now)) : null;
  const quiet = !!line && line.ago > QUIET_MS && !line.running;
  const b = BADGE[a.state];
  const timeText = a.state === "run" ? `${hm(a.start)} · ${clock(now - a.start)}` : a.end ? fromTo(a.start, a.end) : hm(a.start);

  const send = async () => {
    const msg = draft.trim();
    if (!msg) {
      if (fieldRef.current) replay(fieldRef.current, "shake");
      fieldRef.current?.focus();
      return;
    }
    if (!a.id) return notify(`${a.label} todavía no tiene id: intenta en un momento.`, { tone: "error" });
    const r = await steerSubagent(a.id, msg).catch((e) => ({ success: false, error: String(e) }));
    if (!r.success) return notify(`No pude corregir a ${a.label}: ${r.error}`, { tone: "error" });
    setSteering(false);
    setDraft("");
    notify(`${a.label} recibe tu corrección en su siguiente paso.`);
  };
  const stop = async () => {
    if (!a.id) return;
    const r = await stopSubagent(a.id).catch((e) => ({ success: false, error: String(e) }));
    const who = a.command ? `el comando «${a.desc}»` : a.label;
    notify(r.success ? `Detuviste ${a.command ? who : `a ${who}`}: queda lo que alcanzó a hacer.` : `No pude detener ${a.command ? who : `a ${who}`}: ${r.error}`, r.success ? {} : { tone: "error" });
  };

  return (
    <div className={`sa sa-${a.state}`} id={a.id ? `sa-${a.id}` : undefined} data-agent={a.id ?? undefined} data-item={a.key}>
      <div className="sa-head">
        <StateBadge tone={b.tone} icon={b.icon}>
          {b.text}
        </StateBadge>
        <b className="sa-name">{a.label}</b>
        <span className="sa-desc" title={a.desc}>
          {a.desc}
        </span>
        <span className="sa-time" title={a.end ? `De ${hms(a.start)} a ${hms(a.end)}` : `Empezó a las ${hms(a.start)}`}>
          {timeText}
        </span>
      </div>
      {live ? (
        line ? (
          <div className={`sa-now${quiet ? " is-quiet" : ""}`}>
            {line.running ? <span className="spin" /> : <Icon name={line.icon} small />}
            <span className="txt">
              <Inline text={line.text} />
            </span>
            {!said && <span className="ago">{quiet ? `sin novedades ${agoShort(line.ago)}` : agoShort(line.ago)}</span>}
          </div>
        ) : (
          <div className="sa-now">
            <span className="spin" />
            <span className="txt">{a.command ? "Corriendo…" : "Empezando…"}</span>
          </div>
        )
      ) : a.error ? (
        <pre className="sa-error">{a.error.slice(0, 600)}</pre>
      ) : a.result ? (
        <div className="sa-result">
          <Inline text={plainPreview(a.result).slice(0, 600)} />
          {plainPreview(a.result).length > 600 && (
            <>
              {"… "}
              <button type="button" className="linkbtn" onClick={() => onView(`${a.label}: ${a.desc}`, a.result!)}>
                Ver completo
              </button>
            </>
          )}
        </div>
      ) : null}
      {a.lastSteer && live && (
        <div className="sa-steered">
          <Icon name="send" small />
          <span>Le corregiste: «{a.lastSteer}»</span>
        </div>
      )}
      {steering && (
        <div className="sa-steer">
          <textarea
            ref={fieldRef}
            rows={1}
            autoFocus
            value={draft}
            placeholder={`Qué debe cambiar ${a.label}…`}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              } else if (e.key === "Escape") {
                e.stopPropagation();
                setSteering(false);
              }
            }}
          />
          <Button size="sm" variant="primary" icon="send" onClick={() => void send()}>
            Enviar
          </Button>
          <Button size="sm" onClick={() => setSteering(false)}>
            Cancelar
          </Button>
        </div>
      )}
      <div className="sa-foot">
        {a.command ? null : a.lines ? (
          live ? (
            <button type="button" className="sa-toggle" aria-expanded={open} disabled={!a.lines.length} onClick={() => setOpen((v) => !v)}>
              <Icon name="chev" small className="chev" />
              Lo último que hizo
            </button>
          ) : (
            a.turns && <span className="sa-meta">{a.turns === 1 ? "1 turno de Claude" : `${a.turns} turnos de Claude`}</span>
          )
        ) : (
          <button type="button" className="sa-toggle" aria-expanded={open} disabled={!a.sessionFile} onClick={() => setOpen((v) => !v)} title={a.sessionFile ? undefined : "Sus pasos no quedaron guardados"}>
            <Icon name="chev" small className="chev" />
            {a.sessionFile ? (steps.length === 1 ? "1 paso" : `${steps.length} pasos`) : "sin pasos guardados"}
          </button>
        )}
        <span className="sa-meta">{a.model ?? ""}</span>
        {(live || a.state === "wait") && a.id && (
          <span className="sa-acts">
            {live && !steering && a.canSteer && (
              <button type="button" className="linkbtn" onClick={() => setSteering(true)}>
                Corregir
              </button>
            )}
            <button type="button" className="linkbtn danger" onClick={() => void stop()}>
              Detener
            </button>
          </span>
        )}
      </div>
      {open && (
        <div className="sa-steps">
          {live && a.lines?.map((l, i) => <div key={i} className="sa-line">{l}</div>)}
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
  const infos = agentInfos(tools, live, records);
  const running = infos.filter((a) => a.state === "run").length;
  const waiting = infos.filter((a) => a.state === "wait").length;
  const over = infos.length - running - waiting;
  const ended = infos.map((a) => a.end ?? 0);
  const start = Math.min(...infos.map((a) => a.start));
  const end = running || waiting ? 0 : Math.max(...ended);
  const many = infos.length > 1;
  const word = infos.every((a) => a.command) ? "comandos de fondo" : infos.some((a) => a.command) ? "tareas de fondo" : "subagentes";
  return (
    <div className={`sa-group${many ? "" : " is-one"}`}>
      {many && (
        <div className="sa-ghead">
          <Icon name="agent" />
          <b>
            {infos.length} {word} en paralelo
          </b>
          <span className="sa-gsub">
            {running || waiting
              ? [running && `${running} trabajando`, waiting && `${waiting} en cola`, over && `${over} ${over === 1 ? "listo" : "listos"}`].filter(Boolean).join(" · ")
              : end
                ? `listos · ${fromTo(start, end)}`
                : "listos"}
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
  const data = useSubagentSteps(a.sessionFile, live);
  const steps = useMemo(() => stepsOf(data?.items ?? []), [data]);
  const word = a.state === "wait" ? "en cola" : a.state === "stop" ? "detenido" : a.state === "fail" ? "falló" : "listo";
  if (!live) return a.end ? `${word} · ${fromTo(a.start, a.end).split(" · ")[0]}` : word;
  const said = a.lines?.[a.lines.length - 1];
  if (said) return said;
  const line = nowLine(steps, Date.now());
  return line ? plain(line.text) : a.command ? "corriendo…" : "empezando…";
}
