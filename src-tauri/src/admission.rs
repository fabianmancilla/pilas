//! Quién entra a trabajar (F2.2). docs/UX-PROYECTOS.md: «varias tareas a la vez con límite global
//! (4), 1 con modelo local y límite opcional por proyecto. Lo que no cabe queda *En cola* y se ve».
//!
//! - Orden: tus tareas antes que las rutinas, y luego por llegada. Lo bloqueado no tapa a los demás.
//! - Límite global (Ajustes, 4 por defecto: cada proceso pesa ~0.7 GB).
//! - Límite del proyecto si lo tiene (*a la vez* en Proyecto); si no, ninguno propio. Varias tareas
//!   pueden trabajar en el mismo repositorio: la cola de cambios por archivo (changes.rs, F2.6) cuida
//!   que sus cambios no se empalmen ni se descarten, sin copias aisladas.
//! - Una sola ejecución con modelo local (memoria unificada: dos modelos pesados congelaron Windows).
//!
//! Puro: el pool le pasa la cola (en orden de llegada) y lo que ya trabaja.

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Slot {
    /// 0 = tus tareas; 1 = rutinas.
    pub priority: u8,
    pub project_id: String,
    /// Límite explícito del proyecto (`max_parallel`); `None` = automático (sin límite propio).
    pub project_limit: Option<usize>,
    /// Usa un modelo que corre en esta PC.
    pub local: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Wait {
    /// Ya hay ese número trabajando (límite global).
    Full(usize),
    /// El proyecto permite ese número a la vez.
    Project(usize),
    /// Ya hay una ejecución con modelo local.
    Local,
}

impl Wait {
    /// Lo que se ve en la fila de la tarea mientras espera.
    pub fn text(&self) -> String {
        match self {
            Wait::Full(n) => format!("en cola: ya hay {n} trabajando"),
            Wait::Project(1) => "en cola: este proyecto trabaja de una en una".into(),
            Wait::Project(n) => format!("en cola: este proyecto permite {n} a la vez"),
            Wait::Local => "en cola: ya hay una tarea con modelo local".into(),
        }
    }
}

/// Por qué `s` no puede entrar ahora (`None` = puede).
pub fn blocker(s: &Slot, active: &[&Slot], max_active: usize) -> Option<Wait> {
    if active.len() >= max_active {
        return Some(Wait::Full(max_active));
    }
    if let Some(n) = s.project_limit {
        if active.iter().filter(|a| a.project_id == s.project_id).count() >= n {
            return Some(Wait::Project(n));
        }
    }
    if s.local && active.iter().any(|a| a.local) {
        return Some(Wait::Local);
    }
    None
}

/// Índice (en `queue`, que va en orden de llegada) del siguiente que puede entrar.
pub fn next(queue: &[&Slot], active: &[&Slot], max_active: usize) -> Option<usize> {
    let mut order: Vec<usize> = (0..queue.len()).collect();
    order.sort_by_key(|&i| (queue[i].priority, i));
    order.into_iter().find(|&i| blocker(queue[i], active, max_active).is_none())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn slot(project: &str) -> Slot {
        Slot { project_id: project.into(), ..Default::default() }
    }

    #[test]
    fn limite_global_y_orden() {
        let (a, b, c) = (slot("p1"), slot("p2"), slot("p3"));
        assert_eq!(blocker(&c, &[&a, &b], 2), Some(Wait::Full(2)));
        assert_eq!(blocker(&c, &[&a], 2), None);
        // Las rutinas esperan a tus tareas aunque hayan llegado antes.
        let rutina = Slot { priority: 1, ..slot("p4") };
        assert_eq!(next(&[&rutina, &a], &[], 4), Some(1));
        assert_eq!(next(&[&rutina], &[], 4), Some(0));
        assert_eq!(next(&[&a, &b], &[&c], 1), None);
    }

    #[test]
    fn automatico_sin_limite_propio() {
        // Varias del mismo proyecto (y repositorio) a la vez: la cola de cambios por archivo las cuida.
        let pilas = slot("pilas");
        assert_eq!(blocker(&pilas, &[&pilas.clone(), &pilas.clone(), &pilas.clone()], 4), None);
        assert_eq!(blocker(&pilas, &[&pilas.clone(); 4], 4), Some(Wait::Full(4)));
    }

    #[test]
    fn limite_del_proyecto() {
        let dos = Slot { project_limit: Some(2), ..slot("pilas") };
        // El proyecto dice 2: la tercera espera; las de otro proyecto no.
        assert_eq!(blocker(&dos, &[&dos.clone()], 4), None);
        assert_eq!(blocker(&dos, &[&dos.clone(), &dos.clone()], 4), Some(Wait::Project(2)));
        assert_eq!(blocker(&slot("otro"), &[&dos.clone(), &dos.clone()], 4), None);
        // Lo bloqueado no tapa a los demás.
        assert_eq!(next(&[&dos, &slot("otro")], &[&dos.clone(), &dos.clone()], 4), Some(1));
        // De una en una.
        let una = Slot { project_limit: Some(1), ..slot("tesis") };
        assert_eq!(blocker(&una, &[&una.clone()], 4), Some(Wait::Project(1)));
        assert_eq!(Wait::Project(1).text(), "en cola: este proyecto trabaja de una en una");
    }

    #[test]
    fn una_sola_tarea_con_modelo_local() {
        let local = Slot { local: true, ..slot("p1") };
        let remota = slot("p2");
        assert_eq!(blocker(&local, &[&local.clone()], 4), Some(Wait::Local));
        assert_eq!(blocker(&local, &[&remota], 4), None);
        assert_eq!(blocker(&remota, &[&local], 4), None);
    }
}
