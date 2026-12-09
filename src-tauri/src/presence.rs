//! «Mientras no estabas» (F2.9): cuándo te fuiste de Pilas y cuándo volviste, con los eventos de la
//! ventana que ve Rust. No con los de la página: en WebView2 `document.hasFocus()` y
//! `visibilityState` no cambian al ocultar la ventana en la bandeja (se vio en F2.5), así que la página
//! no se enteraba de que te habías ido justo en el caso principal: cerrar con ✕ mientras las tareas
//! siguen.
//!
//! - Te fuiste: la ventana perdió el foco (otra app, minimizar) o se ocultó en la bandeja.
//! - Volviste: la abriste desde la bandeja (o con otro `pilas`) o le diste el foco otra vez.
//!
//! Si pasaron `PILAS_AWAY_MIN_MS` (5 min por defecto) o más, manda `AppEvent::Returned { since }` y la
//! ventana pide el resumen (`away_summary`).

use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Manager, Runtime};

use crate::{db::now_ms, pool::AppEvent, work::Subscribers};

/// Menos que esto es cambiar de ventana un momento, no irse.
const DEFAULT_MIN_MS: i64 = 5 * 60_000;

pub struct Presence {
    left_at: Mutex<Option<i64>>,
    min_ms: i64,
}

impl Presence {
    pub fn new() -> Self {
        let min_ms = std::env::var("PILAS_AWAY_MIN_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_MIN_MS);
        Self::with_min(min_ms)
    }

    fn with_min(min_ms: i64) -> Self {
        Self { left_at: Mutex::new(None), min_ms }
    }

    /// Te fuiste. Si ya te habías ido (perdió el foco y luego se ocultó), cuenta desde la primera vez.
    pub fn left(&self, now: i64) {
        let mut l = self.left_at.lock().unwrap_or_else(|p| p.into_inner());
        if l.is_none() {
            *l = Some(now);
        }
    }

    /// Volviste: desde cuándo, si fue un buen rato. Un regreso rápido solo borra la marca.
    pub fn back(&self, now: i64) -> Option<i64> {
        let since = self.left_at.lock().unwrap_or_else(|p| p.into_inner()).take()?;
        (now - since >= self.min_ms).then_some(since)
    }
}

/// La ventana perdió el foco o se ocultó.
pub fn went_away<R: Runtime>(app: &AppHandle<R>) {
    if let Some(p) = app.try_state::<Arc<Presence>>() {
        p.left(now_ms());
    }
}

/// La ventana volvió a la vista o al foco: si fue un buen rato, la ventana muestra lo que pasó.
pub fn came_back<R: Runtime>(app: &AppHandle<R>) {
    let Some(since) = app.try_state::<Arc<Presence>>().and_then(|p| p.back(now_ms())) else { return };
    if let Some(subs) = app.try_state::<Subscribers>() {
        subs.send(AppEvent::Returned { since });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn irse_y_volver() {
        let p = Presence::with_min(1000);
        assert_eq!(p.back(5), None, "sin haberse ido no hay regreso");
        p.left(100);
        p.left(400); // perdió el foco y luego se ocultó: cuenta desde la primera vez
        assert_eq!(p.back(900), None, "800 ms: un momento, no se avisa");
        assert_eq!(p.back(5000), None, "el regreso rápido ya borró la marca");
        p.left(1000);
        assert_eq!(p.back(2500), Some(1000));
        assert_eq!(p.back(9000), None, "se avisa una sola vez");
    }
}
