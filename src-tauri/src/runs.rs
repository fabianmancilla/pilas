//! Interpreta los registros que Pi emite por stdout (docs de Pi: json.md, rpc-extension-ui.md) y
//! los convierte en efectos para la ejecución: actividad ("editando policy.ts"), diálogos
//! pendientes y fin de turno (bien, con error o abortado).
//!
//! Es puro y sin procesos: el pool le pasa cada registro y aplica los efectos (base + avisos).

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Título del diálogo con que el guardián pide turno y clave del widget con que lo suelta
/// (broker.rs; protocolo probado en bench/turnos). Nunca llegan a la UI.
pub const TURN_KEY: &str = "pilas:turno";

/// Título del diálogo con que el guardián le pregunta algo a Pilas (`{kind, …}`; p. ej. qué cambios
/// sin aceptar tienen otras tareas en este repositorio). Lo responde el pool; nunca llega a la UI.
pub const QUERY_KEY: &str = "pilas:consulta";

/// z.ai rechazó una llamada por ir muchas a la vez o muy seguidas. Su código, no el 429: con ese mismo número
/// dice que se acabó el plan (1308). Los mismos que engine/lib/provider-error.ts › tooManyAtOnce.
pub fn too_many_at_once(error: &str) -> bool {
    error.contains("429") && ["\"1302\"", "\"1303\"", "\"1305\""].iter().any(|c| error.contains(c))
}

/// «reintentando 1/5: …»; por ritmo no es una falla: lo dice en palabras y sin el JSON del proveedor.
fn retry_text(attempt: i64, max: i64, error: &str) -> String {
    let why = if too_many_at_once(error) { "z.ai está al tope, espera su lugar".into() } else { clip(error, 60) };
    format!("reintentando {attempt}/{max}: {why}")
}

/// Registro del canal de turnos o de consultas: el pool no lo reenvía a la ventana.
pub fn is_turn_record(v: &Value) -> bool {
    let title = v.get("title").and_then(Value::as_str);
    v.get("type").and_then(Value::as_str) == Some("extension_ui_request")
        && (title == Some(TURN_KEY) || title == Some(QUERY_KEY) || v.get("widgetKey").and_then(Value::as_str) == Some(TURN_KEY))
}

/// Diálogo pedido por una extensión (permiso del guardián o pregunta) que espera respuesta.
#[derive(Clone, Debug, PartialEq)]
pub struct Dialog {
    pub id: String,
    pub method: String,
    pub title: String,
    /// `permission` (guardián) | `question`
    pub kind: &'static str,
    /// Pi lo resuelve solo al vencer (`undefined` = rechazar en los permisos).
    pub timeout_ms: Option<u64>,
    /// El registro completo, para que la UI pueda responderlo después.
    pub request: Value,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Effect {
    Activity(Option<String>),
    DialogOpened(Dialog),
    /// El guardián pide turno (`pilas:turno`): lo responde el repartidor, nunca la UI. Con datos
    /// inválidos llega con campos vacíos y el pool lo concede para no trabar a nadie.
    TurnAsked { dialog_id: String, lease: String, resource: String, who: String },
    /// Soltó un turno o abandonó su pedido (abortado). `change`: lo que escribió en un archivo con
    /// ese turno (`{path, key, tool, before, after, added, removed}`; F2.6).
    TurnReleased { lease: String, why: String, change: Option<Value> },
    /// Consulta del guardián (`pilas:consulta`): la responde el pool.
    Query { dialog_id: String, query: Value },
    /// Quien abrió el diálogo lo abandonó sin respuesta (p. ej. Claude Code rechazó la herramienta al
    /// corregirlo): widget `pilas:dialogo` `{"closed": id}`. La tarjeta se cierra.
    DialogAbandoned(String),
    /// Pi no tiene más trabajo automático para este turno (`agent_settled`).
    TurnSettled { aborted: bool, error: Option<String> },
    /// El agente publicó su plan con `task_plan` (F2.8): `{steps, done}` ya normalizado.
    Plan(Value),
    /// Dólares que no salen en las cuentas de Pi (F2.9): una corrida de Claude Code o lo que
    /// gastaron los subagentes desde la última foto.
    ExtraCost(f64),
    /// Propuso una ruta con `plan_propose` (F4.3): lo que devolvió la herramienta (ya normalizado por
    /// ella; roadmap.rs lo vuelve a acotar) y el id del llamado.
    Proposal { call_id: String, body: Value },
    /// Empezó un turno (`agent_start`). Si la ejecución ya había terminado (revisión o falla), el agente
    /// retomó por su cuenta —Claude Code al acabar algo de fondo, una extensión de Pi— y el pool la
    /// vuelve a «trabajando»; si no (la arrancó el pool), no cambia nada.
    TurnStarted,
}

/// Un subagente o comando de fondo vivo («En marcha»), de la foto `pilas:subagents`: igual para Claude Code
/// (claude-rpc.ts) y para Pi (pilas-bridge.ts).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BackgroundItem {
    pub id: String,
    /// `command`: un comando de fondo; si no, un subagente.
    pub kind: Option<String>,
    #[serde(rename = "type")]
    pub label: Option<String>,
    pub description: Option<String>,
    pub model: Option<String>,
    /// `running` | `queued`.
    pub status: String,
    pub started_at: Option<i64>,
    /// Su última señal (ms). La duración no cuenta: corre aunque esté trabado.
    pub last_at: Option<i64>,
    /// En qué va: `{tool, args, running, at}` (la ventana lo describe).
    pub now: Option<Value>,
    /// Comandos: sus últimas líneas.
    pub tail: Option<String>,
    pub session_file: Option<String>,
    pub can_steer: Option<bool>,
}

impl BackgroundItem {
    pub fn is_command(&self) -> bool {
        self.kind.as_deref() == Some("command")
    }
}

/// Widget con que pilas-bridge.ts publica los subagentes (con `totalCostUsd` del proceso).
pub const SUBAGENTS_KEY: &str = "pilas:subagents";
/// Aviso de un diálogo abandonado por quien lo abrió (`{"closed": id}`).
pub const DIALOG_KEY: &str = "pilas:dialogo";

/// Herramienta del plan (engine/extensions/plan.ts).
pub const PLAN_TOOL: &str = "task_plan";
const PLAN_MAX_STEPS: usize = 12;
const PLAN_MAX_CHARS: usize = 120;

/// `{steps, done}` como lo muestra Pilas (igual que `normalizePlan` de plan.ts); `None` sin pasos.
pub fn plan_of(args: &Value) -> Option<Value> {
    let steps: Vec<String> = args
        .get("steps")?
        .as_array()?
        .iter()
        .filter_map(|s| s.as_str())
        .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|s| !s.is_empty())
        .take(PLAN_MAX_STEPS)
        .map(|s| clip(&s, PLAN_MAX_CHARS))
        .collect();
    if steps.is_empty() {
        return None;
    }
    let done = args.get("done").and_then(|d| d.as_f64()).unwrap_or(0.0).trunc().clamp(0.0, steps.len() as f64) as usize;
    Some(serde_json::json!({ "steps": steps, "done": done }))
}

#[derive(Debug, Default)]
pub struct Tracker {
    pub open_dialogs: HashMap<String, Dialog>,
    last_error: Option<String>,
    activity: Option<String>,
    /// `totalCostUsd` de los subagentes ya contado (es de este proceso: empieza en 0 con él).
    subagents_cost: f64,
    /// Hay un turno en curso (`agent_start` … `agent_settled`).
    turn_open: bool,
    /// Subagentes y comandos de fondo que siguen vivos según la última foto (`running`/`queued`).
    items: Vec<BackgroundItem>,
    /// `items` cambió desde la última vez que el pool lo publicó.
    items_dirty: bool,
    /// El último registro fue una foto de subagentes en la que nada avanzó: no es señal de vida.
    idle_snapshot: bool,
    /// Herramientas trabajando en este turno (`tool_execution_start` sin su `_end`).
    tools_running: usize,
    /// Modelo local: antes del primer token procesa el contexto en esta máquina (se dice «leyendo»);
    /// uno remoto puede generar sin mandar nada hasta el final (glm-5.4 manda la herramienta de golpe).
    pub local: bool,
}

impl Tracker {
    pub fn on_record(&mut self, v: &Value) -> Vec<Effect> {
        let mut out = Vec::new();
        let str_of = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("");
        self.idle_snapshot = false;
        match str_of("type") {
            "extension_ui_request" => {
                let method = str_of("method");
                let json_of = |s: &str| serde_json::from_str::<Value>(s).unwrap_or(Value::Null);
                let field = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
                if method == "input" && str_of("title") == TURN_KEY {
                    let info = json_of(str_of("placeholder"));
                    out.push(Effect::TurnAsked {
                        dialog_id: str_of("id").to_string(),
                        lease: field(&info, "lease"),
                        resource: field(&info, "resource"),
                        who: field(&info, "who"),
                    });
                } else if method == "input" && str_of("title") == QUERY_KEY {
                    out.push(Effect::Query { dialog_id: str_of("id").to_string(), query: json_of(str_of("placeholder")) });
                } else if method == "setWidget" && str_of("widgetKey") == TURN_KEY {
                    let info = json_of(v.pointer("/widgetLines/0").and_then(Value::as_str).unwrap_or(""));
                    let lease = field(&info, "release");
                    if !lease.is_empty() {
                        let change = info.get("change").filter(|c| c.is_object()).cloned();
                        out.push(Effect::TurnReleased { lease, why: field(&info, "why"), change });
                    }
                } else if method == "setWidget" && str_of("widgetKey") == DIALOG_KEY {
                    let info = json_of(v.pointer("/widgetLines/0").and_then(Value::as_str).unwrap_or(""));
                    let id = field(&info, "closed");
                    if !id.is_empty() && self.open_dialogs.contains_key(&id) {
                        out.push(Effect::DialogAbandoned(id));
                    }
                    // Una extensión de Pi no sabe el id de su diálogo: dice su título.
                    let title = field(&info, "closedTitle");
                    if !title.is_empty() {
                        out.extend(self.open_dialogs.values().filter(|d| d.title == title).map(|d| Effect::DialogAbandoned(d.id.clone())));
                    }
                } else if method == "setWidget" && str_of("widgetKey") == SUBAGENTS_KEY {
                    let info = json_of(v.pointer("/widgetLines/0").and_then(Value::as_str).unwrap_or(""));
                    let total = info.get("totalCostUsd").and_then(Value::as_f64).unwrap_or(0.0);
                    if total + 1e-9 < self.subagents_cost {
                        // El puente empezó otra cuenta (`session_start` la pone en 0): todo lo de ahora es nuevo.
                        self.subagents_cost = 0.0;
                    }
                    if total > self.subagents_cost + 1e-9 {
                        out.push(Effect::ExtraCost(total - self.subagents_cost));
                        self.subagents_cost = total;
                    }
                    let items: Vec<BackgroundItem> = info
                        .get("agents")
                        .and_then(Value::as_array)
                        .map(|a| {
                            a.iter()
                                .filter(|x| matches!(x.get("status").and_then(Value::as_str), Some("running" | "queued")))
                                .filter_map(|x| serde_json::from_value(x.clone()).ok())
                                .collect()
                        })
                        .unwrap_or_default();
                    let was = self.items.len();
                    let alive = items.len();
                    self.idle_snapshot = items == self.items;
                    if !self.idle_snapshot {
                        self.items = items;
                        self.items_dirty = true;
                    }
                    if alive != was {
                        // Sin turno, lo que dice la ejecución es que algo sigue corriendo de fondo.
                        if !self.turn_open {
                            self.set_activity(background_activity(alive), &mut out);
                        }
                    }
                } else if matches!(method, "select" | "confirm" | "input" | "editor") {
                    let id = str_of("id").to_string();
                    let title = str_of("title").to_string();
                    let d = Dialog {
                        kind: if title.starts_with('🔐') { "permission" } else { "question" },
                        id: id.clone(),
                        method: method.to_string(),
                        timeout_ms: v.get("timeout").and_then(Value::as_u64),
                        title,
                        request: v.clone(),
                    };
                    self.open_dialogs.insert(id, d.clone());
                    out.push(Effect::DialogOpened(d));
                }
            }
            "agent_start" => {
                out.push(Effect::TurnStarted);
                self.last_error = None;
                self.turn_open = true;
                self.tools_running = 0;
                self.set_activity(Some(self.before_first_token().into()), &mut out);
            }
            // Lo que el modelo va mandando, por partes: razonamiento, respuesta o una herramienta que
            // escribe (con un modelo local escribir un archivo largo dura minutos: antes no se veía).
            "message_update" => match v.pointer("/assistantMessageEvent/type").and_then(Value::as_str) {
                Some("thinking_start") => self.set_activity(Some("pensando".into()), &mut out),
                Some("text_start") => self.set_activity(Some(ANSWERING.into()), &mut out),
                Some("toolcall_start") => {
                    let name = v.pointer("/assistantMessageEvent/toolName").and_then(Value::as_str).unwrap_or("");
                    self.set_activity(Some(composing_tool(name)), &mut out)
                }
                _ => {}
            },
            "tool_execution_start" => {
                self.tools_running += 1;
                let args = v.get("args").unwrap_or(&Value::Null);
                if str_of("toolName") == PLAN_TOOL {
                    if let Some(plan) = plan_of(args) {
                        out.push(Effect::Plan(plan));
                    }
                }
                let a = describe_tool(str_of("toolName"), args);
                self.set_activity(Some(a), &mut out);
            }
            "tool_execution_end" => {
                self.tools_running = self.tools_running.saturating_sub(1);
                let failed = v.get("isError").and_then(Value::as_bool).unwrap_or(false);
                if str_of("toolName") == crate::roadmap::PROPOSE_TOOL && !failed {
                    if let Some(body) = v.pointer("/result/details/proposal").filter(|b| b.is_object()) {
                        out.push(Effect::Proposal { call_id: str_of("toolCallId").to_string(), body: body.clone() });
                    }
                }
                // Claude Code (y cualquier trabajador con costo propio) lo dice en `details.costUsd`.
                if let Some(usd) = v.pointer("/result/details/costUsd").and_then(Value::as_f64).filter(|c| *c > 0.0) {
                    out.push(Effect::ExtraCost(usd));
                }
                // Antes de su siguiente token el modelo lee el resultado (con uno local, si el contexto
                // cambió, releerlo todo puede tardar casi un minuto).
                self.set_activity(Some(self.before_first_token().into()), &mut out)
            }
            "message_end" if v.pointer("/message/role").and_then(Value::as_str) == Some("assistant") => {
                let stop = v.pointer("/message/stopReason").and_then(Value::as_str).unwrap_or("");
                if stop == "error" {
                    let msg = v.pointer("/message/errorMessage").and_then(Value::as_str).unwrap_or("error del modelo");
                    self.last_error = Some(clip(msg, 300));
                } else if stop == "length" {
                    // Se quedó a medias. Si era una herramienta, Pi se lo dice al modelo y sigue (el próximo
                    // mensaje lo limpia); si no, el turno acaba aquí y no se puede dar por bueno.
                    self.last_error = Some(CUT_SHORT.into());
                } else if matches!(stop, "stop" | "toolUse") {
                    self.last_error = None;
                }
            }
            "auto_retry_start" => {
                let attempt = v.get("attempt").and_then(Value::as_i64).unwrap_or(0);
                let max = v.get("maxAttempts").and_then(Value::as_i64).unwrap_or(0);
                self.set_activity(Some(retry_text(attempt, max, str_of("errorMessage"))), &mut out);
            }
            "auto_retry_end" if v.get("success") == Some(&Value::Bool(false)) => {
                let e = v.get("finalError").and_then(Value::as_str).unwrap_or("los reintentos fallaron");
                self.last_error = Some(if too_many_at_once(e) { "z.ai siguió al tope después de varios intentos.".into() } else { clip(e, 300) });
            }
            "agent_settled" => {
                self.turn_open = false;
                self.tools_running = 0;
                let aborted = v.get("aborted").and_then(Value::as_bool).unwrap_or(false);
                let error = self.last_error.take();
                // Lo de fondo no mantiene el turno abierto (un servidor de desarrollo nunca acaba): la
                // ejecución se asienta y dice que algo sigue corriendo.
                self.set_activity(background_activity(self.items.len()), &mut out);
                out.push(Effect::TurnSettled { aborted, error });
            }
            _ => {}
        }
        out
    }

    /// Esperando al modelo: turno en curso, ninguna herramienta trabajando y nada que te pregunte. Si en
    /// este estado el proceso no manda nada por mucho tiempo, el proveedor se colgó (vigilante, pool.rs).
    pub fn waiting_for_model(&self) -> bool {
        self.turn_open && self.tools_running == 0 && self.open_dialogs.is_empty()
    }

    /// Subagentes o comandos de fondo vivos: mientras haya, el proceso no se apaga por inactividad.
    pub fn background(&self) -> usize {
        self.items.len()
    }

    /// Lo que corre de fondo, uno por uno («En marcha»).
    pub fn items(&self) -> &[BackgroundItem] {
        &self.items
    }

    /// Los de fondo si cambiaron desde la última vez (para publicarlos una sola vez).
    pub fn take_items(&mut self) -> Option<Vec<BackgroundItem>> {
        std::mem::take(&mut self.items_dirty).then(|| self.items.clone())
    }

    /// El proceso se cierra a propósito («Forzar»): ya no hay nada vivo.
    pub fn clear_items(&mut self) {
        self.items.clear();
        self.items_dirty = false;
    }

    /// ¿El último registro dice que algo avanzó? La foto de subagentes se repite aunque estén trabados.
    pub fn moved(&self) -> bool {
        !self.idle_snapshot
    }

    /// Lo que está haciendo según los eventos (para volver a mostrarlo al dejar de esperar turno).
    pub fn activity(&self) -> Option<&str> {
        self.activity.as_deref()
    }

    /// Quita un diálogo (respondido o abandonado). Devuelve si ya no queda ninguno.
    pub fn close_dialog(&mut self, id: &str) -> bool {
        self.open_dialogs.remove(id);
        self.open_dialogs.is_empty()
    }

    pub fn for_model(local: bool) -> Self {
        Self { local, ..Self::default() }
    }

    /// Qué decir mientras el modelo todavía no manda nada.
    fn before_first_token(&self) -> &'static str {
        if self.local { READING } else { WAITING }
    }

    fn set_activity(&mut self, a: Option<String>, out: &mut Vec<Effect>) {
        if self.activity != a {
            self.activity = a.clone();
            out.push(Effect::Activity(a));
        }
    }
}

/// Lo que dice una ejecución sin turno con trabajo de fondo vivo (Inicio, la lista de tareas).
pub fn background_activity(n: usize) -> Option<String> {
    match n {
        0 => None,
        1 => Some(BACKGROUND_ONE.to_string()),
        n => Some(format!("{n} procesos en segundo plano")),
    }
}
/// Con un solo proceso de fondo vivo.
pub const BACKGROUND_ONE: &str = "1 proceso en segundo plano";

/// Antes del primer token de un modelo local: lo procesa aquí (cargarlo y leer el contexto puede tardar).
pub const READING: &str = "leyendo la conversación";
/// Antes del primer token de un modelo remoto.
pub const WAITING: &str = "esperando al modelo";
/// El turno acabó porque la respuesta llegó a su tope, no porque el modelo terminara (igual en `store.ts`).
pub const CUT_SHORT: &str = "La respuesta se cortó: el modelo llegó a su límite de salida. Escribe «continúa» para que siga.";
/// El modelo escribe su respuesta (texto).
pub const ANSWERING: &str = "escribiendo la respuesta";

/// Mientras el modelo todavía escribe la llamada a una herramienta (sus argumentos llegan por partes).
pub fn composing_tool(name: &str) -> String {
    match name {
        "write" => "escribiendo un archivo".into(),
        "edit" => "preparando un cambio".into(),
        "bash" | "powershell" => "preparando un comando".into(),
        "claude_code" => "preparando la tarea de Claude Code".into(),
        n if n.to_lowercase().contains("agent") => "preparando un subagente".into(),
        n => describe_tool(n, &Value::Null),
    }
}

/// Frase corta de lo que hace una herramienta, para Inicio y la barra.
pub fn describe_tool(name: &str, args: &Value) -> String {
    let arg = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("");
    let file = |k: &str| {
        let p = arg(k);
        p.rsplit(['/', '\\']).next().filter(|s| !s.is_empty()).unwrap_or(p).to_string()
    };
    match name {
        "read" => format!("leyendo {}", file("path")),
        "edit" => format!("editando {}", file("path")),
        "write" => format!("escribiendo {}", file("path")),
        "bash" | "powershell" => format!("corriendo `{}`", clip(arg("command").lines().next().unwrap_or(""), 48)),
        "grep" | "find" | "ls" => "buscando en archivos".into(),
        "claude_code" => format!("Claude Code: {}", clip(arg("task"), 48)),
        "memory_search" => "buscando en la memoria".into(),
        "memory_save" => "guardando una nota".into(),
        "memory_forget" => "borrando una nota".into(),
        "skill_manage" => format!("editando el skill {}", arg("name")),
        "tool_search" => "buscando herramientas".into(),
        "task_plan" => "actualizando el plan".into(),
        "plan_propose" => "proponiendo la ruta".into(),
        "routine_manage" | "task_manage" | "project_manage" => {
            let (one, many) = match name {
                "routine_manage" => ("una rutina", "las rutinas"),
                "task_manage" => ("una tarea", "las tareas"),
                _ => ("un proyecto", "los proyectos"),
            };
            match arg("action") {
                "create" => format!("creando {one}"),
                "" | "list" => format!("viendo {many}"),
                _ => format!("cambiando {one}"),
            }
        }
        "telegram_send" => "mandándote algo por Telegram".into(),
        n if n.starts_with("mcp__escritorio__") => "usando el escritorio".into(),
        n if n.starts_with("mcp__") => format!("usando {}", n.split("__").nth(1).unwrap_or("una herramienta externa")),
        n if n.to_lowercase().contains("agent") => {
            let what = [arg("description"), arg("prompt"), arg("task")].into_iter().find(|s| !s.is_empty()).unwrap_or("");
            if what.is_empty() { "lanzando un subagente".into() } else { format!("subagente: {}", clip(what, 48)) }
        }
        n => format!("usando {n}"),
    }
}

/// Recorta a `max` caracteres (sin cortar un carácter a la mitad) y agrega "…".
pub fn clip(s: &str, max: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Tipos de bloque que la ventana pinta (F5.3b; la lista vive en `src/ui/blocks/spec.ts`).
const BLOCK_TYPES: [&str; 6] = ["resultado", "opciones", "comparar", "aviso", "pasos", "datos"];

/// `:::tipo título` → (tipo, título) si es un bloque conocido.
fn block_open(line: &str) -> Option<(&'static str, &str)> {
    let rest = line.trim().strip_prefix(":::")?.trim_start();
    let lower = rest.to_lowercase();
    let ty = BLOCK_TYPES.iter().find(|t| lower.starts_with(*t) && !lower[t.len()..].starts_with(|c: char| c.is_alphanumeric()))?;
    Some((ty, rest[ty.len()..].trim()))
}

/// La pregunta de un bloque «:::opciones» al final de la respuesta (cerrado, con 2–4 opciones): la
/// tarea te espera con esa pregunta. Igual que `trailingQuestion` de la ventana.
pub fn trailing_question(text: &str) -> Option<String> {
    let lines: Vec<&str> = text.trim_end().lines().collect();
    if lines.last()?.trim() != ":::" {
        return None;
    }
    let body = &lines[..lines.len() - 1];
    let open = body.iter().rposition(|l| l.trim().starts_with(":::"))?;
    let (ty, title) = block_open(body[open])?;
    let opts = body[open + 1..].iter().filter(|l| l.trim_start().starts_with("- ")).count();
    (ty == "opciones" && !title.is_empty() && (2..=4).contains(&opts)).then(|| title.to_string())
}

/// El texto sin las marcas de los bloques (para avisos de Inicio y de Windows, que son texto): el
/// encabezado `:::tipo título` queda como su título y el cierre `:::` se quita.
pub fn without_block_marks(text: &str) -> String {
    text.lines()
        .filter_map(|l| match block_open(l) {
            Some((_, title)) => (!title.is_empty()).then(|| title.to_string()),
            None if l.trim() == ":::" => None,
            None => Some(l.to_string()),
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn feed(t: &mut Tracker, records: &[Value]) -> Vec<Effect> {
        records.iter().flat_map(|r| t.on_record(r)).collect()
    }

    /// Vigilante: solo cuenta como «esperando al modelo» un turno en curso sin herramientas trabajando
    /// ni diálogos abiertos (una herramienta larga o tu respuesta pueden tardar lo que sea).
    #[test]
    fn esperando_al_modelo() {
        let mut t = Tracker::default();
        assert!(!t.waiting_for_model(), "sin turno");
        feed(&mut t, &[json!({"type": "agent_start"})]);
        assert!(t.waiting_for_model());
        feed(&mut t, &[json!({"type": "tool_execution_start", "toolName": "bash", "args": {"command": "cargo build"}})]);
        assert!(!t.waiting_for_model(), "una herramienta trabaja");
        feed(&mut t, &[json!({"type": "tool_execution_start", "toolName": "read", "args": {"path": "a"}})]);
        feed(&mut t, &[json!({"type": "tool_execution_end", "toolName": "read"})]);
        assert!(!t.waiting_for_model(), "todavía trabaja una de las dos");
        feed(&mut t, &[json!({"type": "tool_execution_end", "toolName": "bash"})]);
        assert!(t.waiting_for_model(), "terminaron: de nuevo espera al modelo");
        let ask = json!({"type": "extension_ui_request", "method": "confirm", "id": "d1", "title": "🔐 ¿Permitir?"});
        feed(&mut t, &[ask]);
        assert!(!t.waiting_for_model(), "te pregunta algo");
        t.close_dialog("d1");
        assert!(t.waiting_for_model());
        feed(&mut t, &[json!({"type": "agent_settled", "aborted": false})]);
        assert!(!t.waiting_for_model(), "terminó el turno");
        // Un `_end` de más (registro perdido) no deja la cuenta negativa ni trabada.
        feed(&mut t, &[json!({"type": "agent_start"}), json!({"type": "tool_execution_end", "toolName": "x"})]);
        assert!(t.waiting_for_model());
    }

    #[test]
    fn costo_de_claude_code_y_subagentes() {
        let mut t = Tracker::default();
        let widget = |total: f64| {
            json!({"type": "extension_ui_request", "method": "setWidget", "widgetKey": SUBAGENTS_KEY,
                   "widgetLines": [json!({"v": 1, "totalCostUsd": total, "agents": []}).to_string()]})
        };
        let fx = feed(
            &mut t,
            &[
                json!({"type": "tool_execution_end", "toolName": "claude_code", "result": {"details": {"costUsd": 0.25}}}),
                json!({"type": "tool_execution_end", "toolName": "bash", "result": {"details": {}}}),
                widget(0.0),
                widget(0.01),
                widget(0.01),
                widget(0.035),
                widget(0.0),
                widget(0.02),
            ],
        );
        let extra: Vec<f64> = fx.iter().filter_map(|e| if let Effect::ExtraCost(c) = e { Some((c * 1000.0).round() / 1000.0) } else { None }).collect();
        assert_eq!(extra, vec![0.25, 0.01, 0.025, 0.02], "Claude Code una vez; subagentes solo lo que subió el total, y tras volver a 0 cuenta desde ahí");
    }

    /// Trabajo de fondo (subagentes o comandos que siguen tras el turno, foto `pilas:subagents`): no
    /// mantiene el turno abierto; sin turno, la ejecución dice cuántos siguen; un turno que el agente
    /// abre solo empieza con `TurnStarted` y mientras dura no dice «en segundo plano».
    #[test]
    fn trabajo_de_fondo_y_turnos_que_abre_solo() {
        let mut t = Tracker::default();
        let widget = |statuses: &[&str]| {
            let agents: Vec<Value> = statuses.iter().enumerate().map(|(i, s)| json!({"id": format!("a{i}"), "status": s})).collect();
            json!({"type": "extension_ui_request", "method": "setWidget", "widgetKey": SUBAGENTS_KEY,
                   "widgetLines": [json!({"v": 1, "totalCostUsd": 0, "agents": agents}).to_string()]})
        };
        let start = json!({"type": "agent_start"});
        let settled = json!({"type": "agent_settled", "aborted": false});
        // Lanza dos de fondo y el turno termina: se asienta igual, diciendo que siguen dos.
        let fx = feed(&mut t, &[start.clone(), widget(&["running", "queued"]), settled.clone()]);
        assert_eq!(
            fx,
            vec![
                Effect::TurnStarted,
                Effect::Activity(Some(WAITING.into())),
                Effect::Activity(Some("2 procesos en segundo plano".into())),
                Effect::TurnSettled { aborted: false, error: None },
            ]
        );
        assert_eq!(t.background(), 2);
        // Uno termina sin turno: lo dice al momento.
        assert_eq!(feed(&mut t, &[widget(&["completed", "running"])]), vec![Effect::Activity(Some(BACKGROUND_ONE.into()))]);
        // El agente retoma solo: turno nuevo; lo de fondo que acaba dentro del turno no toca lo que dice.
        assert_eq!(feed(&mut t, &[start.clone()]), vec![Effect::TurnStarted, Effect::Activity(Some(WAITING.into()))]);
        assert!(feed(&mut t, &[widget(&["completed", "stopped"])]).is_empty());
        assert_eq!(feed(&mut t, &[settled]), vec![Effect::Activity(None), Effect::TurnSettled { aborted: false, error: None }]);
        assert_eq!(t.background(), 0);
        assert_eq!(background_activity(0), None);
    }

    /// «En marcha»: la foto se vuelve la lista de lo vivo; una foto igual a la anterior no es señal de
    /// vida (el puente la repite cada segundo aunque el subagente esté trabado) ni se vuelve a publicar.
    #[test]
    fn lista_de_lo_que_corre_de_fondo() {
        let mut t = Tracker::default();
        let widget = |agents: Value| {
            json!({"type": "extension_ui_request", "method": "setWidget", "widgetKey": SUBAGENTS_KEY,
                   "widgetLines": [json!({"v": 1, "totalCostUsd": 0, "agents": agents}).to_string()]})
        };
        let one = |last: i64| {
            json!([{"id": "a1", "type": "Explore", "description": "Revisar", "model": "glm-5.4", "status": "running", "startedAt": 1000, "lastAt": last,
                    "durationMs": last * 7, "toolUses": 3, "now": {"tool": "bash", "args": {"command": "rg x"}, "running": true, "at": 900}, "canSteer": false},
                   {"id": "c1", "kind": "command", "status": "running", "tail": "7 de 9", "startedAt": 500},
                   {"id": "z", "status": "completed"}])
        };
        t.on_record(&widget(one(2000)));
        assert!(t.moved());
        let items = t.take_items().expect("cambió");
        assert_eq!(items.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), ["a1", "c1"], "los terminados no van");
        assert_eq!((items[0].last_at, items[0].label.as_deref(), items[0].can_steer), (Some(2000), Some("Explore"), Some(false)));
        assert!(!items[0].is_command() && items[1].is_command() && items[1].tail.as_deref() == Some("7 de 9"));
        t.on_record(&widget(one(2000)));
        assert!(!t.moved() && t.take_items().is_none(), "una foto igual no es señal de vida");
        t.on_record(&widget(one(3000)));
        assert!(t.moved() && t.take_items().is_some());
        t.on_record(&json!({"type": "message_update"}));
        assert!(t.moved(), "cualquier otro registro sí");
        t.on_record(&widget(json!([])));
        assert_eq!((t.background(), t.take_items()), (0, Some(vec![])));
    }

    #[test]
    fn propuesta_de_ruta() {
        let mut t = Tracker::default();
        let body = json!({"summary": "Dos hitos", "milestones": [{"title": "Guardián", "horizon": "now", "tasks": []}]});
        let fx = feed(
            &mut t,
            &[
                json!({"type": "tool_execution_end", "toolCallId": "c1", "toolName": "plan_propose", "isError": false, "result": {"details": {"proposal": body}}}),
                // Falló (p. ej. argumentos inválidos) o no trae propuesta: nada.
                json!({"type": "tool_execution_end", "toolCallId": "c2", "toolName": "plan_propose", "isError": true, "result": {"details": {"proposal": body}}}),
                json!({"type": "tool_execution_end", "toolCallId": "c3", "toolName": "plan_propose", "result": {"details": {}}}),
            ],
        );
        let props: Vec<(String, Value)> =
            fx.into_iter().filter_map(|e| if let Effect::Proposal { call_id, body } = e { Some((call_id, body)) } else { None }).collect();
        assert_eq!(props, vec![("c1".to_string(), body)]);
        assert_eq!(describe_tool("plan_propose", &json!({})), "proponiendo la ruta");
    }

    #[test]
    fn plan_de_la_tarea() {
        let mut t = Tracker::default();
        let fx = feed(
            &mut t,
            &[json!({"type": "tool_execution_start", "toolName": "task_plan", "args": {"steps": ["  Leer el   skill ", "", "Correr pruebas", "README"], "done": 1}})],
        );
        assert_eq!(fx, vec![Effect::Plan(json!({"steps": ["Leer el skill", "Correr pruebas", "README"], "done": 1})), Effect::Activity(Some("actualizando el plan".into()))]);
        // `done` fuera de rango o con decimales: se acota; sin pasos no hay plan.
        assert_eq!(plan_of(&json!({"steps": ["a", "b"], "done": 7.9})), Some(json!({"steps": ["a", "b"], "done": 2})));
        assert_eq!(plan_of(&json!({"steps": ["a"], "done": -3})), Some(json!({"steps": ["a"], "done": 0})));
        assert_eq!(plan_of(&json!({"steps": [], "done": 0})), None);
        assert_eq!(plan_of(&json!({"steps": "no es lista"})), None);
        let long = plan_of(&json!({"steps": (0..20).map(|i| format!("paso {i} {}", "x".repeat(200))).collect::<Vec<_>>(), "done": 3})).unwrap();
        assert_eq!(long["steps"].as_array().unwrap().len(), 12);
        assert_eq!(long["steps"][0].as_str().unwrap().chars().count(), 120);
    }

    #[test]
    fn turno_normal_con_herramientas() {
        let mut t = Tracker::default();
        let fx = feed(
            &mut t,
            &[
                json!({"type": "agent_start"}),
                json!({"type": "message_start", "message": {"role": "assistant"}}),
                json!({"type": "message_update", "assistantMessageEvent": {"type": "thinking_start", "contentIndex": 0}}),
                json!({"type": "message_update", "assistantMessageEvent": {"type": "thinking_delta", "contentIndex": 0, "delta": "a"}}),
                json!({"type": "message_update", "assistantMessageEvent": {"type": "toolcall_start", "contentIndex": 1, "id": "c1", "toolName": "edit"}}),
                json!({"type": "message_update", "assistantMessageEvent": {"type": "toolcall_delta", "contentIndex": 1, "delta": "{\"path\""}}),
                json!({"type": "tool_execution_start", "toolName": "edit", "args": {"path": "C:\\repo\\engine\\lib\\policy.ts"}}),
                json!({"type": "tool_execution_end", "toolName": "edit"}),
                json!({"type": "message_end", "message": {"role": "assistant", "stopReason": "stop"}}),
                json!({"type": "agent_end", "messages": [], "willRetry": false}),
                json!({"type": "agent_settled", "aborted": false}),
            ],
        );
        assert_eq!(
            fx,
            vec![
                Effect::TurnStarted,
                Effect::Activity(Some(WAITING.into())),
                Effect::Activity(Some("pensando".into())),
                Effect::Activity(Some("preparando un cambio".into())),
                Effect::Activity(Some("editando policy.ts".into())),
                Effect::Activity(Some(WAITING.into())),
                Effect::Activity(None),
                Effect::TurnSettled { aborted: false, error: None },
            ]
        );
    }

    #[test]
    fn error_del_proveedor_tras_reintentos() {
        let mut t = Tracker::default();
        let fx = feed(
            &mut t,
            &[
                json!({"type": "agent_start"}),
                json!({"type": "auto_retry_start", "attempt": 1, "maxAttempts": 2, "errorMessage": "429: {\"code\":\"1302\"}"}),
                json!({"type": "message_end", "message": {"role": "assistant", "stopReason": "error", "errorMessage": "429 Rate limit"}}),
                json!({"type": "auto_retry_end", "success": false, "attempt": 2, "finalError": "429: Rate limit reached"}),
                json!({"type": "agent_settled", "aborted": false}),
            ],
        );
        assert!(fx.contains(&Effect::Activity(Some("reintentando 1/2: z.ai está al tope, espera su lugar".into()))));
        assert_eq!(fx.last(), Some(&Effect::TurnSettled { aborted: false, error: Some("429: Rate limit reached".into()) }));
        // El siguiente turno empieza limpio.
        let fx = feed(&mut t, &[json!({"type": "agent_start"}), json!({"type": "agent_settled", "aborted": false})]);
        assert_eq!(fx.last(), Some(&Effect::TurnSettled { aborted: false, error: None }));
    }

    #[test]
    fn respuesta_cortada_no_es_un_final_bueno() {
        let end = |stop: &str| json!({"type": "message_end", "message": {"role": "assistant", "stopReason": stop}});
        let settled = json!({"type": "agent_settled", "aborted": false});
        let mut t = Tracker::default();
        let fx = feed(&mut t, &[json!({"type": "agent_start"}), end("toolUse"), end("length"), settled.clone()]);
        assert_eq!(fx.last(), Some(&Effect::TurnSettled { aborted: false, error: Some(CUT_SHORT.into()) }));
        // Cortada a media herramienta: Pi sigue y el siguiente mensaje sí termina.
        let fx = feed(&mut t, &[json!({"type": "agent_start"}), end("length"), end("stop"), settled]);
        assert_eq!(fx.last(), Some(&Effect::TurnSettled { aborted: false, error: None }));
    }

    #[test]
    fn error_recuperado_no_cuenta() {
        let mut t = Tracker::default();
        let fx = feed(
            &mut t,
            &[
                json!({"type": "message_end", "message": {"role": "assistant", "stopReason": "error", "errorMessage": "overloaded"}}),
                json!({"type": "message_end", "message": {"role": "assistant", "stopReason": "stop"}}),
                json!({"type": "agent_settled", "aborted": false}),
            ],
        );
        assert_eq!(fx.last(), Some(&Effect::TurnSettled { aborted: false, error: None }));
    }

    #[test]
    fn abortado() {
        let mut t = Tracker::default();
        let fx = feed(&mut t, &[json!({"type": "agent_start"}), json!({"type": "agent_settled", "aborted": true})]);
        assert_eq!(fx.last(), Some(&Effect::TurnSettled { aborted: true, error: None }));
    }

    #[test]
    fn dialogos_de_permiso_y_pregunta() {
        let mut t = Tracker::default();
        let fx = feed(
            &mut t,
            &[
                json!({"type": "extension_ui_request", "id": "d1", "method": "select", "title": "🔐 Pilas quiere borrar en masa:\nrm -r x", "options": ["Permitir una vez", "Rechazar"], "timeout": 300000}),
                json!({"type": "extension_ui_request", "id": "d2", "method": "input", "title": "¿Qué nombre le pongo?"}),
                json!({"type": "extension_ui_request", "id": "w", "method": "setWidget", "widgetKey": "pilas:memory"}),
                json!({"type": "extension_ui_request", "id": "n", "method": "notify", "message": "hola"}),
            ],
        );
        assert_eq!(fx.len(), 2, "solo los diálogos cuentan: {fx:?}");
        match &fx[0] {
            Effect::DialogOpened(d) => {
                assert_eq!((d.kind, d.timeout_ms, d.method.as_str()), ("permission", Some(300000), "select"));
            }
            other => panic!("{other:?}"),
        }
        match &fx[1] {
            Effect::DialogOpened(d) => assert_eq!((d.kind, d.timeout_ms), ("question", None)),
            other => panic!("{other:?}"),
        }
        assert!(!t.close_dialog("d1"));
        assert!(t.close_dialog("d2"));
        // Quien lo abrió lo abandona (Claude Code corregido): se cierra; un id que no está abierto, no.
        t.on_record(&json!({"type": "extension_ui_request", "id": "d3", "method": "select", "title": "🔐 x", "options": ["Rechazar"]}));
        let gone = |id: &str| json!({"type": "extension_ui_request", "id": "w2", "method": "setWidget", "widgetKey": DIALOG_KEY, "widgetLines": [json!({"closed": id}).to_string()]});
        assert_eq!(t.on_record(&gone("d3")), vec![Effect::DialogAbandoned("d3".into())]);
        let by_title = |title: &str| json!({"type": "extension_ui_request", "id": "w3", "method": "setWidget", "widgetKey": DIALOG_KEY, "widgetLines": [json!({"closedTitle": title}).to_string()]});
        assert_eq!(t.on_record(&by_title("🔐 x")), vec![Effect::DialogAbandoned("d3".into())]);
        assert_eq!(t.on_record(&by_title("🔐 otro")), vec![]);
        assert!(t.on_record(&gone("nada")).is_empty());
    }

    #[test]
    fn turnos_no_son_dialogos_ni_avisos() {
        let mut t = Tracker::default();
        let ask = json!({"type": "extension_ui_request", "id": "t1", "method": "input", "title": "pilas:turno",
            "placeholder": "{\"lease\":\"L1\",\"resource\":\"model:zai/glm-5.4\",\"who\":\"principal\"}"});
        let release = json!({"type": "extension_ui_request", "id": "w1", "method": "setWidget", "widgetKey": "pilas:turno",
            "widgetLines": ["{\"release\":\"L1\",\"why\":\"message_end\"}"]});
        let bad = json!({"type": "extension_ui_request", "id": "t2", "method": "input", "title": "pilas:turno", "placeholder": "no es json"});
        let wrote = json!({"type": "extension_ui_request", "id": "w2", "method": "setWidget", "widgetKey": "pilas:turno",
            "widgetLines": [r#"{"release":"F1","why":"escrito","change":{"path":"C:\\x\\a.ts","after":"h2"}}"#]});
        let query = json!({"type": "extension_ui_request", "id": "q1", "method": "input", "title": "pilas:consulta",
            "placeholder": r#"{"kind":"otros-cambios","cwd":"C:\\x"}"#});
        let fx = feed(&mut t, &[ask.clone(), release.clone(), bad, wrote, query.clone()]);
        assert_eq!(
            fx,
            [
                Effect::TurnAsked { dialog_id: "t1".into(), lease: "L1".into(), resource: "model:zai/glm-5.4".into(), who: "principal".into() },
                Effect::TurnReleased { lease: "L1".into(), why: "message_end".into(), change: None },
                Effect::TurnAsked { dialog_id: "t2".into(), lease: String::new(), resource: String::new(), who: String::new() },
                Effect::TurnReleased { lease: "F1".into(), why: "escrito".into(), change: Some(json!({"path": "C:\\x\\a.ts", "after": "h2"})) },
                Effect::Query { dialog_id: "q1".into(), query: json!({"kind": "otros-cambios", "cwd": "C:\\x"}) },
            ]
        );
        assert!(t.open_dialogs.is_empty(), "un pedido de turno o una consulta no son diálogos abiertos");
        assert!(is_turn_record(&ask) && is_turn_record(&release) && is_turn_record(&query));
        assert!(!is_turn_record(&json!({"type": "extension_ui_request", "method": "input", "title": "¿Nombre?"})));
        assert!(!is_turn_record(&json!({"type": "message_end", "title": "pilas:turno"})));
    }

    #[test]
    fn descripciones() {
        assert_eq!(describe_tool("read", &json!({"path": "src/App.tsx"})), "leyendo App.tsx");
        assert_eq!(describe_tool("bash", &json!({"command": "npm test\nnpm run build"})), "corriendo `npm test`");
        assert_eq!(describe_tool("mcp__escritorio__click", &json!({})), "usando el escritorio");
        assert_eq!(describe_tool("mcp__github__list", &json!({})), "usando github");
        assert_eq!(describe_tool("Agent", &json!({"description": "Explora el repo"})), "subagente: Explora el repo");
        assert_eq!(describe_tool("claude_code", &json!({"task": "x".repeat(80)})).chars().count(), "Claude Code: ".len() + 48);
        assert_eq!(clip("ñandú", 3), "ña…");
    }
    #[test]
    fn pregunta_con_opciones_al_final() {
        let q = "Comparé las tres.\n:::opciones ¿Cuál compro?\n- ThinkPad | 32 GB (recomendada)\n- MacBook | 16 GB\n:::\n";
        assert_eq!(trailing_question(q).as_deref(), Some("¿Cuál compro?"));
        assert_eq!(trailing_question(":::opciones ¿Sigo?\n- Sí\n:::"), None, "una sola opción no es pregunta");
        assert_eq!(trailing_question(":::resultado Listo\n- a\n:::"), None);
        assert_eq!(trailing_question(":::opciones ¿X?\n- a\n- b\n:::\nY algo más."), None, "no está al final");
        assert_eq!(trailing_question(":::opcionesx ¿X?\n- a\n- b\n:::"), None);
        assert_eq!(
            without_block_marks("Listo.\n:::resultado Quedó al día\n- 3 commits\n:::\n:::aviso riesgo\nOjo.\n:::"),
            "Listo.\nQuedó al día\n- 3 commits\nriesgo\nOjo."
        );
    }
}
