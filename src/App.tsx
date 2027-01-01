/**
 * Estructura de la ventana: el menú (tus conversaciones por proyecto) y, en una conversación, su Ficha son
 * paneles de orilla (src/ui/shell.css); en medio va la vista de la ruta: Inicio · Proyecto · Tarea · Rutinas ·
 * Ajustes. Pilas abre en Inicio; cerrar la
 * ventana la oculta en la bandeja (F1.11).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Sidebar } from "./components/Sidebar";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { HomeView } from "./views/Home";
import { bringViews, CommandPalette, MemoryView, NewProjectView, NewTaskView, ProjectView, RoutinesView, RunningPanel, SettingsView, SkillsView, TaskView, TeamView, WelcomeView } from "./views/lazy";
import { activeTask, closeNewProject, currentRoute, focusPane, goBack, goForward, navigate, noteBesideShown, pressPane, showNeedHere, useBeside, useRoute, type Pane, type Route } from "./nav";
import { answerQuit, startWork, useWork } from "./work/store";
import { markBack } from "./work/away";
import { appInfo } from "./work/api";
import { listen } from "@tauri-apps/api/event";
import { queueAsk } from "./work/vistaAsk";
import { useModels } from "./work/catalog";
import { useConversations, useNews } from "./work/conversations";
import { nextWaiting, type Conv } from "./work/menu";
import { useAutoClose } from "./work/useAutoClose";
import { markOnboardingChecked, onboardingChecked, onboardingDismissed, shouldAutoOpen } from "./work/onboarding";
import { installFolderDrop, onFolderDrop, useDropping } from "./work/drop";
import { Button, cantRead, closeOverlay, Dialog, Empty, installTooltips, isPanelOpen, notify, panelClasses, ToastHost, togglePanel, usePanels } from "./ui";
import { isField, keepFocus, park } from "./ui/focus";
import { glidePanels, installFolds, markPanels, ms, reducedMotion } from "./ui/motion";
import { GlassCanvas } from "./ui/GlassCanvas";
import { MAC, TRAY } from "./ui/keys";
import { ShortcutHost } from "./ui/ShortcutSheet";
import { setPair } from "./ui/panels";
import { leafOf } from "./ui/work/mentions";
import "./App.css";

type Palette = { byKey?: boolean } | null;

/** «¿Salir de Pilas?» cuando algo trabaja (lo pide Rust: bandeja › Salir o `pilas --salir`). */
function QuitDialog({ active }: { active: number }) {
  const tareas = active === 1 ? "1 tarea está trabajando" : `${active} tareas están trabajando`;
  return (
    <Dialog alert label="¿Salir de Pilas?" onClose={() => answerQuit(false)}>
      <h2>¿Salir de Pilas?</h2>
      <p>
        {tareas}. Si sales se detiene{active === 1 ? "" : "n"}; podrás continuar después escribiéndole{active === 1 ? "" : "s"}.
      </p>
      <p className="muted small">Para que terminen, solo cierra la ventana: Pilas sigue en {TRAY}, junto al reloj.</p>
      <div className="dialog-actions">
        <Button autoFocus onClick={() => answerQuit(false)}>
          Seguir trabajando
        </Button>
        <Button variant="danger" onClick={() => answerQuit(true)}>
          Salir y detener
        </Button>
      </div>
    </Dialog>
  );
}

/** Menos de esto (px) y dos conversaciones no se leen: se ve solo la que usas. */
const PAIR_MIN = 840;

/** Una conversación con su encabezado. Lo que tocas o enfocas la vuelve la que usas. `leaving`: ya se cerró y va saliendo. */
function ConvPane({ pane, on, id, focus, others, leaving }: { pane: Pane; on: boolean; id: string; focus?: Extract<Route, { kind: "task" }>["focus"]; others: Conv[]; leaving?: boolean }) {
  return (
    <section className={`pane${on ? " is-on" : ""}${leaving ? " is-leaving" : ""}`} inert={leaving} onPointerDownCapture={() => pressPane(pane)} onFocusCapture={() => focusPane(pane)}>
      {/* El encabezado lo llena Task.tsx con un portal y flota, esmerilado, sobre ella. */}
      <header className="cab-bar" id={leaving ? undefined : `tb-slot-${pane}`} data-tauri-drag-region="deep" />
      <ErrorBoundary name="vista" sheet>
        <TaskView id={id} focus={focus} pane={pane} on={on} others={others} />
      </ErrorBoundary>
    </section>
  );
}

export default function App() {
  const route = useRoute();
  const error = useWork((s) => s.error);
  const ready = useWork((s) => s.ready);
  const quitAsk = useWork((s) => s.quitAsk);
  const returned = useWork((s) => s.returned);
  const panels = usePanels();
  // Un panel se abrió o se recogió: lo que cambió de lugar viaja hasta ahí.
  useLayoutEffect(glidePanels);
  const dropping = useDropping();
  const [palette, setPalette] = useState<Palette>(null);
  /** «En marcha»: lo que corre en todas las tareas (se abre en el pie del menú). */
  const [marcha, setMarcha] = useState(false);
  const [testInstance, setTestInstance] = useState(false);
  // La orilla derecha solo existe en una conversación (su Ficha o «Artifacts»): la llena la tarea con un portal.
  const ctx = route.kind === "task";
  // Dos conversaciones al lado (nav.ts): si no caben, se ve la que usas y la otra espera a que haya lugar.
  const beside = useBeside();
  const main = useRef<HTMLElement>(null);
  const [room, setRoom] = useState(false);
  useLayoutEffect(() => {
    const el = main.current;
    if (!el) return;
    const measure = () => setRoom(el.clientWidth >= PAIR_MIN);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const second = route.kind === "task" && beside.id !== route.id ? beside.id : null;
  const pair = !!second && room;
  const left = !second || pair || beside.on === "main";
  const right = !!second && (pair || beside.on === "beside");
  // Entra o sale la de al lado: se mide antes de acomodar, y la que ya estaba viaja a su lugar. La que se cierra sigue
  // montada mientras sale por su orilla.
  const duo = useRef<[string, string] | null>(null);
  const [out, setOut] = useState<{ id: string; pane: Pane } | null>(null);
  if (!!duo.current !== pair) {
    markPanels();
    const here = route.kind !== "task" ? null : left ? route.id : second, i = duo.current?.indexOf(here ?? "") ?? -1;
    setOut(i < 0 || reducedMotion() ? null : { id: duo.current![1 - i], pane: i ? "main" : "beside" });
  }
  duo.current = pair ? [(route as { id: string }).id, second!] : null;
  // Si la vuelves a abrir mientras sale, deja de salir: dos hermanas con la misma llave traban la ventana.
  const going = out && ![left && route.kind === "task" && route.id, right && second].includes(out.id) ? out : null;
  const paired = useRef(pair);
  useEffect(() => {
    const at = document.activeElement;
    if (paired.current && !pair && (at === document.body || at?.closest("[inert]"))) document.querySelector<HTMLElement>(".pane:not(.is-leaving) .compose textarea")?.focus({ preventScroll: true });
    paired.current = pair;
  }, [pair]);
  useEffect(() => {
    const t = out && setTimeout(() => setOut(null), ms("travel") + 40);
    return () => void (t && clearTimeout(t));
  }, [out]);
  useEffect(() => noteBesideShown(right), [right]);
  useEffect(() => setPair(!!second), [second]);
  // Atajo global (Ajustes › Pilas): Rust ya trajo la ventana al frente; abre la captura rápida.
  const capture = useWork((s) => s.capture);
  useEffect(() => {
    if (capture > 0) setPalette((p) => p ?? {});
  }, [capture]);

  // Lo que pides desde una «ventana aparte» de la vista previa va a tu mensaje en esa tarea (work/vistaAsk.ts).
  useEffect(() => {
    let off: (() => void) | undefined;
    let gone = false;
    void listen<{ taskId: string; text: string }>("vista-ask", (e) => {
      queueAsk(e.payload.taskId, e.payload.text);
      if (currentRoute().kind !== "task" || (currentRoute() as { id?: string }).id !== e.payload.taskId) navigate({ kind: "task", id: e.payload.taskId });
    }).then((u) => (gone ? u() : (off = u)));
    return () => {
      gone = true;
      off?.();
    };
  }, []);

  useEffect(() => {
    void startWork();
    const offFocus = keepFocus();
    void appInfo()
      .then((i) => setTestInstance(i.test))
      .catch(() => undefined);
    const offFolds = installFolds();
    const off = installTooltips();
    // Soltar algo del Explorador sobre la ventana. Si ninguna vista espera una carpeta (la del proyecto
    // que estás cambiando, «Nuevo proyecto» ya abierta), se abre «Nuevo proyecto» con ella.
    const offDrop = installFolderDrop();
    const offDefault = onFolderDrop(({ folders, files }) => {
      if (!folders.length) {
        notify(`${files === 1 ? "Eso es un archivo" : "Eso son archivos"}: suelta una carpeta para abrirla como proyecto.`);
        return;
      }
      if (folders.length > 1) notify(`Elegí «${leafOf(folders[0])}»: suelta una carpeta a la vez.`);
      closeOverlay();
      navigate({ kind: "new-project", focus: "open", chosen: folders[0] });
    });
    // Las demás vistas: al acercarte al menú o tocar ⌘ (vas por ⌘K), o un momento después de abrir.
    const soon = setTimeout(() => void bringViews(), 1200);
    const near = (e: PointerEvent) => (e.target as Element | null)?.closest?.(".nav-panel") && void bringViews();
    const mod = (e: KeyboardEvent) => (e.key === "Meta" || e.key === "Control") && void bringViews();
    window.addEventListener("pointerover", near, { passive: true });
    window.addEventListener("keydown", mod, { passive: true });
    return () => {
      clearTimeout(soon);
      window.removeEventListener("pointerover", near);
      window.removeEventListener("keydown", mod);
      off();
      offFolds();
      offFocus();
      offDrop();
      offDefault();
    };
  }, []);

  // Primera vez: sin ningún modelo de Pi, al arrancar se abre el asistente (una vez por arranque; work/onboarding.ts).
  const catalog = useModels();
  useEffect(() => {
    if (!ready || !catalog || onboardingChecked()) return;
    const open = shouldAutoOpen(catalog, currentRoute().kind, { dismissed: onboardingDismissed(), checked: false });
    markOnboardingChecked();
    if (open) navigate({ kind: "welcome" });
  }, [ready, catalog]);

  // Volviste después de un buen rato (lo decide Rust con los eventos de la ventana): el resumen.
  useEffect(() => {
    if (returned) void markBack(returned.since);
  }, [returned]);

  // Elegir una rutina es navegar, pero la vista es la misma: volver a montarla perdía el lugar de la lista.
  const routeKey = "id" in route && route.kind !== "routines" ? `${route.kind}:${route.id}` : route.kind;
  // Ventana angosta: elegir otra vista recoge el panel que salió encima.
  useEffect(() => {
    closeOverlay();
  }, [routeKey]);

  const convs = useConversations();
  const news = useNews(convs);
  useAutoClose(convs.all, ready && convs.ready, [route.kind === "task" ? route.id : null, beside.id]);
  const goNext = useRef(() => undefined as void);
  goNext.current = () => {
    const next = nextWaiting(convs.groups, activeTask());
    if (next) navigate({ kind: "task", id: next.task.id, focus: next.st === "fail" ? "delivery" : "need" });
    else if (convs.all.some((c) => c.st === "turn" || c.st === "fail")) showNeedHere();
    else notify("Nada te espera.");
  };
  const onNext = useCallback(() => goNext.current(), []);
  // Sin proyecto, «Nueva tarea o buscar» (⌘K). El «+» de un proyecto abre ahí una conversación nueva.
  const newTask = useCallback((projectId?: string) => {
    if (!projectId) return setPalette({});
    closeOverlay();
    navigate({ kind: "new-task", id: projectId });
    // Si ya estabas en ella, el cursor vuelve a su caja.
    document.querySelector<HTMLElement>(".compose textarea")?.focus({ preventScroll: true });
  }, []);

  const paletteOpen = !!palette;
  useEffect(() => {
    /** Un diálogo abierto (la paleta aparte): las teclas son suyas; navegar detrás lo cerraría con lo que llevas escrito. */
    const covered = () => !paletteOpen && !!document.querySelector("[aria-modal='true']:not(.se-va)");
    const onKey = (e: KeyboardEvent) => {
      if (covered() && (e.key === "Escape" || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "k")) return;
      // En Mac, Control y ⌥← son del texto (final del renglón, la palabra de antes): mientras escribes, los atajos van con ⌘.
      const typing = MAC && isField(e.target);
      const mod = e.metaKey || (e.ctrlKey && !typing);
      // ⌘[ y ⌘] por lo que escriben; por su lugar, solo si ahí no están «+» ni «−», que son del tamaño. En un teclado sin
      // corchetes a la mano, ⌥⌘← y ⌥⌘→.
      const bracket = { "[": -1, "]": 1 }[e.key] ?? (/^[-+=_]$/.test(e.key) ? 0 : { BracketLeft: -1, BracketRight: 1 }[e.code]);
      const way = e.shiftKey ? 0 : mod && !e.altKey ? bracket : e.altKey && (MAC && e.metaKey ? !e.ctrlKey : !mod && !typing) ? { ArrowLeft: -1, ArrowRight: 1 }[e.key] : 0;
      if (way) {
        e.preventDefault();
        if (way < 0) goBack();
        else goForward();
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => (p ? null : { byKey: true }));
      } else if (mod && !e.shiftKey && (e.key.toLowerCase() === "b" || (MAC && e.code === "KeyB"))) {
        // Ctrl+B: el menú (completo o solo íconos); Ctrl+Alt+B: la Ficha (en una conversación). En Mac, Opción cambia
        // la letra (⌥B = «∫»): ahí cuenta la tecla.
        e.preventDefault();
        if (!e.altKey) togglePanel("side");
        else if (document.getElementById("now-panel")) togglePanel("now");
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "j") {
        // Ctrl+J: la siguiente que te espera (otra vez: la que sigue).
        e.preventDefault();
        goNext.current();
      } else if (mod && !e.shiftKey && !e.altKey && (e.key === "1" || e.key === "2")) {
        // Ctrl+1: a la caja. Con dos conversaciones al lado, Ctrl+1 y Ctrl+2 van a la de la izquierda y a la de la derecha.
        const box = [...document.querySelectorAll<HTMLElement>(".compose textarea, .start-box textarea")][Number(e.key) - 1];
        if (!box) return;
        e.preventDefault();
        box.focus({ preventScroll: true });
      } else if (e.key === "Escape" && !paletteOpen) {
        const p = closeOverlay();
        if (p) e.preventDefault(), document.getElementById(`handle-${p}`)?.focus({ preventScroll: true });
        // «Nuevo proyecto» es una vista, no un diálogo, pero Esc la cierra igual (fuera de los campos).
        else if (!e.defaultPrevented && currentRoute().kind === "new-project" && !(e.target as Element | null)?.closest?.("input, textarea, select")) closeNewProject();
      }
    };
    // Botones laterales del ratón: atrás / adelante.
    const onMouse = (e: MouseEvent) => {
      if (covered()) return;
      if (e.button === 3) goBack();
      if (e.button === 4) goForward();
    };
    // Un archivo soltado fuera de una zona no debe hacer que la ventana navegue a él.
    const stopFiles = (e: DragEvent) => {
      if (!e.defaultPrevented && e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    // Ventana angosta: un clic afuera del panel que salió lo recoge.
    const away = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t && !t.closest(".nav-panel, .now-panel, .edge-handle, [data-edge], .palette-overlay, .toasts")) closeOverlay();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mouseup", onMouse);
    window.addEventListener("dragover", stopFiles);
    window.addEventListener("drop", stopFiles);
    window.addEventListener("pointerdown", away);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mouseup", onMouse);
      window.removeEventListener("dragover", stopFiles);
      window.removeEventListener("drop", stopFiles);
      window.removeEventListener("pointerdown", away);
    };
  }, [paletteOpen]);

  const sideOpen = isPanelOpen("side", panels);
  const nowOpen = isPanelOpen("now", panels);

  return (
    <div
      className={`app ${ctx ? "has-now" : ""} ${panelClasses(panels, ctx)}${dropping ? " is-dropping" : ""}${ctx && panels.nowW ? " has-preview" : ""}${MAC ? " is-mac" : ""}`}
      style={ctx && panels.nowW ? ({ "--now-w": `min(${panels.nowW}px, calc(100vw - var(--side-cur, var(--rail, 56px)) - 4 * var(--gap) - 350px))` } as CSSProperties) : undefined}
    >
      <GlassCanvas />
      <button
        type="button"
        className="skip"
        onClick={() => {
          const first = main.current?.querySelector<HTMLElement>("[data-first]");
          if (first) first.focus();
          else park(main.current);
        }}
      >
        Saltar al contenido
      </button>
      {/* La orilla de arriba también arrastra la ventana. */}
      <div className="drag-edge" data-tauri-drag-region aria-hidden="true" />
      <Sidebar convs={convs} testInstance={testInstance} sideOpen={sideOpen} onNewTask={newTask} running={marcha} onRunning={() => setMarcha((v) => !v)} onNext={onNext} />

      <main className="main" ref={main}>
        {/* La hoja está desde el primer cuadro: lo que llega es lo de adentro. */}
        {!ready && <div className="task lienzo" aria-busy="true" />}
        {error && (
          <div className="task lienzo">
            <Empty error={cantRead("tus proyectos y tareas", error)} onRetry={() => void startWork(true)} />
          </div>
        )}
        {ready && !error && route.kind === "task" && (
          <div className={`panes${pair ? " is-pair" : ""}`}>
            {going?.pane === "main" && <ConvPane key={going.id} {...going} on={false} leaving others={convs.all} />}
            {left && <ConvPane key={route.id} pane="main" on={!right || beside.on === "main"} id={route.id} focus={route.focus} others={convs.all} />}
            {right && <ConvPane key={second} pane="beside" on={!left || beside.on === "beside"} id={second!} focus={beside.focus} others={convs.all} />}
            {going?.pane === "beside" && <ConvPane key={going.id} {...going} on={false} leaving others={convs.all} />}
          </div>
        )}
        {ready && !error && route.kind !== "task" && (
          <ErrorBoundary key={routeKey} name="vista" sheet>
            {route.kind === "home" && <HomeView convs={convs} />}
            {route.kind === "project" && <ProjectView id={route.id} tab={route.tab ?? "tasks"} />}
            {route.kind === "settings" && <SettingsView section={route.section} />}
            {route.kind === "team" && <TeamView tab={route.tab} agent={route.agent} model={route.model} />}
            {route.kind === "memory" && <MemoryView tab={route.tab} scope={route.scope} note={route.note} bring={route.bring} teach={route.teach} />}
            {route.kind === "skills" && <SkillsView tab={route.tab} />}
            {route.kind === "routines" && <RoutinesView id={route.id} prompt={route.prompt} projectId={route.projectId} />}
            {route.kind === "new-task" && <NewTaskView projectId={route.id} />}
            {route.kind === "new-project" && <NewProjectView focus={route.focus} chosen={route.chosen} name={route.name} />}
            {route.kind === "welcome" && <WelcomeView />}
          </ErrorBoundary>
        )}
      </main>

      {ctx && (
        <aside className="panel now-panel ctx-panel" id="now-panel" aria-label="Ficha y Artifacts" inert={!nowOpen}>
          <div className="side-slot" id="ctx-slot" />
        </aside>
      )}

      {palette && (
        <ErrorBoundary name="Buscar" onGone={() => setPalette(null)}>
          <CommandPalette byKey={palette.byKey} onClose={() => setPalette(null)} />
        </ErrorBoundary>
      )}
      {marcha && (
        <ErrorBoundary name="En marcha" onGone={() => setMarcha(false)}>
          <RunningPanel onClose={() => setMarcha(false)} />
        </ErrorBoundary>
      )}
      {quitAsk && <QuitDialog active={quitAsk.active} />}
      <ShortcutHost />
      <p className="sr" role="status">
        {news}
      </p>
      <ToastHost />
    </div>
  );
}
