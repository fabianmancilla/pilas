//! Quién entra a trabajar (F2.2). docs/UX-PROYECTOS.md: «varias tareas a la vez con límite global
//! (4), 1 con modelo local y límite opcional por proyecto. Lo que no cabe queda *En cola* y se ve».
//!
//! - Orden: tus tareas antes que las rutinas, y luego por llegada. Lo bloqueado no tapa a los demás.
//! - Límite global (Ajustes, 4 por defecto: cada proceso pesa ~0.7 GB).
//! - Límite del proyecto si lo tiene (*a la vez* en Proyecto); si no, ninguno propio. Varias tareas
//!   pueden trabajar en el mismo repositorio: la cola de cambios por archivo (changes.rs, F2.6) cuida
//!   que sus cambios no se empalmen ni se descarten, sin copias aisladas.
//! - Una sola ejecución con modelo local (memoria unificada: dos modelos pesados congelaron Windows).
//! - Y solo si cabe en la GPU: otro programa (otra Pilas, LM Studio, un generador de imágenes) puede
//!   tenerla ocupada; el pool mide la memoria libre y la pasa aquí.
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
    /// Memoria de GPU que necesita ese modelo (MB), si se sabe.
    pub need_mb: Option<u64>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Wait {
    /// Ya hay ese número trabajando (límite global).
    Full(usize),
    /// El proyecto permite ese número a la vez.
    Project(usize),
    /// Ya hay una ejecución con modelo local.
    Local,
    /// La GPU no tiene lugar para el modelo: otro programa la ocupa (MB libres, MB que necesita).
    Gpu { free_mb: u64, need_mb: u64 },
}

impl Wait {
    /// Lo que se ve en la fila de la tarea mientras espera.
    pub fn text(&self) -> String {
        match self {
            Wait::Full(n) => format!("en cola: ya hay {n} trabajando"),
            Wait::Project(1) => "en cola: este proyecto trabaja de una en una".into(),
            Wait::Project(n) => format!("en cola: este proyecto permite {n} a la vez"),
            Wait::Local => "en cola: ya hay una tarea con modelo local".into(),
            Wait::Gpu { free_mb, need_mb } => format!(
                "en cola: otro programa ocupa la GPU ({:.1} GB libres; este modelo necesita {:.1} GB)",
                *free_mb as f64 / 1024.0,
                *need_mb as f64 / 1024.0
            ),
        }
    }
}

/// Por qué `s` no puede entrar ahora (`None` = puede). `gpu_free_mb`: memoria de GPU libre para un
/// modelo local (sin contar el que Pilas ya tenga cargado, que se descarga para dejarle lugar).
pub fn blocker(s: &Slot, active: &[&Slot], max_active: usize, gpu_free_mb: Option<u64>) -> Option<Wait> {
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
    if let (true, Some(free_mb), Some(need_mb)) = (s.local, gpu_free_mb, s.need_mb) {
        if need_mb > free_mb {
            return Some(Wait::Gpu { free_mb, need_mb });
        }
    }
    None
}

/// Índice (en `queue`, que va en orden de llegada) del siguiente que puede entrar.
pub fn next(queue: &[&Slot], active: &[&Slot], max_active: usize, gpu_free_mb: Option<u64>) -> Option<usize> {
    let mut order: Vec<usize> = (0..queue.len()).collect();
    order.sort_by_key(|&i| (queue[i].priority, i));
    order.into_iter().find(|&i| blocker(queue[i], active, max_active, gpu_free_mb).is_none())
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
        assert_eq!(blocker(&c, &[&a, &b], 2, None), Some(Wait::Full(2)));
        assert_eq!(blocker(&c, &[&a], 2, None), None);
        // Las rutinas esperan a tus tareas aunque hayan llegado antes.
        let rutina = Slot { priority: 1, ..slot("p4") };
        assert_eq!(next(&[&rutina, &a], &[], 4, None), Some(1));
        assert_eq!(next(&[&rutina], &[], 4, None), Some(0));
        assert_eq!(next(&[&a, &b], &[&c], 1, None), None);
    }

    #[test]
    fn automatico_sin_limite_propio() {
        // Varias del mismo proyecto (y repositorio) a la vez: la cola de cambios por archivo las cuida.
        let pilas = slot("pilas");
        assert_eq!(blocker(&pilas, &[&pilas.clone(), &pilas.clone(), &pilas.clone()], 4, None), None);
        assert_eq!(blocker(&pilas, &[&pilas.clone(); 4], 4, None), Some(Wait::Full(4)));
    }

    #[test]
    fn limite_del_proyecto() {
        let dos = Slot { project_limit: Some(2), ..slot("pilas") };
        // El proyecto dice 2: la tercera espera; las de otro proyecto no.
        assert_eq!(blocker(&dos, &[&dos.clone()], 4, None), None);
        assert_eq!(blocker(&dos, &[&dos.clone(), &dos.clone()], 4, None), Some(Wait::Project(2)));
        assert_eq!(blocker(&slot("otro"), &[&dos.clone(), &dos.clone()], 4, None), None);
        // Lo bloqueado no tapa a los demás.
        assert_eq!(next(&[&dos, &slot("otro")], &[&dos.clone(), &dos.clone()], 4, None), Some(1));
        // De una en una.
        let una = Slot { project_limit: Some(1), ..slot("tesis") };
        assert_eq!(blocker(&una, &[&una.clone()], 4, None), Some(Wait::Project(1)));
        assert_eq!(Wait::Project(1).text(), "en cola: este proyecto trabaja de una en una");
    }

    #[test]
    fn una_sola_tarea_con_modelo_local() {
        let local = Slot { local: true, ..slot("p1") };
        let remota = slot("p2");
        assert_eq!(blocker(&local, &[&local.clone()], 4, None), Some(Wait::Local));
        assert_eq!(blocker(&local, &[&remota], 4, None), None);
        assert_eq!(blocker(&remota, &[&local], 4, None), None);
    }

    #[test]
    fn el_modelo_local_tiene_que_caber_en_la_gpu() {
        let grande = Slot { local: true, need_mb: Some(24 * 1024), ..slot("p1") };
        let remota = slot("p2");
        // Otro programa dejó 6 GB: espera y dice por qué; las remotas no se fijan en la GPU.
        assert_eq!(blocker(&grande, &[], 4, Some(6 * 1024)), Some(Wait::Gpu { free_mb: 6 * 1024, need_mb: 24 * 1024 }));
        assert_eq!(blocker(&remota, &[], 4, Some(0)), None);
        assert_eq!(blocker(&grande, &[], 4, Some(28 * 1024)), None);
        assert_eq!(blocker(&grande, &[], 4, None), None, "sin medición de la GPU no se bloquea");
        assert_eq!(next(&[&grande, &remota], &[], 4, Some(1024)), Some(1), "lo que espera la GPU no tapa a los demás");
        assert!(Wait::Gpu { free_mb: 6 * 1024, need_mb: 24 * 1024 }.text().contains("6.0 GB libres"));
    }
}
