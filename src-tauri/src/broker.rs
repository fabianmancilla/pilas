//! Repartidor de turnos (F2.1; docs/PLAN-PROYECTOS.md §5 «Canal de turnos»; protocolo probado en
//! `bench/turnos`).
//!
//! Lo escaso se pide, no se asume. Antes de cada llamada al modelo, el guardián de cada proceso Pi
//! (sesión principal y subagentes) pide turno, y Rust lo concede cuando hay lugar:
//! - **modelo remoto**: cupo por modelo (z.ai aceptó 6 peticiones a la vez por modelo y la 7.ª falló
//!   con 1302; 5 por defecto deja margen para lo que no pasa por aquí: títulos, retrospectivas, otras apps);
//! - **modelo local**: una petición a la vez entre todos los procesos (memoria unificada: dos modelos
//!   pesados congelaron Windows);
//! - **escritorio**: un dueño a la vez (lo pide la primera acción de escritorio de un turno del agente y
//!   lo suelta al terminar ese turno);
//! - **archivo** (F2.6, cola de cambios por archivo): una escritura a la vez por archivo entre todos los
//!   procesos. Lo pide `edit`/`write` justo antes de leer para modificar y lo suelta al escribir
//!   (milisegundos): nadie espera teniendo otro archivo tomado, así que no hay bloqueos cruzados.
//!
//! Puro y sin procesos: `pool.rs` le pasa pedidos, liberaciones y procesos que terminan, y manda las
//! concesiones que devuelve. Orden: prioridad (tus tareas antes que las rutinas) y luego llegada.

use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

use serde::Serialize;
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Resource {
    /// Modelo remoto (`proveedor/id`).
    Model(String),
    /// Modelo que corre en esta PC (`proveedor/id`).
    Local(String),
    Desktop,
    /// Ruta normalizada (absoluta; en Windows, en minúsculas y con `\\`).
    File(String),
}

impl Resource {
    /// Lo que manda el guardián: `model:zai/glm-5.4` · `local:lmstudio/qwen3` · `desktop` ·
    /// `file:c:\\dev\\pilas\\readme.md`.
    pub fn parse(s: &str) -> Option<Resource> {
        let s = s.trim();
        if s == "desktop" {
            return Some(Resource::Desktop);
        }
        if let Some(path) = s.strip_prefix("file:") {
            return (!path.trim().is_empty()).then(|| Resource::File(path.to_string()));
        }
        let (kind, model) = s.split_once(':')?;
        let (provider, id) = model.split_once('/')?;
        if provider.is_empty() || id.is_empty() {
            return None;
        }
        match kind {
            "model" => Some(Resource::Model(model.to_string())),
            "local" => Some(Resource::Local(model.to_string())),
            _ => None,
        }
    }

    /// Nombre corto para la UI: «glm-5.4», «el modelo local qwen3», «el escritorio».
    pub fn label(&self) -> String {
        let short = |m: &str| m.split_once('/').map(|(_, id)| id).unwrap_or(m).to_string();
        match self {
            Resource::Model(m) => short(m),
            Resource::Local(m) => format!("el modelo local {}", short(m)),
            Resource::Desktop => "el escritorio".into(),
            Resource::File(p) => format!("el archivo {}", p.rsplit(['\\', '/']).next().unwrap_or(p)),
        }
    }

    /// Clave estable para la UI y los ajustes.
    pub fn key(&self) -> String {
        match self {
            Resource::Model(m) => format!("model:{m}"),
            Resource::Local(m) => format!("local:{m}"),
            Resource::Desktop => "desktop".into(),
            Resource::File(p) => format!("file:{p}"),
        }
    }
}

/// Un proceso de una ejecución (la generación cambia al reanudar o recuperar).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Owner {
    pub run_id: String,
    pub generation: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Ask {
    pub lease: String,
    pub owner: Owner,
    /// Diálogo `pilas:turno` que se responde al conceder.
    pub dialog_id: String,
    pub resource: Resource,
    /// «principal» o el subagente que pide (diagnóstico).
    pub who: String,
    /// 0 = tus tareas; 1 = rutinas (F3). Menor va primero.
    pub priority: u8,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Grant {
    pub owner: Owner,
    pub dialog_id: String,
    pub lease: String,
    /// `None` = pedido inválido que se deja pasar.
    pub resource: Option<Resource>,
}

/// Ajuste (pilas.db) con los cupos: JSON de `Limits::from_json`.
pub const CAPS_KEY: &str = "turns.caps";

#[derive(Clone, Debug, PartialEq)]
pub struct Limits {
    /// Cupo por modelo remoto: `proveedor/id` exacto o `proveedor/*`.
    pub caps: HashMap<String, usize>,
    /// Para los modelos remotos sin cupo propio.
    pub default_cap: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits { caps: HashMap::from([("zai/*".to_string(), 5)]), default_cap: 8 }
    }
}

impl Limits {
    pub fn cap(&self, model: &str) -> usize {
        let provider = model.split('/').next().unwrap_or(model);
        self.caps.get(model).or_else(|| self.caps.get(&format!("{provider}/*"))).copied().unwrap_or(self.default_cap).max(1)
    }

    /// Ajuste `turns.caps`: `{"zai/*": 5, "zai/glm-5.4": 4, "*": 8}`. Lo inválido se ignora y lo que
    /// falta queda como por defecto.
    pub fn from_json(text: &str) -> Limits {
        let mut limits = Limits::default();
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text) else { return limits };
        for (k, v) in map {
            let Some(n) = v.as_u64().filter(|n| (1..=64).contains(n)) else { continue };
            if k == "*" {
                limits.default_cap = n as usize;
            } else if k.contains('/') {
                limits.caps.insert(k, n as usize);
            }
        }
        limits
    }
}

/// Uso de un recurso, para la UI («glm-5.4: 5 de 5, 2 esperando»).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnUse {
    pub resource: String,
    pub label: String,
    pub in_use: usize,
    pub cap: usize,
    pub waiting: usize,
}

struct Held {
    ask: Ask,
    since: Instant,
}

struct Queued {
    ask: Ask,
    seq: u64,
}

#[derive(Default)]
pub struct Broker {
    limits: Limits,
    held: HashMap<String, Held>,
    queue: Vec<Queued>,
    seq: u64,
    /// Máximo de turnos simultáneos visto por recurso (pruebas y diagnóstico).
    peaks: HashMap<Resource, usize>,
}

impl Broker {
    pub fn new(limits: Limits) -> Self {
        Broker { limits, ..Default::default() }
    }

    /// Cambiar cupos (Ajustes): subirlos puede conceder lo que esperaba.
    pub fn set_limits(&mut self, limits: Limits) -> Vec<Grant> {
        self.limits = limits;
        self.pump()
    }

    /// Pide turno. Devuelve lo que se puede conceder ya (quizá este mismo pedido).
    pub fn ask(&mut self, ask: Ask) -> Vec<Grant> {
        if self.held.contains_key(&ask.lease) || self.queue.iter().any(|q| q.ask.lease == ask.lease) {
            return Vec::new(); // repetido
        }
        self.seq += 1;
        self.queue.push(Queued { ask, seq: self.seq });
        self.pump()
    }

    /// Suelta un turno concedido o retira un pedido abandonado (abortado). Lo desconocido se ignora.
    pub fn release(&mut self, lease: &str) -> Vec<Grant> {
        let queued = self.queue.len();
        self.queue.retain(|q| q.ask.lease != lease);
        if self.held.remove(lease).is_some() || self.queue.len() != queued {
            self.pump()
        } else {
            Vec::new()
        }
    }

    /// El proceso terminó (apagado, caída o reemplazo): todo lo suyo se libera.
    pub fn drop_owner(&mut self, owner: &Owner) -> Vec<Grant> {
        let (held, queued) = (self.held.len(), self.queue.len());
        self.held.retain(|_, h| &h.ask.owner != owner);
        self.queue.retain(|q| &q.ask.owner != owner);
        if self.held.len() != held || self.queue.len() != queued {
            self.pump()
        } else {
            Vec::new()
        }
    }

    /// Red de seguridad: un turno concedido hace más de su `ttl` (el guardián nunca lo soltó) se libera.
    /// Devuelve lo vencido (para el registro) y lo que eso permite conceder.
    pub fn expire(&mut self, now: Instant, model_ttl: Duration, desktop_ttl: Duration, file_ttl: Duration) -> (Vec<Ask>, Vec<Grant>) {
        let ttl = |r: &Resource| match r {
            Resource::Desktop => desktop_ttl,
            Resource::File(_) => file_ttl,
            _ => model_ttl,
        };
        let old: Vec<String> = self
            .held
            .iter()
            .filter(|(_, h)| now.saturating_duration_since(h.since) > ttl(&h.ask.resource))
            .map(|(lease, _)| lease.clone())
            .collect();
        let expired: Vec<Ask> = old.iter().filter_map(|l| self.held.remove(l)).map(|h| h.ask).collect();
        let grants = if expired.is_empty() { Vec::new() } else { self.pump() };
        (expired, grants)
    }

    /// Lo que espera una ejecución: (recurso, lugar en la fila de ese recurso; 1 = el siguiente).
    pub fn waiting_of(&self, run_id: &str) -> Vec<(Resource, usize)> {
        self.queue
            .iter()
            .filter(|q| q.ask.owner.run_id == run_id)
            .map(|q| {
                let place = self
                    .queue
                    .iter()
                    .filter(|o| o.ask.resource == q.ask.resource && (o.ask.priority, o.seq) <= (q.ask.priority, q.seq))
                    .count();
                (q.ask.resource.clone(), place)
            })
            .collect()
    }

    /// Turnos concedidos que tiene una ejecución ahora.
    pub fn held_by(&self, run_id: &str) -> usize {
        self.held.values().filter(|h| h.ask.owner.run_id == run_id).count()
    }

    /// Quién tiene ahora un recurso exclusivo (escritorio o un modelo local).
    pub fn holder_of(&self, r: &Resource) -> Option<&Owner> {
        self.held
            .values()
            .find(|h| match r {
                Resource::Local(_) => matches!(h.ask.resource, Resource::Local(_)),
                other => &h.ask.resource == other,
            })
            .map(|h| &h.ask.owner)
    }

    /// Máximo de turnos simultáneos que tuvo un recurso (para las pruebas).
    #[cfg(test)]
    pub fn peak(&self, r: &Resource) -> usize {
        self.peaks.get(r).copied().unwrap_or(0)
    }

    #[cfg(test)]
    pub fn peak_max(&self, prefix: &str) -> usize {
        self.peaks.iter().filter(|(r, _)| r.key().starts_with(prefix)).map(|(_, n)| *n).max().unwrap_or(0)
    }

    #[cfg(test)]
    pub fn is_idle(&self) -> bool {
        self.held.is_empty() && self.queue.is_empty()
    }

    /// Recursos en uso o con fila, ordenados por nombre. Los archivos no: sus turnos duran
    /// milisegundos y solo harían ruido en la UI.
    pub fn snapshot(&self) -> Vec<TurnUse> {
        let mut seen: Vec<Resource> = Vec::new();
        for r in self.held.values().map(|h| &h.ask.resource).chain(self.queue.iter().map(|q| &q.ask.resource)) {
            if !seen.contains(r) && !matches!(r, Resource::File(_)) {
                seen.push(r.clone());
            }
        }
        let mut out: Vec<TurnUse> = seen
            .into_iter()
            .map(|r| TurnUse {
                resource: r.key(),
                label: r.label(),
                in_use: self.in_use(&r),
                cap: match &r {
                    Resource::Model(m) => self.limits.cap(m),
                    _ => 1,
                },
                waiting: self.queue.iter().filter(|q| q.ask.resource == r).count(),
            })
            .collect();
        out.sort_by(|a, b| a.resource.cmp(&b.resource));
        out
    }

    fn in_use(&self, r: &Resource) -> usize {
        self.held.values().filter(|h| &h.ask.resource == r).count()
    }

    fn can_grant(&self, r: &Resource) -> bool {
        match r {
            Resource::Model(m) => self.in_use(r) < self.limits.cap(m),
            // Una petición local a la vez, del modelo que sea.
            Resource::Local(_) => !self.held.values().any(|h| matches!(h.ask.resource, Resource::Local(_))),
            Resource::Desktop | Resource::File(_) => self.in_use(r) == 0,
        }
    }

    fn pump(&mut self) -> Vec<Grant> {
        self.queue.sort_by_key(|q| (q.ask.priority, q.seq));
        let mut grants = Vec::new();
        let mut i = 0;
        while i < self.queue.len() {
            if self.can_grant(&self.queue[i].ask.resource) {
                let q = self.queue.remove(i);
                grants.push(Grant { owner: q.ask.owner.clone(), dialog_id: q.ask.dialog_id.clone(), lease: q.ask.lease.clone(), resource: Some(q.ask.resource.clone()) });
                let r = q.ask.resource.clone();
                self.held.insert(q.ask.lease.clone(), Held { ask: q.ask, since: Instant::now() });
                let n = self.in_use(&r);
                let peak = self.peaks.entry(r).or_insert(0);
                *peak = (*peak).max(n);
            } else {
                i += 1;
            }
        }
        grants
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owner(run: &str) -> Owner {
        Owner { run_id: run.into(), generation: 1 }
    }

    fn ask(lease: &str, run: &str, resource: &str, priority: u8) -> Ask {
        Ask {
            lease: lease.into(),
            owner: owner(run),
            dialog_id: format!("d-{lease}"),
            resource: Resource::parse(resource).unwrap(),
            who: "principal".into(),
            priority,
        }
    }

    fn leases(g: &[Grant]) -> Vec<&str> {
        g.iter().map(|g| g.lease.as_str()).collect()
    }

    fn broker(caps: &str) -> Broker {
        Broker::new(Limits::from_json(caps))
    }

    #[test]
    fn recursos_y_cupos() {
        assert_eq!(Resource::parse("model:zai/glm-5.4"), Some(Resource::Model("zai/glm-5.4".into())));
        assert_eq!(Resource::parse("local:lmstudio/qwen3"), Some(Resource::Local("lmstudio/qwen3".into())));
        assert_eq!(Resource::parse(" desktop "), Some(Resource::Desktop));
        for bad in ["", "model:", "model:zai", "model:/x", "otro:zai/x", "zai/glm"] {
            assert_eq!(Resource::parse(bad), None, "{bad}");
        }
        assert_eq!(Resource::parse("model:zai/glm-5.4").unwrap().label(), "glm-5.4");
        assert_eq!(Resource::Desktop.label(), "el escritorio");

        let d = Limits::default();
        assert_eq!((d.cap("zai/glm-5.4"), d.cap("anthropic/claude"), d.cap("raro")), (5, 8, 8));
        let l = Limits::from_json(r#"{"zai/*": 3, "zai/glm-5.4": 2, "*": 6, "x/y": 0, "malo": 4, "otro/z": "9"}"#);
        assert_eq!((l.cap("zai/glm-5.4"), l.cap("zai/glm-5-turbo"), l.cap("openai/gpt"), l.cap("x/y")), (2, 3, 6, 6));
        assert_eq!(Limits::from_json("no es json"), Limits::default());
    }

    #[test]
    fn cupo_por_modelo_y_fila_en_orden() {
        let mut b = broker(r#"{"zai/*": 2}"#);
        assert_eq!(leases(&b.ask(ask("a", "r1", "model:zai/glm-5.4", 0))), ["a"]);
        assert_eq!(leases(&b.ask(ask("b", "r2", "model:zai/glm-5.4", 0))), ["b"]);
        assert!(b.ask(ask("c", "r3", "model:zai/glm-5.4", 0)).is_empty());
        assert!(b.ask(ask("d", "r4", "model:zai/glm-5.4", 0)).is_empty());
        // Otro modelo no espera por este.
        assert_eq!(leases(&b.ask(ask("e", "r5", "model:zai/glm-5-turbo", 0))), ["e"]);
        assert_eq!(b.waiting_of("r3"), [(Resource::Model("zai/glm-5.4".into()), 1)]);
        assert_eq!(b.waiting_of("r4"), [(Resource::Model("zai/glm-5.4".into()), 2)]);
        // Al soltar, pasa el que llegó primero.
        assert_eq!(leases(&b.release("a")), ["c"]);
        assert_eq!(b.waiting_of("r4")[0].1, 1);
        assert_eq!(leases(&b.release("b")), ["d"]);
        assert_eq!(b.peak(&Resource::Model("zai/glm-5.4".into())), 2);
        let snap = b.snapshot();
        assert_eq!(snap.iter().map(|u| (u.label.as_str(), u.in_use, u.cap, u.waiting)).collect::<Vec<_>>(), [("glm-5-turbo", 1, 2, 0), ("glm-5.4", 2, 2, 0)]);
    }

    #[test]
    fn tus_tareas_antes_que_las_rutinas() {
        let mut b = broker(r#"{"zai/*": 1}"#);
        b.ask(ask("a", "r1", "model:zai/glm-5.4", 0));
        assert!(b.ask(ask("rutina", "r2", "model:zai/glm-5.4", 1)).is_empty());
        assert!(b.ask(ask("tuya", "r3", "model:zai/glm-5.4", 0)).is_empty());
        assert_eq!(b.waiting_of("r3")[0].1, 1, "la tuya va primero aunque llegó después");
        assert_eq!(leases(&b.release("a")), ["tuya"]);
        assert_eq!(leases(&b.release("tuya")), ["rutina"]);
    }

    #[test]
    fn un_modelo_local_a_la_vez_y_un_dueno_del_escritorio() {
        let mut b = broker("{}");
        assert_eq!(leases(&b.ask(ask("l1", "r1", "local:lmstudio/qwen3", 0))), ["l1"]);
        // Otro modelo local espera; el mismo también (una petición local a la vez).
        assert!(b.ask(ask("l2", "r2", "local:lmstudio/gemma", 0)).is_empty());
        assert!(b.ask(ask("l3", "r3", "local:lmstudio/qwen3", 0)).is_empty());
        // Lo remoto y el escritorio no esperan por lo local.
        assert_eq!(leases(&b.ask(ask("m", "r4", "model:zai/glm-5.4", 0))), ["m"]);
        assert_eq!(leases(&b.ask(ask("e1", "r1", "desktop", 0))), ["e1"]);
        assert!(b.ask(ask("e2", "r2", "desktop", 0)).is_empty());
        assert_eq!(b.holder_of(&Resource::Desktop), Some(&owner("r1")));
        assert_eq!(b.holder_of(&Resource::Local("x/y".into())), Some(&owner("r1")));
        assert_eq!(leases(&b.release("l1")), ["l2"]);
        assert_eq!(leases(&b.release("l2")), ["l3"]);
        assert_eq!(leases(&b.release("e1")), ["e2"]);
    }

    #[test]
    fn una_escritura_a_la_vez_por_archivo() {
        let a = r"file:c:\dev\pilas\readme.md";
        let b2 = r"file:c:\dev\pilas\src\app.tsx";
        assert_eq!(Resource::parse(a), Some(Resource::File(r"c:\dev\pilas\readme.md".into())));
        assert_eq!(Resource::parse(a).unwrap().label(), "el archivo readme.md");
        assert_eq!(Resource::parse(a).unwrap().key(), a);
        assert_eq!(Resource::parse("file:  "), None);
        let mut b = broker("{}");
        assert_eq!(leases(&b.ask(ask("w1", "r1", a, 0))), ["w1"]);
        // El mismo archivo espera (aunque sea otra parte del mismo proceso); otro archivo no.
        assert!(b.ask(ask("w2", "r2", a, 0)).is_empty());
        assert!(b.ask(ask("w3", "r1", a, 0)).is_empty());
        assert_eq!(leases(&b.ask(ask("w4", "r2", b2, 0))), ["w4"]);
        let g = b.release("w1");
        assert_eq!(leases(&g), ["w2"]);
        assert_eq!(g[0].resource, Some(Resource::File(r"c:\dev\pilas\readme.md".into())));
        assert_eq!(leases(&b.release("w2")), ["w3"]);
        // No salen en la lista de turnos de la UI.
        assert!(b.snapshot().is_empty());
        // Red de seguridad propia: un archivo tomado más de su plazo se suelta.
        let later = Instant::now() + Duration::from_secs(300);
        let (expired, _) = b.expire(later, Duration::from_secs(3600), Duration::from_secs(3600), Duration::from_secs(120));
        assert_eq!(expired.len(), 2);
        assert_eq!(b.peak(&Resource::File(r"c:\dev\pilas\readme.md".into())), 1);
    }

    #[test]
    fn abandonar_soltar_desconocido_y_repetido() {
        let mut b = broker(r#"{"zai/*": 1}"#);
        b.ask(ask("a", "r1", "model:zai/glm-5.4", 0));
        b.ask(ask("b", "r2", "model:zai/glm-5.4", 0));
        b.ask(ask("c", "r3", "model:zai/glm-5.4", 0));
        // b abortó mientras esperaba: sale de la fila sin conceder nada.
        assert!(b.release("b").is_empty());
        assert!(b.waiting_of("r2").is_empty());
        // Lo desconocido y lo repetido no cambian nada.
        assert!(b.release("nadie").is_empty());
        assert!(b.ask(ask("a", "r1", "model:zai/glm-5.4", 0)).is_empty());
        assert_eq!(b.held_by("r1"), 1);
        assert_eq!(leases(&b.release("a")), ["c"]);
        b.release("c");
        assert!(b.is_idle());
    }

    #[test]
    fn el_proceso_que_muere_suelta_todo_lo_suyo() {
        let mut b = broker(r#"{"zai/*": 1}"#);
        b.ask(ask("a", "r1", "model:zai/glm-5.4", 0)); // r1 (principal) tiene el turno
        b.ask(ask("a2", "r1", "desktop", 0));
        b.ask(ask("b", "r2", "model:zai/glm-5.4", 0)); // r2 espera
        b.ask(ask("a3", "r1", "model:zai/glm-5.4", 0)); // un subagente de r1 también espera
        // Otra generación de la misma ejecución no es este proceso.
        assert!(b.drop_owner(&Owner { run_id: "r1".into(), generation: 2 }).is_empty());
        assert_eq!(leases(&b.drop_owner(&owner("r1"))), ["b"]);
        assert_eq!((b.held_by("r1"), b.waiting_of("r1").len()), (0, 0));
        assert_eq!(b.holder_of(&Resource::Desktop), None);
    }

    #[test]
    fn red_de_seguridad_y_cambio_de_cupos() {
        let mut b = broker(r#"{"zai/*": 1}"#);
        b.ask(ask("a", "r1", "model:zai/glm-5.4", 0));
        b.ask(ask("e", "r1", "desktop", 0));
        b.ask(ask("b", "r2", "model:zai/glm-5.4", 0));
        let (expired, grants) = b.expire(Instant::now(), Duration::from_secs(60), Duration::from_secs(60), Duration::from_secs(60));
        assert!(expired.is_empty() && grants.is_empty());
        let later = Instant::now() + Duration::from_secs(120);
        let (expired, grants) = b.expire(later, Duration::from_secs(60), Duration::from_secs(600), Duration::from_secs(600));
        assert_eq!(expired.iter().map(|a| a.lease.as_str()).collect::<Vec<_>>(), ["a"], "el escritorio tiene más plazo");
        assert_eq!(leases(&grants), ["b"]);
        // Subir el cupo concede lo que esperaba.
        b.ask(ask("c", "r3", "model:zai/glm-5.4", 0));
        assert_eq!(leases(&b.set_limits(Limits::from_json(r#"{"zai/*": 2}"#))), ["c"]);
    }
}
