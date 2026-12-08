//! Quién entra a trabajar (F2.2). docs/UX-PROYECTOS.md: «varias tareas a la vez con límite global
//! (4), 1 con modelo local y límite opcional por proyecto. Lo que no cabe queda *En cola* y se ve».
//!
//! - Orden: tus tareas antes que las rutinas, y luego por llegada. Lo bloqueado no tapa a los demás.
//! - Límite global (Ajustes, 4 por defecto: cada proceso pesa ~0.7 GB).
//! - Límite del proyecto si lo tiene; si no, **uno por repositorio git** hasta las copias aisladas
//!   (F2.6): dos agentes editando el mismo repo se pisarían. Las carpetas sin git van en paralelo.
//! - Una sola ejecución con modelo local (memoria unificada: dos modelos pesados congelaron Windows).
//!
//! Puro: el pool le pasa la cola (en orden de llegada) y lo que ya trabaja.

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Slot {
    /// 0 = tus tareas; 1 = rutinas.
    pub priority: u8,
    pub project_id: String,
    /// Límite explícito del proyecto (`max_parallel`); `None` = automático.
    pub project_limit: Option<usize>,
    /// Raíz del repositorio git de la carpeta de trabajo (minúsculas), si la hay.
    pub repo: Option<String>,
    /// Usa un modelo que corre en esta PC.
    pub local: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Wait {
    /// Ya hay ese número trabajando (límite global).
    Full(usize),
    /// El proyecto permite ese número a la vez.
    Project(usize),
    /// Otra ejecución trabaja en el mismo repositorio.
    Repo,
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
            Wait::Repo => "en cola: otra tarea trabaja en este repositorio".into(),
            Wait::Local => "en cola: ya hay una tarea con modelo local".into(),
        }
    }
}

/// Por qué `s` no puede entrar ahora (`None` = puede).
pub fn blocker(s: &Slot, active: &[&Slot], max_active: usize) -> Option<Wait> {
    if active.len() >= max_active {
        return Some(Wait::Full(max_active));
    }
    match (s.project_limit, &s.repo) {
        (Some(n), _) if active.iter().filter(|a| a.project_id == s.project_id).count() >= n => return Some(Wait::Project(n)),
        (None, Some(repo)) if active.iter().any(|a| a.repo.as_deref() == Some(repo.as_str())) => return Some(Wait::Repo),
        _ => {}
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

    fn slot(project: &str, repo: Option<&str>) -> Slot {
        Slot { project_id: project.into(), repo: repo.map(String::from), ..Default::default() }
    }

    #[test]
    fn limite_global_y_orden() {
        let (a, b, c) = (slot("p1", None), slot("p2", None), slot("p3", None));
        assert_eq!(blocker(&c, &[&a, &b], 2), Some(Wait::Full(2)));
        assert_eq!(blocker(&c, &[&a], 2), None);
        // Las rutinas esperan a tus tareas aunque hayan llegado antes.
        let rutina = Slot { priority: 1, ..slot("p4", None) };
        assert_eq!(next(&[&rutina, &a], &[], 4), Some(1));
        assert_eq!(next(&[&rutina], &[], 4), Some(0));
        assert_eq!(next(&[&a, &b], &[&c], 1), None);
    }

    #[test]
    fn un_agente_por_repositorio_hasta_las_copias() {
        let en_repo = slot("pilas", Some("c:\\dev\\pilas"));
        let otro_en_repo = slot("general", Some("c:\\dev\\pilas"));
        let sin_git = slot("viaje", None);
        // Otra ejecución (aunque sea de otro proyecto) en el mismo repo: espera.
        assert_eq!(blocker(&otro_en_repo, &[&en_repo], 4), Some(Wait::Repo));
        assert_eq!(blocker(&slot("x", Some("c:\\dev\\otro")), &[&en_repo], 4), None);
        // Sin git, en paralelo.
        assert_eq!(blocker(&sin_git, &[&sin_git.clone(), &sin_git.clone()], 4), None);
        // Lo bloqueado no tapa a los demás.
        assert_eq!(next(&[&otro_en_repo, &sin_git], &[&en_repo], 4), Some(1));
    }

    #[test]
    fn limite_del_proyecto_manda_sobre_el_automatico() {
        let dos = |repo: Option<&str>| Slot { project_limit: Some(2), ..slot("pilas", repo) };
        let r = Some("c:\\dev\\pilas");
        // El proyecto dice 2: dos en el mismo repo sí; la tercera espera.
        assert_eq!(blocker(&dos(r), &[&dos(r)], 4), None);
        assert_eq!(blocker(&dos(r), &[&dos(r), &dos(r)], 4), Some(Wait::Project(2)));
        // De una en una, aunque no haya git.
        let una = Slot { project_limit: Some(1), ..slot("tesis", None) };
        assert_eq!(blocker(&una, &[&una.clone()], 4), Some(Wait::Project(1)));
        assert_eq!(Wait::Project(1).text(), "en cola: este proyecto trabaja de una en una");
    }

    #[test]
    fn una_sola_tarea_con_modelo_local() {
        let local = Slot { local: true, ..slot("p1", None) };
        let remota = slot("p2", None);
        assert_eq!(blocker(&local, &[&local.clone()], 4), Some(Wait::Local));
        assert_eq!(blocker(&local, &[&remota], 4), None);
        assert_eq!(blocker(&remota, &[&local], 4), None);
    }
}
