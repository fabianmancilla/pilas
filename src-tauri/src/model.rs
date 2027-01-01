//! Reglas de estado de Pilas (docs/PLAN-PROYECTOS.md §4).
//!
//! - **Tarea**: la decide el usuario (backlog → siguiente → en curso → revisión → hecha).
//!   El sistema solo la pone *en curso* al ejecutarla y *en revisión* cuando el turno termina.
//! - **Ejecución**: la informa el sistema (en cola, trabajando, te necesita, revisión, falló…).
//!
//! Cada máquina es UNA función pura (`task_transition`, `run_transition`). Nadie más decide
//! transiciones: db.rs y el pool solo las aplican. Las pruebas de tabla de abajo son la
//! especificación ejecutable.

use std::fmt;

use serde::{Deserialize, Serialize};

// ───────────────────────────── Tarea ─────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskStatus {
    Backlog,
    Next,
    Doing,
    Review,
    Done,
    Archived,
}

impl TaskStatus {
    pub const ALL: [TaskStatus; 6] = [
        TaskStatus::Backlog,
        TaskStatus::Next,
        TaskStatus::Doing,
        TaskStatus::Review,
        TaskStatus::Done,
        TaskStatus::Archived,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            TaskStatus::Backlog => "backlog",
            TaskStatus::Next => "next",
            TaskStatus::Doing => "doing",
            TaskStatus::Review => "review",
            TaskStatus::Done => "done",
            TaskStatus::Archived => "archived",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|t| t.as_str() == s)
    }

    /// Nombre para mensajes al usuario: los de la ventana (`TASK_STATUS_LABEL`).
    pub fn label(self) -> &'static str {
        match self {
            TaskStatus::Backlog => "backlog",
            TaskStatus::Next => "siguiente",
            TaskStatus::Doing => "en curso",
            TaskStatus::Review => "entregada",
            TaskStatus::Done => "cerrada",
            TaskStatus::Archived => "archivada",
        }
    }
}

/// Lo que le puede pasar a una tarea.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskEvent {
    // Usuario
    /// Mover a mano (incluye la palomita de "hecha" y archivar). A *revisión* no se mueve a mano.
    MoveTo(TaskStatus),
    /// Revisión → hecha.
    Accept,
    /// Revisión → en curso, en la misma conversación.
    RequestChanges,
    /// Otra ejecución desde cero (otro modelo, Claude Code…).
    NewAttempt,
    /// Revisión (o en curso sin ejecución activa) → siguiente.
    Discard,
    /// Deshacer el cierre: hecha → revisión si su ejecución entregó; en curso si falló o la detuviste.
    Reopen { delivered: bool },
    // Sistema
    /// Una ejecución de la tarea arrancó (o se reanudó con un mensaje nuevo).
    RunStarted,
    /// La ejecución terminó su turno sin error.
    RunReachedReview,
}

impl fmt::Display for TaskEvent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TaskEvent::MoveTo(t) => write!(f, "mover a «{}»", t.label()),
            TaskEvent::Accept => f.write_str("cerrar"),
            TaskEvent::RequestChanges => f.write_str("pedir cambios"),
            TaskEvent::NewAttempt => f.write_str("lanzar otro intento"),
            TaskEvent::Discard => f.write_str("descartar"),
            TaskEvent::Reopen { .. } => f.write_str("reabrir"),
            TaskEvent::RunStarted => f.write_str("ejecutar"),
            TaskEvent::RunReachedReview => f.write_str("entregar"),
        }
    }
}

/// Lo que la regla necesita saber del resto del sistema.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct TaskCtx {
    /// Hay una ejecución de esta tarea en cola, trabajando, esperando o pidiendo algo.
    pub active_run: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome<S> {
    To(S),
    /// Evento del sistema que no aplica en este estado: no se cambia nada (no es error).
    Ignore,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TransitionError {
    NotAllowed { what: String, from: &'static str },
    ActiveRun,
}

impl fmt::Display for TransitionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TransitionError::NotAllowed { what, from } => {
                write!(f, "no se puede {what} cuando está en «{from}»")
            }
            TransitionError::ActiveRun => {
                f.write_str("la tarea tiene una ejecución en curso: detenla primero")
            }
        }
    }
}

impl std::error::Error for TransitionError {}

pub fn task_transition(
    from: TaskStatus,
    ev: TaskEvent,
    ctx: TaskCtx,
) -> Result<Outcome<TaskStatus>, TransitionError> {
    use TaskStatus::*;
    let no = || TransitionError::NotAllowed { what: ev.to_string(), from: from.label() };
    let to = match ev {
        TaskEvent::MoveTo(to) => {
            if to == from || to == Review {
                return Err(no());
            }
            // Con una ejecución viva, la tarea sigue "en curso" hasta que se detenga.
            if ctx.active_run {
                return Err(TransitionError::ActiveRun);
            }
            to
        }
        TaskEvent::Accept => match from {
            Review if !ctx.active_run => Done,
            Review => return Err(TransitionError::ActiveRun),
            _ => return Err(no()),
        },
        TaskEvent::RequestChanges => match from {
            Review => Doing,
            _ => return Err(no()),
        },
        TaskEvent::NewAttempt => match from {
            Review | Doing if !ctx.active_run => Doing,
            Review | Doing => return Err(TransitionError::ActiveRun),
            _ => return Err(no()),
        },
        TaskEvent::Discard => match from {
            Review | Doing if !ctx.active_run => Next,
            Review | Doing => return Err(TransitionError::ActiveRun),
            _ => return Err(no()),
        },
        TaskEvent::Reopen { delivered } => match from {
            Done if ctx.active_run => return Err(TransitionError::ActiveRun),
            Done if delivered => Review,
            Done => Doing,
            _ => return Err(no()),
        },
        TaskEvent::RunStarted => match from {
            Doing => return Ok(Outcome::Ignore),
            Archived => return Err(no()),
            _ => Doing,
        },
        TaskEvent::RunReachedReview => match from {
            Doing => Review,
            _ => return Ok(Outcome::Ignore),
        },
    };
    Ok(Outcome::To(to))
}

// ─────────────────────────── Ejecución ───────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunState {
    Queued,
    Starting,
    Working,
    Waiting,
    NeedsYou,
    Review,
    Failed,
    Stopped,
    Closed,
}

impl RunState {
    pub const ALL: [RunState; 9] = [
        RunState::Queued,
        RunState::Starting,
        RunState::Working,
        RunState::Waiting,
        RunState::NeedsYou,
        RunState::Review,
        RunState::Failed,
        RunState::Stopped,
        RunState::Closed,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            RunState::Queued => "queued",
            RunState::Starting => "starting",
            RunState::Working => "working",
            RunState::Waiting => "waiting",
            RunState::NeedsYou => "needs_you",
            RunState::Review => "review",
            RunState::Failed => "failed",
            RunState::Stopped => "stopped",
            RunState::Closed => "closed",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|r| r.as_str() == s)
    }

    pub fn label(self) -> &'static str {
        match self {
            RunState::Queued => "en cola",
            RunState::Starting => "arrancando",
            RunState::Working => "trabajando",
            RunState::Waiting => "esperando turno",
            RunState::NeedsYou => "tu turno",
            RunState::Review => "entregada",
            RunState::Failed => "falló",
            RunState::Stopped => "detenida",
            RunState::Closed => "cerrada",
        }
    }

    /// Ocupa (o espera) un lugar en el pool: la tarea no se puede mover ni archivar.
    pub fn is_active(self) -> bool {
        matches!(
            self,
            RunState::Queued | RunState::Starting | RunState::Working | RunState::Waiting | RunState::NeedsYou
        )
    }

    /// Estados activos como lista SQL (`'queued','starting',…`).
    pub fn active_sql_list() -> String {
        Self::ALL
            .into_iter()
            .filter(|s| s.is_active())
            .map(|s| format!("'{}'", s.as_str()))
            .collect::<Vec<_>>()
            .join(",")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RunEvent {
    /// El pool le dio lugar.
    Admitted,
    /// El proceso está listo y recibió el mensaje.
    Ready,
    /// Espera un turno de modelo, el modelo local o el escritorio (repartidor de F2).
    #[allow(dead_code)]
    Wait,
    /// Obtuvo el turno (repartidor de F2).
    #[allow(dead_code)]
    Resumed,
    /// Un diálogo (permiso o pregunta) quedó pendiente.
    DialogOpened,
    /// Ya no quedan diálogos pendientes.
    DialogsResolved,
    /// El turno terminó sin error.
    TurnEnded,
    /// Error del proveedor tras los reintentos, u otra falla definitiva.
    Failed,
    /// El usuario la detuvo.
    Stop,
    /// Mensaje nuevo, pedir cambios, reintentar o continuar.
    Continue,
    /// La tarea se aceptó o se descartó.
    Close,
    /// Deshacer el cierre: vuelve a como estaba.
    Reopen { was: RunState },
    /// El proceso murió sin que se lo pidieran; `recoverable` = quedan intentos de recuperación.
    Crashed { recoverable: bool },
    /// El agente retomó por su cuenta (sin mensaje tuyo) en una ejecución ya terminada: Claude Code
    /// cuando acaba un subagente o un comando de fondo, o Pi cuando una extensión abre un turno. Desde
    /// detenida o cerrada, no: la detuviste o ya la diste por buena.
    SelfStarted,
}

impl fmt::Display for RunEvent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let s = match self {
            RunEvent::Admitted => "admitir",
            RunEvent::Ready => "empezar",
            RunEvent::Wait => "esperar turno",
            RunEvent::Resumed => "reanudar",
            RunEvent::DialogOpened => "pedirte algo",
            RunEvent::DialogsResolved => "seguir tras tu respuesta",
            RunEvent::TurnEnded => "terminar el turno",
            RunEvent::Failed => "fallar",
            RunEvent::Stop => "detener",
            RunEvent::Continue => "continuar",
            RunEvent::Close => "cerrar",
            RunEvent::Reopen { .. } => "reabrir",
            RunEvent::Crashed { .. } => "recuperarse de una caída",
            RunEvent::SelfStarted => "retomar por su cuenta",
        };
        f.write_str(s)
    }
}

pub fn run_transition(from: RunState, ev: RunEvent) -> Result<RunState, TransitionError> {
    use RunEvent as E;
    use RunState as S;
    let to = match (from, ev) {
        (S::Queued, E::Admitted) => S::Starting,
        (S::Starting, E::Ready) => S::Working,
        (S::Working, E::Wait) => S::Waiting,
        (S::Waiting, E::Resumed) => S::Working,
        (S::Working | S::Waiting | S::NeedsYou, E::DialogOpened) => S::NeedsYou,
        (S::NeedsYou, E::DialogsResolved) => S::Working,
        (S::Working | S::Waiting | S::NeedsYou, E::TurnEnded) => S::Review,
        (S::Starting | S::Working | S::Waiting | S::NeedsYou, E::Failed) => S::Failed,
        (S::Queued | S::Starting | S::Working | S::Waiting | S::NeedsYou, E::Stop) => S::Stopped,
        (S::Review | S::Failed | S::Stopped, E::Continue) => S::Queued,
        (S::Review | S::Failed | S::Stopped, E::Close) => S::Closed,
        (S::Closed, E::Reopen { was: was @ (S::Review | S::Failed | S::Stopped) }) => was,
        (S::Review | S::Failed, E::SelfStarted) => S::Working,
        (S::Starting | S::Working | S::Waiting | S::NeedsYou, E::Crashed { recoverable: true }) => S::Starting,
        (S::Starting | S::Working | S::Waiting | S::NeedsYou, E::Crashed { recoverable: false }) => S::Failed,
        // El proceso de una ejecución sin trabajo murió: la ejecución sigue igual (se reanuda al usarla).
        (S::Review | S::Failed | S::Stopped, E::Crashed { .. }) => from,
        _ => return Err(TransitionError::NotAllowed { what: ev.to_string(), from: from.label() }),
    };
    Ok(to)
}

// ──────────────────────────── Pruebas ────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    /// Especificación escrita aparte de la implementación: `estado: evento=destino …`.
    /// Todo par (estado, evento) que no aparece debe ser un error.
    const RUN_SPEC: &str = "
        queued:    admitted=starting stop=stopped
        starting:  ready=working failed=failed stop=stopped crash+=starting crash-=failed
        working:   wait=waiting dialog=needs_you turn_end=review failed=failed stop=stopped crash+=starting crash-=failed
        waiting:   resumed=working dialog=needs_you turn_end=review failed=failed stop=stopped crash+=starting crash-=failed
        needs_you: dialog=needs_you resolved=working turn_end=review failed=failed stop=stopped crash+=starting crash-=failed
        review:    continue=queued close=closed crash+=review crash-=review self=working
        failed:    continue=queued close=closed crash+=failed crash-=failed self=working
        stopped:   continue=queued close=closed crash+=stopped crash-=stopped
        closed:    reopen_review=review reopen_failed=failed reopen_stopped=stopped
    ";

    const RUN_EVENTS: [(&str, RunEvent); 18] = [
        ("admitted", RunEvent::Admitted),
        ("ready", RunEvent::Ready),
        ("wait", RunEvent::Wait),
        ("resumed", RunEvent::Resumed),
        ("dialog", RunEvent::DialogOpened),
        ("resolved", RunEvent::DialogsResolved),
        ("turn_end", RunEvent::TurnEnded),
        ("failed", RunEvent::Failed),
        ("stop", RunEvent::Stop),
        ("continue", RunEvent::Continue),
        ("close", RunEvent::Close),
        ("reopen_review", RunEvent::Reopen { was: RunState::Review }),
        ("reopen_failed", RunEvent::Reopen { was: RunState::Failed }),
        ("reopen_stopped", RunEvent::Reopen { was: RunState::Stopped }),
        // Nada se cierra mientras trabaja: no hay a qué volver.
        ("reopen_working", RunEvent::Reopen { was: RunState::Working }),
        ("crash+", RunEvent::Crashed { recoverable: true }),
        ("crash-", RunEvent::Crashed { recoverable: false }),
        ("self", RunEvent::SelfStarted),
    ];

    fn parse_spec(spec: &str) -> HashMap<(String, String), String> {
        let mut map = HashMap::new();
        for line in spec.lines().map(str::trim).filter(|l| !l.is_empty()) {
            let (state, rest) = line.split_once(':').expect("línea sin ':'");
            for pair in rest.split_whitespace() {
                let (ev, to) = pair.split_once('=').expect("par sin '='");
                map.insert((state.trim().to_string(), ev.to_string()), to.to_string());
            }
        }
        map
    }

    #[test]
    fn ejecucion_cumple_la_tabla_completa() {
        let spec = parse_spec(RUN_SPEC);
        let mut checked = 0;
        for from in RunState::ALL {
            for (name, ev) in RUN_EVENTS {
                let got = run_transition(from, ev);
                match spec.get(&(from.as_str().to_string(), name.to_string())) {
                    Some(to) => assert_eq!(
                        got.as_ref().map(|s| s.as_str()),
                        Ok(to.as_str()),
                        "{} + {name}",
                        from.as_str()
                    ),
                    None => assert!(got.is_err(), "{} + {name} debería ser error, dio {got:?}", from.as_str()),
                }
                checked += 1;
            }
        }
        assert_eq!(checked, 9 * 18);
        // Todo lo de la tabla existe como estado.
        for (state, _) in spec.keys() {
            assert!(RunState::parse(state).is_some(), "estado desconocido en la tabla: {state}");
        }
    }

    #[test]
    fn ejecucion_recorrido_tipico() {
        use RunEvent::*;
        let mut s = RunState::Queued;
        for ev in [Admitted, Ready, Wait, Resumed, DialogOpened, DialogsResolved, TurnEnded, Continue, Admitted, Ready, TurnEnded, Close] {
            s = run_transition(s, ev).unwrap_or_else(|e| panic!("{e}"));
        }
        assert_eq!(s, RunState::Closed);
    }

    #[test]
    fn estados_activos() {
        let active: Vec<_> = RunState::ALL.into_iter().filter(|s| s.is_active()).map(|s| s.as_str()).collect();
        assert_eq!(active, ["queued", "starting", "working", "waiting", "needs_you"]);
        assert_eq!(RunState::active_sql_list(), "'queued','starting','working','waiting','needs_you'");
    }

    /// Tarea sin ejecución activa. `ignore` = evento del sistema que no cambia nada.
    const TASK_SPEC: &str = "
        backlog:  to_next=next to_doing=doing to_done=done to_archived=archived run_started=doing review_reached=ignore
        next:     to_backlog=backlog to_doing=doing to_done=done to_archived=archived run_started=doing review_reached=ignore
        doing:    to_backlog=backlog to_next=next to_done=done to_archived=archived new_attempt=doing discard=next run_started=ignore review_reached=review
        review:   to_backlog=backlog to_next=next to_doing=doing to_done=done to_archived=archived accept=done request_changes=doing new_attempt=doing discard=next run_started=doing review_reached=ignore
        done:     to_backlog=backlog to_next=next to_doing=doing to_archived=archived reopen+=review reopen-=doing run_started=doing review_reached=ignore
        archived: to_backlog=backlog to_next=next to_doing=doing to_done=done review_reached=ignore
    ";

    fn task_events() -> Vec<(String, TaskEvent)> {
        let mut v: Vec<(String, TaskEvent)> = TaskStatus::ALL
            .into_iter()
            .map(|t| (format!("to_{}", t.as_str()), TaskEvent::MoveTo(t)))
            .collect();
        v.extend([
            ("accept".to_string(), TaskEvent::Accept),
            ("request_changes".to_string(), TaskEvent::RequestChanges),
            ("new_attempt".to_string(), TaskEvent::NewAttempt),
            ("discard".to_string(), TaskEvent::Discard),
            ("reopen+".to_string(), TaskEvent::Reopen { delivered: true }),
            ("reopen-".to_string(), TaskEvent::Reopen { delivered: false }),
            ("run_started".to_string(), TaskEvent::RunStarted),
            ("review_reached".to_string(), TaskEvent::RunReachedReview),
        ]);
        v
    }

    #[test]
    fn tarea_cumple_la_tabla_completa() {
        let spec = parse_spec(TASK_SPEC);
        let events = task_events();
        for from in TaskStatus::ALL {
            for (name, ev) in &events {
                let got = task_transition(from, *ev, TaskCtx::default());
                match spec.get(&(from.as_str().to_string(), name.clone())).map(String::as_str) {
                    Some("ignore") => assert_eq!(got, Ok(Outcome::Ignore), "{} + {name}", from.as_str()),
                    Some(to) => assert_eq!(
                        got,
                        Ok(Outcome::To(TaskStatus::parse(to).expect("destino válido"))),
                        "{} + {name}",
                        from.as_str()
                    ),
                    None => assert!(got.is_err(), "{} + {name} debería ser error, dio {got:?}", from.as_str()),
                }
            }
        }
    }

    #[test]
    fn tarea_con_ejecucion_activa_no_se_mueve_a_mano() {
        let ctx = TaskCtx { active_run: true };
        for to in [TaskStatus::Backlog, TaskStatus::Next, TaskStatus::Done, TaskStatus::Archived] {
            assert_eq!(task_transition(TaskStatus::Doing, TaskEvent::MoveTo(to), ctx), Err(TransitionError::ActiveRun));
        }
        assert_eq!(task_transition(TaskStatus::Review, TaskEvent::Accept, ctx), Err(TransitionError::ActiveRun));
        assert_eq!(task_transition(TaskStatus::Doing, TaskEvent::Discard, ctx), Err(TransitionError::ActiveRun));
        assert_eq!(task_transition(TaskStatus::Doing, TaskEvent::NewAttempt, ctx), Err(TransitionError::ActiveRun));
        assert_eq!(task_transition(TaskStatus::Done, TaskEvent::Reopen { delivered: true }, ctx), Err(TransitionError::ActiveRun));
        // Lo que hace el sistema no depende de eso.
        assert_eq!(task_transition(TaskStatus::Doing, TaskEvent::RunReachedReview, ctx), Ok(Outcome::To(TaskStatus::Review)));
        assert_eq!(task_transition(TaskStatus::Review, TaskEvent::RequestChanges, ctx), Ok(Outcome::To(TaskStatus::Doing)));
    }

    #[test]
    fn mensajes_en_espanol() {
        let err = task_transition(TaskStatus::Backlog, TaskEvent::Accept, TaskCtx::default()).unwrap_err();
        assert_eq!(err.to_string(), "no se puede cerrar cuando está en «backlog»");
        let err = run_transition(RunState::Closed, RunEvent::Continue).unwrap_err();
        assert_eq!(err.to_string(), "no se puede continuar cuando está en «cerrada»");
    }

    #[test]
    fn nombres_ida_y_vuelta() {
        for t in TaskStatus::ALL {
            assert_eq!(TaskStatus::parse(t.as_str()), Some(t));
            assert_eq!(serde_json::to_string(&t).unwrap(), format!("\"{}\"", t.as_str()));
        }
        for r in RunState::ALL {
            assert_eq!(RunState::parse(r.as_str()), Some(r));
            assert_eq!(serde_json::to_string(&r).unwrap(), format!("\"{}\"", r.as_str()));
        }
    }
}
