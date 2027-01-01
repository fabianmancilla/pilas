//! Avisos de Windows (F2.5; docs/UX-PROYECTOS.md §5, regla 5): **solo** para Pregunta, Permiso y
//! Falla; lo demás espera en Inicio.
//!
//! - Los que llegan casi juntos (1.5 s) van en un solo aviso («3 tareas te necesitan»).
//! - Con la ventana de Pilas al frente no hay aviso de Windows: Rust le pide a la ventana que lo
//!   muestre ella (`AppEvent::Notice`; src/work/store.ts). Lo decide Rust porque dentro de la página
//!   `document.hasFocus()` y `visibilityState` dicen «visible» aunque la ventana esté oculta.
//! - Un clic en el aviso abre Pilas en esa conversación, en lo que espera (`AppEvent::AttentionRequested`;
//!   src/work/store.ts). Si no se le hizo clic, abrir Pilas desde la bandeja lleva a Inicio, donde también
//!   se responde. En Mac el aviso no dice cuál se tocó: siempre es lo segundo.
//! - Cuando lo respondes en Pilas (o caduca), el aviso se quita del centro de notificaciones.
//! - Notificaciones nativas (WinRT) con el nombre «Pilas»: el nombre y el ícono se registran en
//!   `HKCU\Software\Classes\AppUserModelId\<id>` (lo que haría un instalador). Ajuste `notify.windows`
//!   = "0" los apaga.

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex as StdMutex, MutexGuard, Weak,
    },
    time::Duration,
};

use tauri::{AppHandle, Manager};

use crate::{
    db::{Db, InboxItem},
    pool::{AppEvent, Sink},
    runs::{clip, NOTICE},
};

/// Los únicos que llegan como aviso de Windows (más el resultado de una rutina que falló o se quedó
/// sin un permiso: `notifies`).
pub const KINDS: [&str; 3] = ["permission", "question", "failure"];

/// Cómo terminó la corrida de una rutina (`payload.outcome`: ok | denied | failed).
pub fn routine_outcome(item: &InboxItem) -> Option<String> {
    if item.kind != "routine" {
        return None;
    }
    let v: serde_json::Value = serde_json::from_str(item.payload.as_deref()?).ok()?;
    v.get("outcome").and_then(|o| o.as_str()).map(String::from)
}

/// Un subagente que lleva rato sin señales (pool.rs › watch_quiet).
pub fn is_quiet(item: &InboxItem) -> bool {
    item.kind == "info" && item.payload.as_deref().is_some_and(|p| p.contains("\"quiet\""))
}

/// ¿Llega como aviso del sistema? Pregunta, permiso, falla y un subagente callado; de las rutinas, solo si
/// falló o quedó un permiso pendiente (lo normal espera en Inicio).
pub fn notifies(item: &InboxItem) -> bool {
    KINDS.contains(&item.kind.as_str())
        || is_quiet(item)
        || matches!(routine_outcome(item).as_deref(), Some("denied" | "failed"))
}
/// Ajuste (Ajustes › Pilas): "0" apaga los avisos de Windows.
pub const SETTING_KEY: &str = "notify.windows";
const BATCH: Duration = Duration::from_millis(1500);
const GROUP: &str = "pilas";
/// Avisos de Windows que se recuerdan (para su clic y para quitarlos al resolverse).
const MAX_SHOWN: usize = 30;

/// Un aviso por mostrar, con los nombres que lleva.
#[derive(Clone, Debug)]
pub struct Pending {
    pub item: InboxItem,
    pub task: Option<String>,
    /// Proyecto (no se pone si es General).
    pub project: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToastText {
    pub title: String,
    pub body: String,
    pub attribution: Option<String>,
}

fn verb(item: &InboxItem) -> &'static str {
    match item.kind.as_str() {
        "permission" => "pide permiso",
        "question" => "te pregunta algo",
        "info" if is_quiet(item) => "tiene un subagente callado",
        "routine" if routine_outcome(item).as_deref() == Some("denied") => "necesita un permiso",
        _ => "falló",
    }
}

fn who(p: &Pending) -> String {
    if p.item.kind == "routine" {
        // La rutina por su nombre (la tarea de la corrida lleva además la fecha).
        return format!("↻ «{}»", clip(&p.item.title, 60));
    }
    format!("«{}»", clip(p.task.as_deref().unwrap_or(&p.item.title), 60))
}

/// Pregunta de un diálogo de Pi (con opciones o texto), no la pregunta al final de un turno.
fn is_dialog(item: &InboxItem) -> bool {
    item.payload.as_deref().is_some_and(|p| p.contains("\"dialogId\""))
}

/// Lo que dice el aviso: uno solo, o varios juntos.
pub fn compose(batch: &[Pending]) -> Option<ToastText> {
    let first = batch.first()?;
    if batch.len() == 1 {
        let it = &first.item;
        let detail = match it.kind.as_str() {
            // «bash quiere ejecutar un comando que borra en masa: rm -rf build»
            "permission" => format!("{} {}", it.title, it.body),
            "question" if is_dialog(it) => format!("{}\n{}", it.title, it.body),
            _ => it.body.clone(),
        };
        return Some(ToastText {
            title: format!("{} {}", who(first), verb(it)),
            body: clip(detail.trim(), NOTICE),
            attribution: first.project.clone(),
        });
    }
    let same_task = batch.iter().all(|p| p.item.task_id.is_some() && p.item.task_id == first.item.task_id);
    let title = if same_task {
        format!("{} te necesita ({} avisos)", who(first), batch.len())
    } else {
        let tasks = batch.iter().filter_map(|p| p.item.task_id.as_deref()).collect::<std::collections::HashSet<_>>().len().max(1);
        if tasks == 1 {
            format!("{} avisos te esperan", batch.len())
        } else {
            format!("{tasks} tareas te necesitan")
        }
    };
    let mut lines: Vec<String> = batch.iter().take(3).map(|p| format!("{} {}", who(p), verb(&p.item))).collect();
    if batch.len() > 3 {
        lines.push(format!("…y {} más", batch.len() - 3));
    }
    let attribution = first.project.clone().filter(|p| batch.iter().all(|q| q.project.as_ref() == Some(p)));
    Some(ToastText { title, body: lines.join("\n"), attribution })
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

/// XML del aviso (ToastGeneric). `launch` vuelve al hacer clic.
pub fn toast_xml(t: &ToastText, launch: &str) -> String {
    let attribution = t.attribution.as_deref().map(|a| format!(r#"<text placement="attribution">{}</text>"#, esc(a))).unwrap_or_default();
    format!(
        r#"<toast launch="{}" activationType="foreground"><visual><binding template="ToastGeneric"><text>{}</text><text>{}</text>{attribution}</binding></visual></toast>"#,
        esc(launch),
        esc(&t.title),
        esc(&t.body)
    )
}

/// `inbox:<id>,<id>` → ids.
pub fn parse_launch(args: &str) -> Vec<String> {
    args.strip_prefix("inbox:").map(|rest| rest.split(',').filter(|s| !s.is_empty()).map(String::from).collect()).unwrap_or_default()
}

struct Shown {
    tag: String,
    items: Vec<String>,
    #[cfg(windows)]
    _toast: windows::UI::Notifications::ToastNotification,
}

pub struct Notifier {
    db: Arc<Db>,
    app: AppHandle,
    sink: Sink,
    aumid: String,
    display_name: String,
    registered: AtomicBool,
    pending: StdMutex<Vec<String>>,
    shown: StdMutex<Vec<Shown>>,
    /// Hubo un aviso de Windows que todavía no llevó a nadie a Inicio.
    unseen: AtomicBool,
    me: Weak<Notifier>,
}

fn lock<T>(m: &StdMutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Notifier {
    pub fn new(db: Arc<Db>, app: AppHandle, sink: Sink) -> Arc<Notifier> {
        let test = crate::tray::is_test_instance();
        let base = app.config().identifier.split(".prueba").next().unwrap_or("com.efeemece.pilas").to_string();
        let (aumid, display_name) = if test { (format!("{base}.prueba"), "Pilas (prueba)".to_string()) } else { (base, "Pilas".to_string()) };
        Arc::new_cyclic(|me| Notifier {
            db,
            app,
            sink,
            aumid,
            display_name,
            registered: AtomicBool::new(false),
            pending: StdMutex::new(vec![]),
            shown: StdMutex::new(vec![]),
            unseen: AtomicBool::new(false),
            me: me.clone(),
        })
    }

    /// Lo llama el canal de eventos del pool: debe ser rápido (el resto va en otra tarea).
    pub fn observe(&self, e: &AppEvent) {
        match e {
            AppEvent::InboxChanged { item: Some(item) } if notifies(item) && item.resolved_at.is_none() => {
                let first = {
                    let mut p = lock(&self.pending);
                    p.push(item.id.clone());
                    p.len() == 1
                };
                if first {
                    let weak = self.me.clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(BATCH).await;
                        if let Some(n) = weak.upgrade() {
                            n.flush();
                        }
                    });
                }
            }
            // Se resolvió algo: quitar los avisos que ya no tienen nada pendiente.
            AppEvent::InboxChanged { item: None } => {
                let weak = self.me.clone();
                tauri::async_runtime::spawn(async move {
                    if let Some(n) = weak.upgrade() {
                        n.prune();
                    }
                });
            }
            _ => {}
        }
    }

    fn enabled(&self) -> bool {
        self.db.setting_get(SETTING_KEY).ok().flatten().as_deref() != Some("0")
    }

    /// La ventana está a la vista y con el foco: lo muestra la app, no Windows.
    fn window_in_front(&self) -> bool {
        self.app
            .get_webview_window("main")
            .is_some_and(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
    }

    fn pending_of(&self, ids: &[String]) -> Vec<Pending> {
        ids.iter()
            .filter_map(|id| self.db.inbox_get(id).ok().flatten())
            .filter(|i| i.resolved_at.is_none())
            .map(|item| {
                let task = item.task_id.as_deref().and_then(|t| self.db.task_get(t).ok().flatten()).map(|t| t.title);
                let project = item
                    .project_id
                    .as_deref()
                    .filter(|p| *p != crate::db::GENERAL)
                    .and_then(|p| self.db.project_get(p).ok().flatten())
                    .map(|p| p.name);
                Pending { item, task, project }
            })
            .collect()
    }

    fn flush(&self) {
        let ids = std::mem::take(&mut *lock(&self.pending));
        let batch = self.pending_of(&ids);
        if batch.is_empty() {
            return; // ya se respondieron
        }
        if self.window_in_front() {
            // Estás en Pilas: lo dice la ventana (aunque los avisos de Windows estén apagados).
            (self.sink)(AppEvent::Notice { items: batch.into_iter().map(|p| p.item).collect() });
            return;
        }
        if !self.enabled() {
            return;
        }
        let Some(text) = compose(&batch) else { return };
        let items: Vec<String> = batch.iter().map(|p| p.item.id.clone()).collect();
        if let Err(e) = self.show(&text, &items) {
            eprintln!("[avisos] no pude mostrar el aviso de Windows: {e}");
        }
    }

    /// Muestra un aviso; un clic abre el primero de `items` que siga esperando.
    fn show(&self, text: &ToastText, items: &[String]) -> Result<(), String> {
        let tag = items.first().cloned().unwrap_or_else(|| "prueba".into());
        let launch = format!("inbox:{}", items.join(","));
        #[cfg(windows)]
        {
            self.register()?;
            let weak = self.me.clone();
            let toast = win::show(&self.aumid, &tag, &toast_xml(text, &launch), move |args| {
                if let Some(n) = weak.upgrade() {
                    n.activate(&args);
                }
            })
            .map_err(|e| e.to_string())?;
            lock(&self.shown).push(Shown { tag, items: items.to_vec(), _toast: toast });
        }
        #[cfg(not(windows))]
        {
            let _ = (tag, launch);
            crate::platform::notify(&self.app, &text.title, &text.body)?;
        }
        self.unseen.store(true, Ordering::SeqCst);
        eprintln!("[avisos] {} — {}", text.title, text.body.replace('\n', " · "));
        Ok(())
    }

    /// Un aviso de muestra (Ajustes › *Probar*): con la ventana al frente también.
    pub fn test(&self) -> Result<(), String> {
        let text = ToastText {
            title: "Así te avisa Pilas".into(),
            body: "Solo cuando una tarea te pregunta algo, pide permiso o falla. Haz clic para ir a Inicio.".into(),
            attribution: None,
        };
        self.show(&text, &[])
    }

    /// Quita del centro de notificaciones los avisos cuyas cosas ya se resolvieron (los de muestra,
    /// sin avisos, se quedan hasta que Windows los quite).
    fn prune(&self) {
        let done: Vec<String> = {
            let mut shown = lock(&self.shown);
            let open = |id: &String| self.db.inbox_get(id).ok().flatten().is_some_and(|i| i.resolved_at.is_none());
            let (mut keep, gone): (Vec<Shown>, Vec<Shown>) = shown.drain(..).partition(|s| s.items.is_empty() || s.items.iter().any(open));
            if keep.len() > MAX_SHOWN {
                keep.drain(..keep.len() - MAX_SHOWN); // los más viejos ya no reciben el clic
            }
            *shown = keep;
            gone.into_iter().map(|s| s.tag).collect()
        };
        for tag in done {
            #[cfg(windows)]
            win::remove(&self.aumid, &tag);
            #[cfg(not(windows))]
            let _ = tag;
        }
    }

    /// Clic en el aviso: Pilas al frente, en lo que espera.
    fn activate(&self, args: &str) {
        self.unseen.store(false, Ordering::SeqCst);
        let item_id = parse_launch(args).into_iter().find(|id| self.db.inbox_get(id).ok().flatten().is_some_and(|i| i.resolved_at.is_none()));
        crate::tray::show_main(&self.app);
        (self.sink)(AppEvent::AttentionRequested { item_id });
    }

    /// La ventana se abrió desde la bandeja (o con otro `pilas`): si hubo avisos sin ver, a Inicio.
    pub fn window_shown(&self) {
        if self.unseen.swap(false, Ordering::SeqCst) {
            (self.sink)(AppEvent::AttentionRequested { item_id: None });
        }
    }

    /// La ventana tomó el foco: lo que avisó Windows ya se ve en la barra y en Inicio.
    pub fn window_focused(&self) {
        self.unseen.store(false, Ordering::SeqCst);
    }

    #[cfg(windows)]
    fn register(&self) -> Result<(), String> {
        if self.registered.load(Ordering::SeqCst) {
            return Ok(());
        }
        win::register(&self.aumid, &self.display_name)?;
        self.registered.store(true, Ordering::SeqCst);
        Ok(())
    }
}

/// Ajustes › *Probar el aviso*.
#[tauri::command]
pub async fn notify_test(notifier: tauri::State<'_, Arc<Notifier>>) -> Result<(), String> {
    notifier.test()
}

#[cfg(windows)]
mod win {
    use windows::{
        core::{Interface, HSTRING, IInspectable},
        Data::Xml::Dom::XmlDocument,
        Foundation::TypedEventHandler,
        UI::Notifications::{ToastActivatedEventArgs, ToastNotification, ToastNotificationManager},
    };

    const ICON_PNG: &[u8] = include_bytes!("../icons/128x128.png");

    /// Nombre e ícono de los avisos para una app sin instalador (Windows 10+).
    pub fn register(aumid: &str, name: &str) -> Result<(), String> {
        let icon = dirs::home_dir().ok_or("sin carpeta de usuario")?.join(".pilas").join("pilas-avisos.png");
        // Se reescribe si cambió (un logotipo nuevo); antes solo se escribía si faltaba y quedaba el viejo.
        if std::fs::read(&icon).ok().as_deref() != Some(ICON_PNG) {
            if let Some(dir) = icon.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            std::fs::write(&icon, ICON_PNG).map_err(|e| format!("ícono de avisos: {e}"))?;
        }
        let hkcu = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
        let (key, _) = hkcu.create_subkey(format!(r"Software\Classes\AppUserModelId\{aumid}")).map_err(|e| format!("registro de avisos: {e}"))?;
        key.set_value("DisplayName", &name).map_err(|e| format!("registro de avisos: {e}"))?;
        key.set_value("IconUri", &icon.to_string_lossy().into_owned()).map_err(|e| format!("registro de avisos: {e}"))?;
        Ok(())
    }

    pub fn show(aumid: &str, tag: &str, xml: &str, on_click: impl Fn(String) + Send + 'static) -> windows::core::Result<ToastNotification> {
        let doc = XmlDocument::new()?;
        doc.LoadXml(&HSTRING::from(xml))?;
        let toast = ToastNotification::CreateToastNotification(&doc)?;
        toast.SetTag(&HSTRING::from(tag))?;
        toast.SetGroup(&HSTRING::from(super::GROUP))?;
        toast.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(move |_, args| {
            let launch = args
                .as_ref()
                .and_then(|a| a.cast::<ToastActivatedEventArgs>().ok())
                .and_then(|a| a.Arguments().ok())
                .map(|h| h.to_string())
                .unwrap_or_default();
            on_click(launch);
            Ok(())
        }))?;
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(aumid))?.Show(&toast)?;
        Ok(toast)
    }

    pub fn remove(aumid: &str, tag: &str) {
        if let Ok(history) = ToastNotificationManager::History() {
            let _ = history.RemoveGroupedTagWithId(&HSTRING::from(tag), &HSTRING::from(super::GROUP), &HSTRING::from(aumid));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str, kind: &str, task: &str, title: &str, body: &str, payload: Option<&str>) -> Pending {
        Pending {
            item: InboxItem {
                id: id.into(),
                kind: kind.into(),
                project_id: Some("p1".into()),
                task_id: Some(task.into()),
                run_id: Some(format!("r-{task}")),
                title: title.into(),
                body: body.into(),
                payload: payload.map(String::from),
                created_at: 0,
                resolved_at: None,
                resolution: None,
            },
            task: Some(format!("Tarea {task}")),
            project: Some("Tesis".into()),
        }
    }

    #[test]
    fn un_aviso_dice_quien_y_que() {
        let perm = item("i1", "permission", "a", "bash quiere ejecutar un comando que borra en masa:", "rm -rf build", Some(r#"{"dialogId":"d1"}"#));
        let t = compose(&[perm]).unwrap();
        assert_eq!(t.title, "«Tarea a» pide permiso");
        assert_eq!(t.body, "bash quiere ejecutar un comando que borra en masa: rm -rf build");
        assert_eq!(t.attribution.as_deref(), Some("Tesis"));

        // La pregunta con que terminó: su cuerpo ya lo dice todo; las opciones que guarda son para Inicio.
        let q = item("i2", "question", "b", "Tarea b", "Quedan dos. ¿Cuál contrato?", Some(r#"{"question":"¿Cuál contrato?","options":[]}"#));
        let t = compose(&[q]).unwrap();
        assert_eq!((t.title.as_str(), t.body.as_str()), ("«Tarea b» te pregunta algo", "Quedan dos. ¿Cuál contrato?"));
        let dq = item("i3", "question", "b", "¿Qué base uso?", "Opciones: nueva · vieja", Some(r#"{"dialogId":"d2"}"#));
        assert_eq!(compose(&[dq]).unwrap().body, "¿Qué base uso?\nOpciones: nueva · vieja");
        let f = item("i4", "failure", "c", "Tarea c", "Pi se cayó 4 veces en 120 s", None);
        assert_eq!(compose(&[f]).unwrap().title, "«Tarea c» falló");
    }

    #[test]
    fn un_subagente_callado_avisa() {
        let q = item("i9", "info", "a", "Tarea a", "«Revisar» lleva 10 min sin novedad.", Some(r#"{"quiet":"a1"}"#));
        assert!(notifies(&q.item));
        assert_eq!(compose(&[q]).unwrap().title, "«Tarea a» tiene un subagente callado");
        assert!(!notifies(&item("i8", "info", "a", "Tarea a", "Se detuvo 1 proceso en segundo plano", None).item), "los demás «info» esperan en Inicio");
    }

    #[test]
    fn varios_juntos_van_en_un_aviso() {
        let batch = vec![
            item("i1", "permission", "a", "x", "y", None),
            item("i2", "question", "b", "Tarea b", "¿?", None),
            item("i3", "failure", "c", "Tarea c", "error", None),
            item("i4", "failure", "d", "Tarea d", "error", None),
        ];
        let t = compose(&batch).unwrap();
        assert_eq!(t.title, "4 tareas te necesitan");
        assert_eq!(t.body, "«Tarea a» pide permiso\n«Tarea b» te pregunta algo\n«Tarea c» falló\n…y 1 más");
        assert_eq!(t.attribution.as_deref(), Some("Tesis"), "todos del mismo proyecto");
        let same = vec![item("i1", "permission", "a", "x", "y", None), item("i2", "permission", "a", "x", "z", None)];
        assert_eq!(compose(&same).unwrap().title, "«Tarea a» te necesita (2 avisos)");
        assert!(compose(&[]).is_none());
    }

    #[test]
    fn xml_escapado_y_clic_de_vuelta() {
        let t = ToastText { title: "«a & b» pide <permiso>".into(), body: "rm \"x\" 'y'".into(), attribution: Some("P&G".into()) };
        let x = toast_xml(&t, "inbox:i1,i2");
        assert!(x.contains("«a &amp; b» pide &lt;permiso&gt;") && x.contains("rm &quot;x&quot; &apos;y&apos;"));
        assert!(x.contains(r#"<text placement="attribution">P&amp;G</text>"#));
        assert_eq!(parse_launch("inbox:i1,i2"), vec!["i1", "i2"]);
        assert!(parse_launch("inbox:").is_empty() && parse_launch("otra cosa").is_empty());
    }
}
