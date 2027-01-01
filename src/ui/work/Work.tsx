/**
 * Piezas de la conversación (F5.3a, docs/UX-CONVERSACION.md §8): pasos del trabajo plegables, tarjetas
 * de cambios y de permisos, la línea de estado y el visor de una salida larga. Todo con `src/ui`.
 */
import { Fragment, memo, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Button, IconButton, PopMenu, type MenuOption } from "../Button";
import { Decision } from "./Decision";
import { Filo, Tag, type FiloState } from "../Badge";
import { coverUp } from "../focus";
import { Icon, type IconName } from "../icons";
import { Inline } from "../Inline";
import { openUrl } from "@tauri-apps/plugin-opener";
import { describeTool, draftText, groupParts, groupSummary, plain, plural, stepLink, type GroupPart } from "./describe";
import { creationKind } from "./creations";
import { navigate, routeOf, settingsIn } from "../../nav";
import { useVisor, type Visor } from "./Visor";
import { shotFile } from "./mentions";
import { editDiff, isQuiet, stepTimes, type Step, type ToolItem } from "./group";
import { SeekContext } from "./mark";
import { growing, ms, reflow, useBump, useLeave } from "../motion";
import { parsePermission, PERM_DENY, PERM_ONCE, PERM_SESSION } from "./permission";
import { useTick } from "./tick";
import { clock, hms, span, num } from "./time";
import type { Plan } from "../../work/api";

export { Inline };

/** Markdown para una vista previa de pocas líneas (lo que entregó un subagente): sin «#» de títulos, las
 *  listas con «•», sin citas ni líneas vacías (cada línea cuenta cuando se ven tres). Lo demás, con Inline. */
export function plainPreview(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, "[código]")
    .split("\n")
    .map((l) => l.replace(/^\s{0,3}#{1,6}\s+/, "").replace(/^(\s*)[-*+]\s+/, "$1• ").replace(/^\s*>\s?/, "").trimEnd())
    .filter((l) => l.trim() && !/^\s*([-*_])\1{2,}\s*$/.test(l))
    .join("\n");
}

export function fmtDur(ms: number | undefined): string {
  // 0 = no se sabe (conversaciones viejas leídas del archivo sin hora de cada resultado).
  if (ms === undefined || ms <= 0) return "";
  if (ms < 1000) return `${Math.max(0.1, ms / 1000).toFixed(1)} s`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)} min ${s % 60 ? `${s % 60} s` : ""}`.trim();
}
const toolMs = (t: ToolItem) => t.durationMs ?? Date.now() - t.startedAt - (t.waitedMs ?? 0);
const OUT_LINES = 12;
const LIVE_LINES = 6;

/** Las últimas líneas de lo que el modelo escribe ahora (un archivo, un cambio, un comando): se ve llegar. */
function DraftTail({ text, lines }: { text: string; lines: number }) {
  const all = text.replace(/\s+$/, "").split("\n");
  return (
    <pre className="out out--live" aria-live="off">
      {all.length > lines ? "…\n" : ""}
      {all.slice(-lines).join("\n")}
      <span className="caret" aria-hidden="true" />
    </pre>
  );
}

/** La imagen de un paso. Si salió de un archivo, un clic lo abre en el visor (panel de vista previa); si
 *  no (una captura de pantalla), se agranda ahí mismo. `window.open` de un `data:` no hace nada en Tauri. */
export function ToolShot({ src, file = null, visor = null, alt }: { src: string; file?: string | null; visor?: Visor | null; alt?: string }) {
  const [big, setBig] = useState(false);
  const toVisor = !!(file && visor);
  return (
    <button
      type="button"
      className={`tool-shot${big ? " is-big" : ""}`}
      aria-pressed={toVisor ? undefined : big}
      title={toVisor ? `Abrir en el visor · ${file}` : big ? "Achicar" : "Ver en grande"}
      onClick={() => (toVisor ? visor!.openMention(file!) : setBig((b) => !b))}
    >
      <img src={src} alt={alt ?? (file ? (file.split(/[\\/]/).pop() ?? "imagen") : "captura")} />
    </button>
  );
}

/** Lo que se ve al abrir un paso: el comando, las últimas líneas y «Ver toda». */
function StepDetail({ step, onView }: { step: Step; onView: (title: string, text: string) => void }) {
  const visor = useVisor();
  if (step.kind === "thought") return <div className="step-detail"><div className="out out--text">{step.text}</div></div>;
  const t = step.item;
  if (t.pending) {
    const text = draftText(t) || t.draft || "";
    return (
      <div className="step-detail">
        <DraftTail text={text} lines={OUT_LINES} />
        <div className="out-foot">
          <span>{t.draft !== undefined ? "el modelo lo está escribiendo" : "listo para correr"}</span>
        </div>
      </div>
    );
  }
  const cmd = t.name === "bash" ? String(t.args.command ?? "") : "";
  const lines = (t.output ?? "").replace(/\s+$/, "").split("\n");
  const long = lines.length > OUT_LINES;
  const state = t.status === "running" ? (t.waiting ? "esperando" : "corriendo") : t.status === "error" ? "falló" : "terminó bien";
  return (
    <div className="step-detail">
      {(cmd || t.output) && (
        <pre className="out">
          {cmd && <span className="cmd">{cmd}</span>}
          {long ? "…\n" : ""}
          {lines.slice(-OUT_LINES).join("\n")}
        </pre>
      )}
      {t.image && <ToolShot src={t.image} file={shotFile(t.args)} visor={visor} />}
      <div className="out-foot">
        {long && (
          <button type="button" className="linkbtn" onClick={() => onView(plain(describeTool(t).title), `${cmd ? `> ${cmd}\n` : ""}${t.output}`)}>
            Ver toda la salida ({lines.length} líneas)
          </button>
        )}
        <span>{state}</span>
      </div>
    </div>
  );
}

/** Un paso: chevron (si se abre), ícono o círculo que gira, qué hizo, sus datos y cuánto tardó. La hora
 *  va en el riel de la conversación; la de cada paso, al pasar el ratón por lo que tardó. */
export const StepRow = memo(function StepRow({ step, onView }: { step: Step; onView: (title: string, text: string) => void }) {
  const [open, setOpen] = useState(false);
  // Es el que se buscaba: se abre, porque su título («Corrió las pruebas») no dice el comando.
  const seek = useContext(SeekContext);
  const [seen, setSeen] = useState<typeof seek>(null);
  if (seek !== seen) {
    setSeen(seek);
    if (seek?.itemId === step.id) setOpen(true);
  }
  const t = step.kind === "tool" ? step.item : null;
  const running = t ? t.status === "running" : step.kind === "thought" && step.streaming;
  const waiting = t?.status === "running" ? t.waiting : undefined;
  useTick(!!t && running && !waiting);
  const info = t ? describeTool(t) : null;
  const fail = t?.status === "error";
  const link = t && !running ? stepLink(t) : undefined;
  const opens = routeOf(link);
  const canOpen = step.kind === "thought" ? !!step.text.trim() : !!(t && (t.output || t.image || t.name === "bash" || t.draft));
  // Mientras el modelo escribe un archivo o un cambio, sus últimas líneas se ven sin abrir el paso.
  const live = !!t?.pending && t.draft !== undefined && (t.name === "write" || t.name === "edit") ? draftText(t) : "";
  const title = step.kind === "thought" ? (running ? "Razonando…" : "Razonamiento") : running ? info!.act : info!.title;
  const at = stepTimes(step).at;
  const time = waiting ? (waiting === "permiso" ? "espera tu permiso" : "espera tu respuesta") : t && !info?.quiet ? fmtDur(toolMs(t)) : "";
  const icon: IconName = step.kind === "thought" ? "think" : fail ? "fail" : info!.icon;
  const cls = ["step", (step.kind === "thought" || info?.quiet) && "quiet", running && "is-run", fail && "is-fail", canOpen && "is-click", open && "open"].filter(Boolean).join(" ");
  const toggle = () => canOpen && setOpen((v) => !v);
  return (
    <div
      className={cls}
      data-item={step.id}
      role={canOpen ? "button" : undefined}
      tabIndex={canOpen ? 0 : undefined}
      aria-expanded={canOpen ? open : undefined}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest(".step-detail")) return;
        toggle();
      }}
      onKeyDown={(e) => {
        if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
          e.preventDefault();
          toggle();
        }
      }}
    >
      <span className="rc">{canOpen && <Icon name="chev" small />}</span>
      {running && !waiting ? <Filo st="work" /> : <Icon name={waiting ? "lock" : icon} />}
      <div className="what">
        <span>
          <Inline text={title} />
        </span>
        {(!running || t?.pending) && info?.tags.map((x) => <Tag key={x}>{x}</Tag>)}
        {link && (
          <button type="button" className="linkbtn" title={opens ? undefined : link} onClick={(e) => (e.stopPropagation(), opens ? navigate(opens) : void openUrl(link))}>
            Abrir
          </button>
        )}
      </div>
      <span className={`t${waiting ? " is-wait" : ""}`} title={at ? `Empezó a las ${hms(at)}` : undefined}>
        {time}
      </span>
      {open && canOpen ? (
        <StepDetail step={step} onView={onView} />
      ) : (
        live && (
          <div className="step-detail">
            <DraftTail text={live} lines={LIVE_LINES} />
          </div>
        )
      )}
    </div>
  );
});

/** Cuánto llevan los pasos: «2 min» o, si siguen, «0:42». La hora va en el riel. */
function groupClock(steps: Step[], running: boolean, total: number): { text: string; title?: string } {
  const times = steps.map(stepTimes);
  const known = times.map((t) => t.at).filter((x) => x > 0);
  if (!known.length) return { text: fmtDur(total) };
  const at = Math.min(...known);
  if (running) return { text: clock(Date.now() - at), title: `Empezó a las ${hms(at)}` };
  const end = Math.max(at, ...times.map((t) => t.end ?? 0));
  const took = total || end - at;
  return { text: took >= 60_000 ? span(took) : fmtDur(took) || span(took), title: `De ${hms(at)} a ${hms(end)}` };
}

/** «· leyó **api.ts**, **menu.ts** y 3 más»: el nombre se lee; lo demás acompaña. */
function Said({ part: { verb, names, more }, first }: { part: GroupPart; first: boolean }) {
  return (
    <>
      {!first && " · "}
      {verb}
      {names.map((n, i) => (
        <Fragment key={n}>
          {i === 0 ? " " : i === names.length - 1 && !more ? " y " : ", "}
          <b>{n}</b>
        </Fragment>
      ))}
      {more > 0 && ` y ${more} más`}
    </>
  );
}

/** Lo mínimo que se queda un paso en el renglón vivo: los de 80 ms pasarían parpadeando. */
const HOLD_MS = 600;
/** El último id que llegó, sin cambiar antes de HOLD_MS: de varios seguidos gana el más nuevo. */
function useHeld(id: string): string {
  const [held, setHeld] = useState(id);
  const since = useRef(0);
  useEffect(() => void (since.current = performance.now()), [held]);
  useEffect(() => {
    if (held === id) return;
    const t = setTimeout(() => setHeld(id), Math.max(0, since.current + HOLD_MS - performance.now()));
    return () => clearTimeout(t);
  }, [id, held]);
  return held;
}

const isFail = (s: Step) => s.kind === "tool" && s.item.status === "error";

/**
 * Los pasos entre dos cosas que dice el modelo. Uno solo es su propio renglón; varios se pliegan en «N pasos» con su
 * resumen. Mientras son lo último y el turno sigue (`tip`), abajo hay un solo renglón vivo que cambia lo que dice, no
 * su lugar: el paso que corre o «Pensando…». Al terminar se pliega. Lo que falló queda siempre a la vista.
 */
export function StepGroup({ steps, tip, onView }: { steps: Step[]; tip?: boolean; onView: (title: string, text: string) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // Se está saltando a uno de estos pasos (buscar en la conversación): el grupo se abre en el mismo render.
  const seek = useContext(SeekContext);
  const [seen, setSeen] = useState(seek);
  if (seek !== seen) {
    setSeen(seek);
    if (seek && steps.some((s) => s.id === seek.itemId)) setOpen(true);
  }
  const work = steps.filter((s) => !isQuiet(s));
  const tools = work.filter((s): s is Extract<Step, { kind: "tool" }> => s.kind === "tool");
  const failed = steps.filter(isFail);
  const running = [...steps].reverse().find((s) => (s.kind === "tool" ? s.item.status === "running" : s.streaming));
  const alive = !!tip || !!running;
  useTick(alive);
  const held = useHeld(running?.kind === "tool" ? running.id : "");
  const now = steps.find((s) => s.id === held && !isFail(s)) ?? (running?.kind === "tool" ? running : undefined);
  // Siendo lo último llegarán más: el encabezado va desde el primero, y el renglón vivo no se mueve con el segundo.
  const group = work.length > 1 || failed.length > 0 || (!!tip && work.length > 0);
  const listed = group && open;
  // El renglón vivo sigue montado hasta que termina de plegarse.
  const [live, setLive] = useState(alive);
  if (alive !== live && (alive || listed)) setLive(alive);
  useLayoutEffect(() => {
    if (alive) growing(box.current, ms("panel"));
  }, [alive, group]);
  const count = useBump<HTMLSpanElement>(work.length);
  const done = tools.filter((s) => s.item.status === "done");
  const sum = done.map((s) => s.item);
  const gc = groupClock(steps, alive, tools.reduce((a, s) => a + Math.max(0, toolMs(s.item)), 0));
  return (
    <div ref={box} className={["steps", listed && "open", alive && "is-live"].filter(Boolean).join(" ")}>
      {group ? (
        <button key="head" type="button" className="steps-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <Icon name="chev" className="chev" />
          <span className="steps-n">
            <span ref={count}>{work.length}</span> {work.length === 1 ? "paso" : "pasos"}
          </span>
          <span className="sum" title={sum.length ? groupSummary(sum) : undefined}>
            {groupParts(sum).map((p, i) => (
              <Said key={i} part={p} first={!i} />
            ))}
          </span>
          <span className="t" title={gc.title}>
            {gc.text}
          </span>
        </button>
      ) : (
        !alive && steps.map((s) => <StepRow key={s.id} step={s} onView={onView} />)
      )}
      {listed && (
        <div key="body" className="steps-body">
          {steps.map((s) => (
            <StepRow key={s.id} step={s} onView={onView} />
          ))}
        </div>
      )}
      {group && !open && failed.map((s) => <StepRow key={`f:${s.id}`} step={s} onView={onView} />)}
      {live && !listed && (
        <div key="live" className={`live-step${alive ? "" : " is-off"}`} inert={!alive} onTransitionEnd={(e) => e.target === e.currentTarget && !alive && reflow(e.currentTarget, () => setLive(false))}>
          <div>
            {now ? (
              <StepRow key={now.id} step={now} onView={onView} />
            ) : (
              <div key="think" className="step quiet">
                <span className="rc" />
                <Icon name="think" />
                <div className="what">
                  <span>Pensando…</span>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const DIFF_MAX = 14;
const CODE_MAX = 9;

/** La ruta como la lee una persona: la carpeta tenue y el nombre del archivo marcado. */
function FilePath({ path }: { path: string }) {
  const p = path.replace(/\\/g, "/");
  const cut = p.lastIndexOf("/", p.length - 1);
  const dir = cut >= 0 ? p.slice(0, cut + 1) : "";
  const shortDir = dir.split("/").filter(Boolean).slice(-2).join("/");
  return (
    <span className="fpath" title={path}>
      {shortDir && <span className="fdir">{shortDir}/</span>}
      <b>{p.slice(cut + 1)}</b>
    </span>
  );
}

const nth = (n: number) => (n === 2 ? "2.º" : n === 3 ? "3.er" : `${n}.º`);

/**
 * Un archivo que cambió, a la vista (nunca se pliega) y sin marco: el encabezado es un renglón y el
 * código va directo sobre un fondo tenue. El diff completo vive en Resultados.
 */
export const EditCard = memo(function EditCard({ item, fails = 0, onOpen, onPreview }: { item: ToolItem; fails?: number; onOpen?: () => void; onPreview?: (path: string) => void }) {
  const path = String(item.args.path ?? item.args.file_path ?? "");
  const write = item.name === "write";
  const viewable = onPreview ? creationKind(path) : null;
  const thumb = !!viewable && write && (viewable === "page" || /\.svg$/i.test(path));
  const content = String(item.args.content ?? "");
  const d = write ? null : editDiff(item.args);
  const shown = d ? d.lines.slice(0, DIFF_MAX) : [];
  const lines = write ? content.replace(/\n$/, "").split("\n") : [];
  return (
    <div className="wview">
      <div className="wview-head">
        <Icon name={write ? "filePlus" : "edit"} />
        <span>{write ? "Escribió" : "Cambió"}</span>
        <FilePath path={path} />
        {d ? (
          <span className="lines-delta">
            <span className="plus">+{num(d.add)}</span>
            <span className="minus">−{num(d.del)}</span>
          </span>
        ) : (
          <Tag small>{lines.length === 1 ? "1 línea" : `${lines.length} líneas`}</Tag>
        )}
        {fails > 0 && (
          <span className="retry" title="El texto que buscaba ya no coincidía: volvió a leer el archivo y lo aplicó.">
            <Icon name="loop" small />
            al {nth(fails + 1)} intento
          </span>
        )}
        <span className="grow" />
        {viewable ? (
          <button type="button" className="linkbtn" onClick={() => onPreview!(path)}>
            Abrir en la vista previa
          </button>
        ) : (
          onOpen && (
            <button type="button" className="linkbtn" onClick={onOpen}>
              Ver en Cambios
            </button>
          )
        )}
      </div>
      {thumb ? (
        <Thumb html={viewable === "page" ? content : ""} svg={viewable === "page" ? "" : content} onClick={() => onPreview!(path)} />
      ) : d ? (
        <div className="wdiff">
          {shown.map((l, i) => (
            <div key={i} className={`d-${l.k}`}>
              {l.text || " "}
            </div>
          ))}
        </div>
      ) : (
        <pre className={`wcode${lines.length > CODE_MAX ? " is-cut" : ""}`}>
          {lines.slice(0, CODE_MAX).map((l, i) => (
            <span key={i} className="ln">
              <i>{i + 1}</i>
              {l || " "}
            </span>
          ))}
        </pre>
      )}
      {onOpen && d && d.lines.length > DIFF_MAX && (
        <button type="button" className="wmore" onClick={onOpen}>
          {plural(d.lines.length - DIFF_MAX, "línea", "líneas")} más
        </button>
      )}
      {onOpen && !d && !thumb && lines.length > CODE_MAX && (
        <button type="button" className="wmore" onClick={onOpen}>
          Ver las {lines.length} líneas en Cambios
        </button>
      )}
    </div>
  );
});

/** Miniatura de lo que se escribió (sin scripts: solo cómo se ve); un clic la abre en la vista previa. */
function Thumb({ html, svg, onClick }: { html: string; svg: string; onClick: () => void }) {
  return (
    <button type="button" className="pv-thumb" data-grow onClick={onClick} aria-label="Abrir en la vista previa">
      {html ? <iframe sandbox="" tabIndex={-1} title="Miniatura" srcDoc={html} loading="lazy" /> : <img alt="" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`} />}
      <span className="pv-thumb-cta">
        <Icon name="preview" small />
        Abrir en la vista previa
      </span>
    </button>
  );
}

/** Lo que razonó el modelo antes de decir algo: discreto debajo de lo que dijo, se abre ahí. */
export function ThoughtFoot({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`say-why${open ? " open" : ""}`}>
      <button type="button" className="why-t" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Icon name="chev" small />
        Razonamiento
      </button>
      {open && <p className="why-txt">{text.trim()}</p>}
    </div>
  );
}

const CONFIRM_YES = "Sí, hazlo";
const CONFIRM_NO = "No";
/** «El agente principal quiere crear la rutina «X»» → «Crear la rutina «X»» (quién lo pide no importa: es tu chat). */
const CONFIRM_ASKS = (what: string) => {
  const s = what.replace(/^.*? quiere /, "");
  return s.charAt(0).toUpperCase() + s.slice(1);
};

/** Un permiso: donde ocurrió, en ámbar, como una decisión (renglones: permitir una vez, en esta tarea, no). Sin «en
 *  esta sesión» (`options`) es el sí a algo en particular, como una rutina nueva: se confirma leyendo lo que hará. */
export function PermissionCard({ title, options, left, onReply }: { title: string; options?: string[]; left?: number; onReply: (value: string) => void }) {
  const { what, detail } = parsePermission(title);
  if (options && !options.includes(PERM_SESSION))
    return (
      <Decision
        kind="confirm"
        need="perm"
        title={`¿${CONFIRM_ASKS(what)}?`}
        detail={detail || undefined}
        left={left}
        onPick={(l) => onReply(l === CONFIRM_YES ? PERM_ONCE : PERM_DENY)}
        options={[
          { label: CONFIRM_YES, rec: true, why: "se hace tal como está aquí" },
          { label: CONFIRM_NO, why: "no se hace nada; me dices qué cambiar" },
        ]}
      />
    );
  return (
    <Decision
      kind="perm"
      need="perm"
      title={`${what[0]?.toUpperCase() ?? ""}${what.slice(1)}.`}
      detail={detail || undefined}
      left={left}
      onPick={onReply}
      options={[
        { label: PERM_ONCE, rec: true, why: "solo esta vez; lo mismo vuelve a preguntar" },
        { label: PERM_SESSION, why: "lo mismo no vuelve a preguntar en esta conversación" },
        { label: PERM_DENY, why: "no se ejecuta; se lo digo y sigue con otra vía" },
      ]}
    >
      {left !== undefined && <span>Si no respondes a tiempo, se rechaza.</span>}
    </Decision>
  );
}

/** Una línea de registro en medio de la conversación: «Permitido una vez · git push». Si dice «Ajustes › Conectores», lleva ahí. */
export function SysLine({ text, tone }: { text: string; tone?: "info" | "warn" | "error" }) {
  const set = settingsIn(text);
  return (
    <div className={`sys${tone === "error" ? " is-fail" : ""}`}>
      {tone === "error" && <Icon name="alert" small />}
      {set ? (
        <span>
          {text.slice(0, set.at)}
          <button type="button" className="linkbtn" onClick={() => navigate(set.to)}>
            {set.said}
          </button>
          {text.slice(set.at + set.said.length)}
        </span>
      ) : (
        text
      )}
    </div>
  );
}

export type StatusTone = "run" | "need" | "review" | "fail" | "ok" | "queued" | "idle";
const STATUS: Record<StatusTone, [FiloState, string]> = {
  run: ["work", "Trabajando"],
  need: ["turn", "Tu turno"],
  review: ["done", "Entregó"],
  fail: ["fail", "Falló"],
  ok: ["done", "Cerrada"],
  queued: ["queue", "En cola"],
  idle: ["queue", "Lista"],
};

/**
 * La línea de estado (§8): si va bien, si te necesita o si falló, con la acción que toca (íconos con
 * ayuda). Discreta, bajo la caja de escribir y su selector de modelo; el encabezado no repite el estado.
 */
export function StatusLine({ tone, label, since, k, actions, children }: { tone: StatusTone; label?: string; since?: number | null; /** Avance del plan (0 a 1), si lo hay. */ k?: number | null; actions?: ReactNode; children: ReactNode }) {
  useTick(!!since);
  const [filo, text] = STATUS[tone];
  const [prev, setPrev] = useState(tone);
  const arrive = prev !== tone && (tone === "need" || tone === "fail" || tone === "review");
  useEffect(() => {
    const t = setTimeout(() => setPrev(tone), ms("slow"));
    return () => clearTimeout(t);
  }, [tone]);
  return (
    // Lo que va haciendo no se anuncia paso a paso; que termine o te necesite, sí (work/conversations.ts › useNews).
    <div className={`sline s-${tone}${arrive ? " arrive" : ""}`} role="status" aria-live={tone === "run" ? "off" : "polite"}>
      <Filo st={filo} k={k} />
      <span className="lbl">{label ?? text}</span>
      <span className="what">{typeof children === "string" ? <span className="act">{children}</span> : children}</span>
      {since ? (
        <span className="t" aria-live="off" title={`Desde las ${hms(since)}`}>
          {clock(Date.now() - since)}
        </span>
      ) : null}
      {actions && <span className="acts">{actions}</span>}
    </div>
  );
}

/** Puntos del plan junto a «paso 2 de 4». */
/** «3 hechos de 5»: junto a «paso 4 de 5», los dos números solos parecen no cuadrar. */
export const doneOf = (p: Plan) => `${p.done} ${p.done === 1 ? "hecho" : "hechos"} de ${p.steps.length}`;

/** «paso 3 de 5», que se abre: el plan completo encima de la línea de estado. Es un `popover` del navegador, sin código para
 *  abrirlo, cerrarlo con Esc o afuera, ni devolver el foco. */
export function PlanPeek({ plan, children }: { plan: Plan; children: (close: () => void) => ReactNode }) {
  const id = `plan-${useId().replace(/\W/g, "")}`;
  const pop = useRef<HTMLDivElement>(null);
  return (
    <>
      <button type="button" className="plan-peek" popoverTarget={id} style={{ anchorName: `--${id}` } as CSSProperties} title="Ver los pasos">
        paso {plan.done + 1} de {plan.steps.length}
        <PlanDots total={plan.steps.length} done={plan.done} />
      </button>
      <div ref={pop} id={id} popover="auto" className="plan-pop" style={{ positionAnchor: `--${id}` } as CSSProperties}>
        <h3>
          El plan <span>{doneOf(plan)}</span>
        </h3>
        {children(() => pop.current?.hidePopover())}
      </div>
    </>
  );
}

export function PlanDots({ total, done }: { total: number; done: number }) {
  return (
    <span className="plan-dots" aria-hidden="true">
      {Array.from({ length: total }, (_, i) => (
        <i key={i} className={i < done ? "is-on" : i === done ? "is-now" : ""} />
      ))}
    </span>
  );
}

/** Toda la salida de un paso, encima de la conversación (sin barras dentro de barras). Esc cierra. */
export function OutputViewer({ title, text, onClose }: { title: string; text: string; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const out = useRef<HTMLPreElement>(null);
  useLeave(box);
  // Las flechas lo recorren desde que abre; al cerrar, sigues donde estabas.
  useEffect(() => {
    const from = document.activeElement as HTMLElement | null;
    const free = coverUp(box.current, ".task");
    out.current?.focus({ preventScroll: true });
    return () => {
      free();
      if (from?.isConnected) from.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onClose]);
  return (
    <div className="outview" ref={box} role="dialog" aria-label={title}>
      <div className="outview-head">
        <b>{title}</b>
        <Button size="sm" onClick={() => void navigator.clipboard?.writeText(text)}>
          Copiar
        </Button>
        <Button size="sm" icon="x" kbd="Esc" onClick={onClose}>
          Cerrar
        </Button>
      </div>
      <pre className="out" ref={out} tabIndex={0}>
        {text}
      </pre>
    </div>
  );
}

/** «···»: acciones que no son la principal (Otro intento, Descartar). */
/** `below`: el menú se abre hacia abajo (en encabezados); si no, hacia arriba (en la línea de estado). */
export function MoreMenu({ options, disabled, label = "Más acciones", below }: { options: MenuOption[]; disabled?: boolean; label?: string; below?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    // En una fila que se abre con un clic, elegir una acción no abre la fila.
    <span className="more-menu" onClick={(e) => e.stopPropagation()}>
      <IconButton icon="dots" label={label} aria-haspopup="menu" aria-expanded={open} disabled={disabled} onClick={() => setOpen((v) => !v)} />
      {open && <PopMenu below={below} options={options} onClose={() => setOpen(false)} />}
    </span>
  );
}
