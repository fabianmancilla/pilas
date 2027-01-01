# Plan de construcción: proyectos, tareas en paralelo, avance y rutinas

Estado: **aprobado para construir** (8 dic 2026). Qué se construye y por qué está en `docs/UX-PROYECTOS.md` (pantallas, flujos, reglas). Este documento dice **cómo** y **en qué orden**.

Decisiones del usuario (las tres recomendadas):
1. Pilas sigue viva en la **bandeja de Windows** al cerrar la ventana, con opción de arrancar con Windows.
2. Al abrir muestra **Inicio**.
3. **Un proceso de Pi por tarea en curso**: máximo 4 trabajando, 1 modelo local pesado, embeddings compartidos.

## 1. Mediciones (8 dic 2026)

Se pueden repetir con `bench/pool/`.

| Qué | Resultado | Consecuencia para el diseño |
|---|---|---|
| Arranque de un proceso Pi con las extensiones de Pilas | 1.3–2.1 s hasta responder; 4 a la vez, ~1.6 s cada uno | No hacen falta procesos precalentados: se arranca uno al ejecutar la tarea y se apaga cuando queda inactivo. |
| RAM por proceso | ~330 MB al arrancar → ~710 MB al cargar embeddings (Pi 350 + embeddings 320 + cua-driver 23) | 4 trabajando ≈ 2.8 GB; con embeddings compartidos ≈ 1.9 GB. |
| 4 procesos arrancando juntos | sin errores (memory.db con WAL + `busy_timeout`) | La memoria puede seguir compartida entre procesos. |
| Peticiones simultáneas a z.ai con tu plan | 4 a la vez: 0 reintentos (GLM-5.4 y GLM-5-turbo). 8 a la vez en GLM-5.4: 6 bien y **2 fallan con 429 código 1302 aun después de los reintentos de Pi** | Hace falta un **repartidor de turnos por modelo** entre todos los procesos (los subagentes cuentan). El límite es por modelo: repartir trabajo entre GLM-5.4, 5-turbo y 5.3-flash suma capacidad. |
| Sesión con ID fijo | `--session-dir` + `--session-id <id>` + `--name` funcionan en modo RPC; reabrir con el mismo ID recupera la conversación | Ejecución ↔ sesión de Pi, 1 a 1, sin buscar archivos. |
| Leer una conversación sin Pi | recorrer `parentId` desde la última entrada da la rama activa | Abrir tareas viejas es instantáneo y no ocupa RAM. |
| Copia aislada (`git worktree`) del repo de Pilas | crear 0.65 s, borrar 0.13 s, 1.1 MB | Barata. Lo caro es preparar dependencias: `node_modules` no viene en la copia. |
| Protecciones actuales | el candado de un modelo local (`LocalModels`) y el escritorio viven **dentro de un proceso** | Con varios procesos dejan de proteger: pasan a Rust **antes** de permitir más de 1. |

## 2. Arquitectura objetivo

```
React (src/)   Inicio · Proyecto · Tarea · Rutinas · Ajustes · Ctrl+K        (solo pinta)
  ▲ resúmenes de todo + eventos crudos solo de la tarea abierta
  │ invoke: proyectos, tareas, ejecuciones, bandeja, rutinas
Rust (src-tauri/src/)                                                        (dueño del estado)
  db.rs         ~/.pilas/pilas.db: proyectos, tareas, ejecuciones, avisos, rutinas, hitos
  model.rs      estados y transiciones (una función por máquina, con pruebas)
  pool.rs       procesos Pi: cola, límites, apagado por inactividad, recuperación
  runs.rs       eventos de Pi → estado de la ejecución, actividad, costo, diálogos
  broker.rs     turnos: modelo remoto (por modelo), modelo local (1), escritorio (1)   [F2]
  inbox.rs      "Necesita tu atención" + notificaciones de Windows
  sessions.rs   leer sesiones sin proceso; importar las existentes
  scheduler.rs  rutinas [F3]   ·   tray.rs  bandeja de Windows
  ▲ JSONL por stdin/stdout, un Job Object por proceso
N × node …/pi --mode rpc --session-dir … --session-id <ejecución> --name <tarea>
  cwd = carpeta del proyecto o su copia aislada; variables PILAS_*
  └─ extensiones actuales (memoria, retro, skills, guardián, escritorio, Claude Code)
1 × servicio de embeddings (Node, 127.0.0.1) ← memoria de todos los procesos         [F2]
```

Reglas:
1. **Rust es el dueño de la verdad.** Con la ventana cerrada no hay React: el estado de las ejecuciones, los avisos y las rutinas viven en Rust + SQLite. React solo pinta y pide cambios.
2. **Ejecución = sesión de Pi = como máximo un proceso.** El proceso es desechable (se apaga y se reanuda en ~2 s); la sesión no.
3. **Lo escaso se pide, no se asume.** Los turnos de modelo, el modelo local y el escritorio los reparte Rust.
4. **Las extensiones no se reescriben.** Reciben su contexto por variables de entorno (sección 5).
5. **Tokens.** El contexto de la tarea (título, "hecho cuando", objetivo del proyecto) viaja en su primer mensaje, no en el prompt del sistema. Meta: prompt base ≤ 6.1K (hoy 5863).
6. **Nunca una versión rota.** El chat actual pasa a ser "una tarea en General" y sigue funcionando mientras se construye el resto.

## 3. Modelo de datos (`~/.pilas/pilas.db`)

SQLite con WAL, migraciones numeradas (`PRAGMA user_version`) y respaldo con `VACUUM INTO` en `~/.pilas/backups/`: uno diario y otro antes de cada migración (7 de cada uno). Un solo escritor: Rust.

```sql
-- F1
CREATE TABLE projects (
  id TEXT PRIMARY KEY,                    -- 'general' existe siempre
  name TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',          -- objetivo en una o dos frases
  folder TEXT NOT NULL,                   -- la del usuario o ~/Pilas/<Nombre>
  default_model TEXT,
  permission_mode TEXT,                   -- seguro | estricto | auto (NULL = global)
  position REAL NOT NULL,
  created_at INTEGER NOT NULL,
  archived_at INTEGER
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  done_when TEXT NOT NULL DEFAULT '',     -- "hecho cuando…"
  status TEXT NOT NULL,                   -- backlog | next | doing | review | done | archived
  position REAL NOT NULL,
  due_date TEXT,
  today INTEGER NOT NULL DEFAULT 0,       -- "para hoy"
  source TEXT NOT NULL DEFAULT 'manual',  -- manual | quick | routine | plan | import
  milestone_id TEXT,                      -- F4
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  done_at INTEGER
);
CREATE TABLE runs (
  id TEXT PRIMARY KEY,                    -- también es el --session-id de Pi
  task_id TEXT NOT NULL REFERENCES tasks(id),
  attempt INTEGER NOT NULL,
  state TEXT NOT NULL,                    -- sección 4
  model TEXT,
  permission_mode TEXT,
  session_file TEXT,
  cwd TEXT NOT NULL,
  worktree TEXT, base_branch TEXT,        -- F2
  activity TEXT,                          -- "editando policy.ts"
  plan_json TEXT,                         -- F2
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  summary TEXT, error TEXT,
  origin TEXT NOT NULL DEFAULT 'user',    -- user | routine
  routine_id TEXT,
  unattended INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER
);
CREATE TABLE inbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                     -- permission | question | review | failure | routine | info
  project_id TEXT, task_id TEXT, run_id TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  payload TEXT,                           -- JSON: opciones del diálogo, archivos, etc.
  created_at INTEGER NOT NULL, resolved_at INTEGER, resolution TEXT
);
CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- F3
CREATE TABLE routines (
  id TEXT PRIMARY KEY,
  project_id TEXT,                        -- NULL = global
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  schedule TEXT NOT NULL,                 -- cron de 5 campos, hora local
  enabled INTEGER NOT NULL DEFAULT 1,
  permission TEXT NOT NULL DEFAULT 'look',-- look (solo mirar) | safe
  output TEXT NOT NULL DEFAULT 'inbox',   -- inbox | inbox+file
  missed TEXT NOT NULL DEFAULT 'once',    -- once (una vez al abrir) | skip
  model TEXT,
  last_run_at INTEGER, next_run_at INTEGER
);

-- F4
CREATE TABLE milestones (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  horizon TEXT NOT NULL,                  -- now | next | later
  confidence TEXT, target_date TEXT,
  position REAL NOT NULL,
  done_at INTEGER
);
```

| Qué | Dónde |
|---|---|
| Proyecto sin carpeta propia | `~/Pilas/<Nombre>/` (visible en el Explorador, fuera de OneDrive) |
| General | `~/Pilas/General/` |
| Sesiones nuevas | `~/.pilas/agent/sessions/<id-proyecto>/` (`--session-dir`); las viejas se quedan donde están |
| Cola de cambios por archivo [F2] | diario `changes` en pilas.db; copias de antes y de después en `~/.pilas/cambios/<xx>/<sha256>.gz` (30 días) |

## 4. Máquinas de estado (explícitas, en `model.rs`)

### Tarea: la decides tú

| De → a | Quién | Cuándo |
|---|---|---|
| backlog ⇄ next; cualquiera → archived | tú | mover o archivar |
| backlog/next → doing | sistema | al ejecutarla |
| doing → review | sistema | la ejecución terminó su turno sin error |
| review → done | tú | *Aceptar* (los cambios ya están en la carpeta: no hay nada que integrar) |
| review → doing | tú | *Pedir cambios* (misma conversación) u *Otro intento* (ejecución nueva) |
| review → next | tú | *Descartar* (F2.7: pregunta si deshacer los cambios en archivos de los intentos o conservarlos) |
| backlog/next → done | tú | tareas sin agente ("Llamar al hotel"): palomita |
| done → review o doing | tú | *Deshacer* después de «Cerrar» (F5.2; solo si su último intento quedó cerrado al aceptarla): a revisión si estaba entregada; en curso si había fallado o la detuviste |

### Ejecución: la informa el sistema

| Estado | Significa | Puede pasar a |
|---|---|---|
| `queued` | sin lugar en el pool | `starting` |
| `starting` | arranca o reanuda el proceso | `working`, `failed` |
| `working` | turno en curso | `waiting`, `needs_you`, `review`, `failed`, `stopped` |
| `waiting` | turno en pausa esperando un turno de modelo, el modelo local o el escritorio [F2] | `working`, `stopped` |
| `needs_you` | hay un diálogo pendiente (permiso o pregunta) | `working`, `stopped` |
| `review` | terminó el turno y espera tu revisión (el proceso puede estar apagado) | `starting`/`working` (pedir cambios), `closed` |
| `failed` | error del proveedor tras reintentos, o 3 caídas en 2 min | `starting` (reintentar), `closed` |
| `stopped` | la detuviste | `starting` (continuar), `closed` |
| `closed` | la tarea se aceptó o se descartó | como estaba: `review`, `failed` o `stopped` (*Deshacer* de «Cerrar», solo el último intento; F5.2). Lo guarda `runs.closed_from` (migración 12); lo cerrado antes de ella vuelve a `review`. La misma migración guarda en `runs.unread` lo que nadie había leído si Pilas se cierra |

La vida del proceso va aparte: `vivo` / `apagado`. Solo se apaga uno en `review`, `failed` o `stopped`, sin diálogos pendientes y tras 10 min sin uso. Una caída se recupera con el mismo `--session-id`; es lo que hoy hace `App.tsx`, ahora en Rust.

### Aviso de "Necesita tu atención"

`abierto → resuelto` (respondido, aceptado o archivado), o `caducado` si era un diálogo y su proceso murió; al reanudar, Pi vuelve a preguntar. Desde F5.2, quitarlo con × se deshace (`resuelto → abierto`, sin volver a avisar en Windows) y resolverlo avisa a la ventana (`inbox_changed`) para que la tarjeta se cierre en todas las vistas. Generan aviso: permiso, pregunta (el turno terminó con "?"), revisión, falla y resultado de rutina.

## 5. Contratos

### Comandos Tauri (F1)

| Comando | Qué hace |
|---|---|
| `projects_list` · `project_create` · `project_update` · `project_archive` | proyectos |
| `tasks_list(filtro)` · `task_create` · `task_update` · `task_move(estado, posición)` | tareas |
| `run_start(tarea, {mensaje, modelo?, permisos?})` | crea la ejecución y la pone en cola |
| `run_prompt(ejecución, mensaje, modo)` | `prompt` / `steer` / `follow_up`; reanuda el proceso si estaba apagado |
| `run_rpc(ejecución, comando)` | paso directo a Pi (`get_messages`, `set_model`, …) |
| `run_dialog_reply` · `run_stop` | diálogos y detener |
| `run_attach` · `run_detach` | eventos crudos solo de la tarea abierta |
| `session_read(ruta)` | conversación sin proceso |
| `inbox_list` · `inbox_resolve` · `search(texto)` | bandeja y Ctrl+K |
| `inbox_reopen` · `run_reopen` | *Deshacer*: la × de Inicio y «Cerrar» (F5.2) |
| `project_create(nombre, objetivo?, carpeta?, parent?)` · `project_folder_for(nombre, parent?)` · `project_discard(id, removeFolder)` · `project_update {folder}` | «Nuevo proyecto» (F5): en una carpeta que ya tienes o en una nueva dentro de `parent` (o `~/Pilas`; « 2» si ya hay una con algo adentro), la carpeta que se haría mientras escribes, deshacer un proyecto que aún no tiene nada (y su carpeta, si Pilas la hizo y sigue vacía) y cambiar la carpeta (las ejecuciones conservan su `cwd`; las notas del proyecto se van con él) |
| `folders_suggested` · `folders_list(ruta?)` · `folder_info(ruta)` | carpetas: dónde trabajaste hace poco, explorar el equipo (`~` = tu carpeta; sin ruta = «Este equipo») y qué es una carpeta (repositorio y rama, de qué proyecto es, si la hizo Pilas) |

### Eventos (un solo canal, `app_subscribe`)

| Evento | Cuándo |
|---|---|
| `run_event {runId, data}` | evento crudo de Pi, solo de ejecuciones adjuntas |
| `run_changed {resumen}` | estado, actividad o costo; máximo 2 por segundo por ejecución |
| `task_changed` · `project_changed` · `inbox_changed` | cambios en la base |
| `pool_changed` | trabajando / en cola / apagadas / esperando turno |
| `folder_dropped {folders, files}` | soltaste algo del Explorador sobre la ventana (rutas de WebView2, `folders.rs`) |

### Variables de entorno por proceso

| Variable | La lee | Para qué |
|---|---|---|
| `PILAS_RUN_ID` · `PILAS_TASK_ID` · `PILAS_PROJECT_ID` | extensiones | etiquetar widgets y diálogos |
| `PILAS_PROJECT_ROOT` | `lib/project.ts` | la misma memoria y skills del proyecto aunque se trabaje en una copia |
| `PILAS_PERMISSIONS` (ya existe) | `guard-runtime.ts` | modo de permisos por ejecución |
| `PILAS_ASK_TIMEOUT_MS` [F2] | `permissions.ts` | más espera cuando la tarea corre en segundo plano |
| `PILAS_RETRO_CATCHUP=0` (ya existe; el pool lo pondrá en F2) | `retro.ts` | la retro la dispara Rust al terminar cada ejecución; las pruebas con Pi real lo usan para no tocar la memoria |
| `PILAS_EMBED_URL` · `PILAS_EMBED_TOKEN` [F2] | `embedder.ts` | servicio de embeddings compartido |
| `PILAS_UNATTENDED=1` [F3] | `permissions.ts` | rutinas: negar y dejar el permiso pendiente |
| `PILAS_DESKTOP=0` (ya existe) | `desktop.ts` | rutinas sin escritorio |

### Canal de turnos [F2]

Las extensiones ya hablan con la UI por `extension_ui_request`. Para pedir un turno, el guardián abre un diálogo especial (`input` titulado `pilas:turno` con `{lease, resource, who}`) que **Rust responde con `ok` cuando hay lugar**; nunca llega a la pantalla. El turno se suelta con el widget `pilas:turno` (`{release, why}`), y si el proceso muere, Rust libera todos sus turnos.

- Se pide en el hook `context`, antes de cada llamada al modelo, y se suelta en `message_end` del asistente (también cubre error y abortado), `agent_end` o `session_shutdown`.
- Los subagentes lo piden a través de la sesión principal, como ya hacen con los permisos.
- Al diálogo se le pasa `ctx.signal`: abortar corta la espera. Pi no avisa al cliente de un diálogo cancelado, así que el guardián manda «abandonado» para que Rust lo saque de la fila. Con el signal ya abortado no se pide nada.
- Solo se pide si el pool lo indica (`PILAS_TURNS=1`). Sin él (smoke, bench), el guardián no espera a nadie.
- ✅ Validado en F2.0 (`bench/turnos/`): 0.3–1.3 ms por llamada; subagentes en paralelo sin bloqueos mutuos; abortar, error 429 con reintentos y concesión tardía sin turnos colgados. El plan B (tubería con nombre) no hace falta.

## 6. Fases

Tamaño relativo: S chica, M mediana, L grande.

### Fase 1: proyectos y tareas (una ejecución a la vez)

Nace con la forma final (un proceso por ejecución, eventos con `runId`, estado en Rust), con límite 1. Si una tarea corre y ejecutas otra, la segunda queda *En cola* a la vista.

| ID | Tarea | Tamaño | Depende |
|---|---|---|---|
| F1.1 ✅ | `db.rs`: pilas.db, migraciones, respaldo diario, proyecto General | M | — |
| F1.2 ✅ | `model.rs`: transiciones de Tarea y Ejecución (una función cada una) + pruebas de tabla | S | F1.1 |
| F1.3 ✅ | `pool.rs` (sale de `pi.rs`): proceso por ejecución con `--session-dir`/`--session-id`/`--name`, variables `PILAS_*`, Job Object por proceso, cola (límite 1), apagado por inactividad, recuperación tras caída | L | F1.1 |
| F1.4 ✅ | `runs.rs`: eventos → estado, actividad ("editando policy.ts", "corriendo npm test"), costo (`get_session_stats` al terminar el turno), diálogos → avisos | M | F1.3 |
| F1.5 ✅ | `sessions.rs`: leer sin proceso + importar las sesiones existentes (proyecto por carpeta, como tareas *Hechas*; las de subagentes no) | M | F1.1 |
| F1.6 ✅ | Estructura de la UI: barra lateral con puntos vivos, navegación, un store por ejecución con `useSyncExternalStore` (solo la tarea abierta se repinta con cada token) | M | F1.4 |
| F1.7 ✅ | Proyecto › Tareas: lista agrupada y tablero; crear y editar en línea, mover, "hecho cuando", fecha y "para hoy" | M | F1.6 |
| F1.8 ✅ | Tarea: el chat actual + encabezado (estado, hecho cuando, modelo, permisos) + panel Trabajos + *Aceptar / Pedir cambios / Descartar* | M | F1.6 |
| F1.9 ✅ | Inicio: Necesita tu atención · En curso · Hoy · Recientes | M | F1.4 |
| F1.10 ✅ | Ctrl+K: *Hazlo ahora* / *Al backlog* con proyecto sugerido; ir a… | S | F1.7 |
| F1.11 ✅ | Bandeja de Windows (cerrar = ocultar; *Abrir* / *Salir*) + una sola instancia | S | F1.3 |
| F1.12 ✅ | Título automático de tareas rápidas con el modelo barato (0 tokens en el prompt) | S | F1.4 |
| F1.13 ✅ | Paneles a su lugar: memoria, skills y retro → Proyecto › Notas y skills (globales en Ajustes); permisos y modelo → encabezado de la tarea, con valor por proyecto | S | F1.8 |
| F1.14 ✅ | Verificación + README + skill + commit | S | todo |

Puntos de control:
- **A** (F1.1–F1.2): `cargo test` en verde. ✅ 8 dic: 21 pruebas (`cargo test --lib` en `src-tauri`); comandos `projects_*`/`tasks_*`/`task_move` registrados; cliente TS en `src/work/api.ts`.
- **B** (F1.3–F1.5): el chat de hoy funciona encima del pool como "una tarea en General"; smoke y recuperación tras caída. ✅ 8 dic (falta solo la conversación de prueba en la ventana):
  - `cargo test --lib`: 34 pruebas. Con Pi real, `cargo test --lib -- --ignored pool_con_pi_real --nocapture` (~40 s, ~$0.015, glm-5-turbo, carpetas temporales): revisión con resumen y costo; cola con límite 1 (C espera a B); apagado por inactividad y reanudación con la misma sesión (recuerda el turno anterior); permisos cambiados con el proceso apagado que valen al reanudar; proceso matado a mitad de turno → relanzado una vez y terminado; detener a mitad de turno; un `rpc` despierta un proceso apagado sin cambiar el estado.
  - Importación real (ensayo antes en una copia, `ensayo_importacion_real`): 23 sesiones → 13 tareas hechas (8 General, 5 en el proyecto nuevo *Pilas* = `~/dev/pilas`), 10 de subagentes omitidas; idempotente.
  - La app abre sin lanzar Pi (antes arrancaba un proceso al abrir); el catálogo de modelos sale de `pi --list-models` (~3 s, en memoria).
  - Smoke: 5863 tokens de entrada sin skills (igual que antes); 6151 con los 2 skills que escribió Pilas (`SMOKE_ARGS=--no-skills` para medir sin ellos).
  - Comandos agregados además de §5: `task_quick_start` (tarea + ejecución en un paso; proyecto por carpeta), `run_set_options` (modelo/permisos; ya o al reanudar), `run_accept` · `run_discard` · `run_new_attempt`, `models_list`, `sessions_import`, `settings_get/set` y `chat_boot` (temporal: el chat reabre su última tarea; se va en el punto C).
- **C** (F1.6–F1.10): navegación completa en la app. ✅ 8 dic, probado en una instancia aislada (copia de pilas.db, proyectos y sesiones aparte) manejada por CDP (`scripts/ui/`), con glm-5-turbo:
  - Inicio: avisos agrupados por proyecto; un permiso (modo estricto, `echo hola-pilas`) se respondió desde Inicio con «Permitir una vez» y la tarea terminó; «Aceptar» desde Inicio; En curso con actividad en vivo y punto vivo en la barra.
  - Proyecto: crear (sin carpeta → `~/Pilas/<Nombre>`), alta rápida (Enter backlog, Ctrl+Enter siguiente), mover con menú, ☀ → aparece en Hoy, tablero: arrastrar entre columnas y reordenar; soltar en En curso no hace nada.
  - Tarea: ▶ Ejecutar con «hecho cuando» (el primer mensaje lleva proyecto + objetivo, tarea y «hecho cuando»), Pedir cambios (misma conversación), Otro intento (conversación nueva; los intentos se ven en solo lectura), Descartar (→ Siguiente), continuar una conversación cerrada (intento 3 sobre la sesión del 2: recuerda), Aceptar.
  - Ctrl+K: proyecto sugerido por el texto («…en Oaxaca…» → Viaje Oaxaca), Hazlo ahora abre la tarea trabajando, Al backlog.
  - 900×560 (mínimo): Inicio en una columna, tablero con desplazamiento horizontal, Tarea sin panel lateral.
  - Rust: `runs_open`, `task_run` (contexto en el primer mensaje; continuar la última conversación), `run_new_attempt` con contexto, `task_move` cierra las ejecuciones terminadas al cambiar de columna (a Hecha = aceptar; a Siguiente = descartar), `TaskFilter.recent`, `project_open_folder`, `PILAS_SESSIONS_DIR`; `chat_boot` (temporal de B) se fue. 35 pruebas + `pool_con_pi_real` (ahora también «otro intento» emite el cierre del anterior).
- **D** (F1.11–F1.14): bandeja, títulos, paneles y verificación. ✅ 8 dic, en una instancia aislada (`scripts/ui/lanzar-prueba.mjs`, ahora con carpeta del agente propia y marcada PRUEBA):
  - Bandeja: cerrar con la X oculta la ventana y la tarea sigue (node 1, cua-driver 1). Abrir Pilas otra vez muestra la misma ventana (una sola instancia; las de prueba tienen identificador propio). *Salir* con trabajo activo pregunta antes. «Salir y detener» no deja `node`, `cua-driver` ni WebView2. Al volver a abrir, la ejecución queda *detenida* con el aviso «Se interrumpió porque Pilas se cerró», que dice si lo que no leyó está en su caja.
  - Títulos: Ctrl+K con un texto largo dio «Crear archivo hoteles.md con tres hoteles». Lo pone el modelo barato fuera del agente (0 tokens en el prompt); la tarea arranca al instante con un título provisional.
  - Notas y skills / Ajustes: se leen del disco sin proceso de Pi (`knowledge.rs`):
    - memoria del proyecto y global, y el núcleo;
    - skills: borrar con respaldo y aplicar borradores de la retro con las reglas de `skills-store.ts` (vía `engine/helpers/skills.ts`);
    - retrospectivas por tarea;
    - modelo y permisos por proyecto en su encabezado; la ejecución los hereda (prueba `la_ejecucion_hereda_modelo_y_permisos_del_proyecto`).
    
    La tarea solo muestra lo recordado en el último turno.
  - Corregido al verificar:
    - los permisos del encabezado de una tarea cambiaban el modo global; ahora usan `--sesion`, probado en `pool_con_pi_real`;
    - `npm run smoke` no terminaba;
    - «Salir de Pilas» quedaba al fondo de Ajustes.
  - Pruebas: 44 + `pool_con_pi_real` (52 s, $0.015); policy (47 casos), guard y skills OK; build OK.

Hecho cuando (verificado el 8 dic):
1. Pilas abre en Inicio en menos de 1 s sin arrancar ningún proceso de Pi. ✅ 684 ms hasta el contenido de Inicio (build de desarrollo: 464 ms del proceso a la WebView y 220 ms al mayor pintado); sus únicos hijos son WebView2 y conhost.
2. Un proyecto sin carpeta ("Viaje Oaxaca") crea `~/Pilas/Viaje Oaxaca/`, y lo que produce la tarea queda ahí. ✅ La tarea escribió `hoteles.md` en esa carpeta.
3. Ejecutar → *En curso* (en Inicio y en la barra) → al terminar, *Revisión* con resumen → *Aceptar* → *Hecha*. ✅ (punto C)
4. *Pedir cambios* sigue la misma conversación aunque el proceso se haya apagado. ✅ (`pool_con_pi_real` paso 3 y UI en el punto C)
5. Cerrar la ventana no detiene la tarea; *Salir* desde la bandeja no deja `node` ni `cua-driver` vivos. ✅ (punto D). El menú de la bandeja no se probó con un clic real, pero usa las mismas funciones que `pilas --salir`.
6. Las sesiones de antes aparecen como tareas hechas en su proyecto; las de subagentes no. ✅ (punto B: 13 tareas hechas, 10 sesiones de subagentes omitidas)
7. Prompt base sin cambio (±50 tokens). ✅ 5863 → 5863 (`--no-skills`, input + cacheRead).

### Fase 2: varias a la vez

| ID | Tarea | Tamaño |
|---|---|---|
| F2.0 ✅ | Prueba técnica del canal de turnos (sesión principal y subagente) y su latencia | S |
| F2.1 ✅ | `broker.rs` + guardián: turnos por modelo (GLM-5.4: 5 de inicio, ajustable), 1 modelo local para todos los procesos, 1 dueño del escritorio; liberación si el proceso muere; "esperando turno de GLM-5.4 (2 en fila)"; reintentos de Pi más largos para el 1302 | L |
| F2.2 ✅ | Pool a 4 trabajando, cola con prioridad (tú antes que las rutinas), límite opcional por proyecto | S |
| F2.3 ✅ | Servicio de embeddings compartido (Node en 127.0.0.1 con token; lo arranca y lo mata Rust); `embedder.ts` como cliente, con respaldo local | M |
| F2.4 ✅ | Retro al terminar cada ejecución, una a la vez y disparada por Rust (sin duplicados); el episodio entra al Historial del proyecto | S |
| F2.5 ✅ | Bandeja unificada: permisos y preguntas de todos los procesos, con su tarea y respuesta ahí mismo; notificación de Windows solo para pregunta, permiso y falla | M |
| F2.6 ✅ | Cola de cambios por archivo, **sin copias aisladas** (decisión del 8 dic: casi nunca se cambian los mismos archivos a la vez, pero por si acaso): varias tareas del mismo repositorio trabajan a la vez; `edit`/`write` toman el turno de su archivo solo mientras escriben; nadie pisa una versión que no vio (si la cambió otra tarea, primero la lee y conserva sus cambios); git no descarta cambios sin aceptar de otra tarea; diario + copias de cada cambio; la tarea muestra sus archivos y quién más los tocó | M |
| F2.7 ✅ | Revisión completa: Resultados (diff por archivo desde el diario de cambios y sus copias, archivos nuevos, capturas) y *Otro intento* con otro modelo o con Claude Code (sin copias aisladas: deshacer antes los cambios del intento anterior con el diario, o seguir encima) | M |
| F2.8 ✅ | Herramienta `task_plan` → panel Plan y "paso actual" en Inicio (meta ≤ +150 tokens, medido) | S |
| F2.9 ✅ | Selección múltiple → *Ejecutar en paralelo*; "Mientras no estabas"; costo por tarea y por proyecto; chat virtualizado | M |
| F2.10 ✅ | Escrituras concurrentes que faltan: `.usage.json` de skills atómico; reclamo de retro (tabla `retro_claims` en la memoria) | S |

Puntos de control (cada uno deja la app funcionando y con commit):
- **E** ✅ (F2.0–F2.2): turnos y pool a 4. Criterios 1, 5 y 6.
  - F2.0 ✅ 8 dic: el canal de turnos funciona sobre los diálogos RPC (ver `bench/turnos/README.md`).
  - F2.1 ✅ 8 dic (`6be75f3`): `broker.rs` + `engine/lib/turns.ts`; Pi con 5 reintentos si `settings.json` no trae `retry`.
  - F2.2 ✅ 8 dic: `admission.rs` (decisión pura): 4 a la vez (Ajustes, `pool.max_active`, 1 a 8), *a la vez* por proyecto (`projects.max_parallel`, migración 2; vacío = automático: una por repositorio git hasta F2.6), una con modelo local, tus tareas antes que las rutinas, lo bloqueado no tapa a lo demás. La que espera dice por qué (`run.activity`) en Tarea, Inicio y Proyecto; cambiar el límite de un proyecto recalcula la cola. Probado en la UI (instancia aislada): Ajustes guarda el límite y el proyecto «de una en una» dejó la segunda tarea en cola con su razón hasta que terminó la primera.
  - Punto E ✅ 8 dic: criterios 1, 5 y 6 verificados (abajo).
- **F** ✅ 8 dic (F2.3–F2.5, F2.10): embeddings compartidos, retro disparada por Rust, bandeja unificada con notificaciones, escrituras concurrentes. Criterios 3 y 4 verificados.
  - F2.3 ✅ 8 dic: `engine/services/embed.ts` (un solo EmbeddingGemma en 127.0.0.1, puerto fijo de por vida y token de 128 bits; `GET /health`, `POST /embed`; termina al cerrarse su stdin) y `src-tauri/src/embed.rs` (lo arranca el primer proceso que usa la memoria, Job Object, se apaga tras 10 min sin procesos o al salir; si se cae vuelve en el mismo puerto; 3 caídas en 2 min → cada proceso carga el suyo). `embedder.ts` es cliente con respaldo local si el servicio no responde. Medido con `bench/pool/procesos.mjs 4 20000 [--compartido]`: cada proceso de Pi pasó de ~715 MB a ~177 MB (ya no importa transformers.js ni ONNX) + 644 MB del servicio: **4 tareas, de 2860 MB a 1353 MB**. Pruebas: `engine/scripts/embed-test.ts` y `embeddings_compartidos`.
  - F2.4 ✅ 8 dic: `src-tauri/src/retro.rs` (cola de una a la vez y sin sesiones repetidas; se dispara cuando se apaga el proceso de una ejecución que ya no trabaja: aceptada, descartada, detenida, fallida o en revisión tras 10 min sin uso; al abrir Pilas pone al día las últimas 10 de 7 días; eventos `retroChanged`) → `engine/helpers/retro.ts` (fuera del agente, modelo barato con cuenta o el de la ejecución, embeddings del servicio) → `engine/lib/retro-core.ts` (la misma lógica que usa la extensión con `/pilas-retro` y la puesta al día de Pi en una terminal). Los procesos del pool llevan `PILAS_RETRO_CATCHUP=0`. Proyecto › **Historial** (episodios por día con su tarea y lo que aprendió) y el botón *retrospectiva* de la Tarea (cola de Rust, también con el proceso apagado). Pruebas: `retro_al_terminar` y `engine/scripts/retro-test.ts`.
  - F2.5 ✅ 8 dic: `src-tauri/src/inbox.rs`. Avisos de Windows nativos (WinRT con el crate `windows` que ya trae Tauri, no `tauri-plugin-notification`: en escritorio no avisa del clic) **solo** para pregunta, permiso y falla; los que llegan en 1.5 s van en uno («2 tareas te necesitan»); con la ventana al frente no hay aviso de Windows: Rust manda `notice` y lo dice la ventana (aviso con *Ver en Inicio*), salvo que ya estés en Inicio o en esa tarea. Clic en el aviso → Inicio con ese aviso marcado (`attentionRequested`); abrir Pilas desde la bandeja después de un aviso también lleva a Inicio; al responderlo (o caducar) el aviso se quita del centro de notificaciones. Nombre e ícono: `HKCU\Software\Classes\AppUserModelId\com.fabia.pilas` (+ `~/.pilas/pilas-avisos.png`). Inicio responde ahí mismo permisos, preguntas con opciones o con texto (diálogos `input`/`editor`) y las preguntas con que termina un turno (siguen la misma conversación). Ajustes › Pilas › *Avisos de Windows* (apagar, *Probar*). Probado en la instancia de prueba: ventana al frente → aviso en la app → Inicio → *Permitir una vez* → la tarea escribe; ventana oculta → 1 aviso de Windows para 2 permisos, ninguno en la app; abrir de nuevo → Inicio; responder → los avisos de Windows se retiran; pregunta al final del turno respondida desde Inicio. Sin probar: el clic físico en el aviso de Windows (necesita una mano).
  - F2.10 ✅ 8 dic: `engine/lib/json-file.ts` (candado entre procesos con O_EXCL + escritura atómica) para `skills/.usage.json`: con 6 procesos a la vez la versión anterior contó 17 de 360 usos y un lector lo vio a medias 25 veces; ahora 360 de 360 y 0 (`engine/scripts/usage-concurrency-test.ts`). Reclamo de la retrospectiva por sesión en `memory.db` (`retro_claims`, caduca a los 15 min): la cola de Rust, `/pilas-retro` y la puesta al día de Pi en una terminal nunca revisan la misma sesión a la vez. Además, un proceso ve con su vector las notas que guardó otro (antes solo las encontraba por palabras hasta reiniciar).
- **G** (F2.6–F2.7): cola de cambios por archivo; revisión completa. Criterio 2.
  - F2.6 ✅ 8 dic: `broker.rs` (`Resource::File`), `changes.rs` (diario, migración 3), `engine/guard/files.ts` (edit/write con `operations` propias), `policy.ts` (`discardTargets`, `git stash`), Tarea › archivos cambiados. La regla «una por repositorio» de F2.2 se quitó. Arreglos que salieron al probar varios procesos de verdad: la memoria (`memory.db`) respondía «database is locked» al arrancar varios Pi a la vez y Pi moría (código 1); un Pi que moría al arrancar dejaba la tarea fallida sin reintento (y la recuperación mandaba el mensaje de «te interrumpieron» en vez del original); el error no decía el código ni el stderr; `settings.json` se reescribía sin candado ni de forma atómica.
  - F2.7 ✅ 8 dic: `review.rs` (diferencias con `similar`; aplicar/deshacer como `patch` con fuzz ≤ 2 que nunca deja un bloque sin una línea propia del cambio, o sin un vecino de cada lado si solo agrega o quita, y sin contexto solo justo donde estaba), `changes.rs` (tramos por intento: si otro cambió el archivo entre dos cambios suyos, son dos tramos; estado de hoy: aplicado / deshecho / en parte / cambió después / sin copia; `revert_file` escribe, guarda copias y anota `undo`/`redo` en el diario sin contarlo como trabajo del intento), `pool.rs` (`revert_changes` espera el turno del archivo; `revert_task`, `keep_attempt`, `task_is_clean`), migración 4 (`runs.via`, `runs.from_scratch`), comandos `run_file_review`, `run_revert`, `run_keep_attempt`, `run_discard {undo}`, `run_new_attempt {undoPrevious, run.via}`. UI: pestañas Conversación · Resultados (abre en Resultados si la tarea está en revisión y cambió archivos), diálogos de Otro intento y Descartar. Claude Code: hooks PreToolUse/PostToolUse por `--settings` → `engine/guard/claude-hook.mjs` → servidor local de `claude-code.ts` (127.0.0.1 con token) que toma el turno del archivo y anota el cambio; probado con el Claude Code de verdad (2.1.333: llegan `tool_input.file_path` absoluto y `tool_use_id`).
- **H** ✅ 8 dic (F2.8–F2.9): plan y paso actual, ejecutar en paralelo, costos, chat virtualizado. Criterio 7. Con esto, **la Fase 2 está completa** (criterios 1–7 ✅).
  - F2.8 ✅ 8 dic: `engine/extensions/plan.ts` (`task_plan {steps, done}`; la lista completa cada vez; el modelo recibe solo «ok: paso 2 de 5») → `runs.rs` lo lee en `tool_execution_start` (`plan_of`, igual que `normalizePlan`: ≤ 12 pasos de ≤ 120 caracteres) → `runs.plan_json` → panel **Plan** de la Tarea (✓ hecho, ◐ en curso, ○ pendiente) y «2/5 paso · lo que hace» en Inicio › En curso y en Proyecto (lista y tablero). Costo: **+128 tokens** (5597 → 5725, `--no-skills`, input + cacheRead): la declaración y una línea de guía en el system prompt. Sin la guía, glm-5-turbo no lo usó en una tarea de 5 pasos; con ella, publicó 3 pasos y los fue marcando (5.6 s, 13.9 s, 17.9 s). Prueba: `plan_en_la_ejecucion` (modelo falso).
  - F2.9 (1/4) ✅ 8 dic, **costos**: Pi reporta la conversación entera, así que un intento que continúa otra contaba dos veces lo anterior. Migración 5: `cost_base`/`tokens_*_base` (lo que ya llevaba la conversación; el pool lo mide con `get_session_stats` en el primer arranque; las ejecuciones viejas toman lo de la anterior con el mismo archivo) y `extra_cost` (Claude Code por `details.costUsd`; subagentes por lo que sube `totalCostUsd` del puente). Costo propio = `cost − cost_base + extra_cost`. Se ve en la Tarea («↑22.7k ↓211 · $0.007 · tarea $0.028», con desglose al pasar el mouse), en el Proyecto («$0.087 este mes») y en **Ajustes › Gasto** (por proyecto: mes y total). Con GLM real: el 2.º intento tuvo base $0.02142 = costo del 1.º. Pruebas: `costo_propio_al_migrar_y_por_proyecto`, `costo_de_claude_code_y_subagentes`, `costo_de_un_intento_que_continua` (Pi real; el modelo falso ahora reporta `usage` y tiene precio).
  - F2.9 (2/4) ✅ 8 dic, **«Mientras no estabas»**: si te fuiste ≥ 5 min (la ventana perdió el foco o se ocultó en la bandeja; lo decide Rust con los eventos de la ventana, `presence.rs`, ver corrección abajo), al volver Rust (`away_summary`) dice lo que terminó (en revisión o con falla), lo que espera respuesta y lo que costó → franja en Inicio («Mientras no estabas (2 h): 10 listas para revisar · $0.11», con las tareas al pasar el mouse) y, si vuelves en otra vista, un aviso con «Ver en Inicio». Prueba: `mientras_no_estabas` + UI por CDP (franja, aviso, «Entendido», volver enseguida no muestra nada).
  - F2.9 (3/4) ✅ 8 dic, **ejecutar en paralelo**: en Proyecto › Tareas (lista) cada fila tiene casilla (aparece al pasar el mouse; con algo seleccionado, en todas); «x» o espacio en la fila enfocada, Mayús para un rango, Ctrl/Mayús+clic con selección activa, Esc la quita. Barra fija abajo: «3 seleccionadas · ▶ Ejecutar en paralelo · Mover a… · ☀ Para hoy · Quitar selección». Ejecuta solo las que pueden (Backlog/Siguiente sin ejecución abierta; el botón dice cuántas y por qué no las demás), sin abrirlas (`attach: false`), y avisa «3 tareas trabajando en paralelo · Ver en Inicio» (o «N trabajando y M en cola»). Con GLM real: 3 fichas arrancaron juntas (38:20) y terminaron en revisión en 61–101 s, cada fila con lo que hacía. El tablero no tiene selección (se arrastra).
  - F2.9 (4/4) ✅ 8 dic, **chat virtualizado** (sin dependencias nuevas): `ChatWindow` (components/chat.tsx) monta solo los últimos 120 elementos y «Mostrar 200 mensajes anteriores · N sin mostrar» agrega más sin mover lo que lees (medido: −1 px); al abrir otra conversación vuelve a las últimas y baja al final. `ChatItem` y `ToolCard` con `memo` (mientras el asistente escribe solo cambia el último objeto). Tarea › Trabajos muestra las 40 herramientas más recientes. Medido con `bench/chat/largo.js` (la conversación de una tarea repetida, ids únicos; 200 fragmentos de texto): con **1100 mensajes**, abrir **584 → 85 ms** y cada fragmento **71 → 8 ms** (p50; máx. 120 → 20 ms), DOM de 9624 a 1309 nodos; con 110 mensajes, 10 → 7 ms. Ahora el costo ya no crece con el historial. Se probó y se descartó `content-visibility: auto`: bajaba el fragmento a ~3 ms, pero sus alturas estimadas movían el final y el autoscroll dejaba de seguir al asistente. También se quitó un render de cientos de mensajes al cambiar de conversación (la ventana se ajusta en el mismo render, no en un efecto).
  - Correcciones de F2.9 (8 dic, tras revisarla):
    - **«Mientras no estabas» no salía con Pilas en la bandeja**: se decidía con el foco y la visibilidad de la página, y en WebView2 siguen en `hasFocus=true`/`visible` con la ventana oculta (medido). Ahora lo decide Rust (`presence.rs`): te fuiste = `Focused(false)` u ocultar con ✕; volviste = abrir desde la bandeja u otro `pilas` (`open_by_user`) o `Focused(true)` → `AppEvent::Returned {since}` si pasaron ≥ `PILAS_AWAY_MIN_MS` (5 min). Probado en la instancia de prueba sin simular eventos: tarea corriendo → ocultar como el ✕ (WM_CLOSE) → terminó estando oculta → reabrir como la bandeja → franja «1 lista para revisar · $0.007». Prueba `presence::irse_y_volver`.
    - **El chat dejaba de seguir al final** cuando llegaba de golpe algo de más de 160 px (una herramienta con salida larga): medía la distancia después de crecer. Ahora recuerda si estabas abajo antes (al desplazarte) y `ChatWindow` es dueño de su contenedor (con la ref del `div` del padre, sus efectos la veían en null al montarse y no seguía nada). En vivo, mientras sigues el final, la ventana avanza (más de 200 montados → 120): con 800 elementos nuevos, de 809 montados y 12.6 ms por fragmento a 120 y 3.9 ms; leyendo arriba no se mueve (0 px). Con GLM real (4 `bash` con salida): nunca a más de 23 px del final.
    - **Ids de herramienta repetidos** (si un proveedor los reusa): cada herramienta tiene `id` único (clave de React) y `callId` (el del proveedor); las actualizaciones van a la más reciente. Con 1100 mensajes de ids repetidos: 0 claves repetidas (antes, miles de advertencias y tarjetas de más).

Hecho cuando:
1. 8 ejecuciones a la vez contra GLM-5.4 (`bench/pool/concurrencia.mjs`, ahora con el repartidor) terminan sin un solo 1302 visible. ✅ (punto E) Con `ocho_a_la_vez_sin_1302`, el pool real con el repartidor (`concurrencia.mjs` lanza Pi sin pool): 8 de 8 terminaron, 0 reintentos, máximo 5 peticiones a la vez, 3 esperas de turno; 14.8 s, $0.048.
2. ~~4 tareas reales a la vez, 2 de ellas en el mismo repo y cada una en su copia, terminan y se integran.~~ Cambió el 8 dic (sin copias aisladas): varias tareas a la vez en el mismo repositorio, cambiando incluso el mismo archivo, terminan sin que un cambio se empalme ni se pierda, y la tarea muestra qué archivos cambió y cuáles tocó también otra. ✅ (F2.6) `un_archivo_varias_tareas`: 3 tareas entraron juntas en el mismo repo e hicieron 12 cambios al mismo archivo, encadenados (cada uno parte del anterior), máximo 1 escritura a la vez, 9 relecturas forzadas por cambios de otra, 13 copias.
3. Con 4 trabajando, Pilas ocupa ≤ 2.3 GB (`bench/pool/mem.ps1`). ✅ (F2.3, 8 dic) Todo Pilas, ventana incluida, con 4 tareas escribiendo a la vez con glm-5-turbo (`bench/pool/arbol.mjs <pid> 60`, máximo de 60 s): **1813 MB** en 20 procesos = servicio de embeddings 647 + 4 Pi 547 (~137 c/u) + ventana 461 (WebView2 424, build de desarrollo) + ayudante y otros 158. Sin el escritorio (instancia de prueba); con él, ~23 MB más por proceso. Antes de F2.3 solo los 4 Pi pesaban 2860 MB.
4. Un permiso de una tarea en segundo plano llega a Inicio con notificación y se responde sin abrir la tarea. ✅ (F2.5, 8 dic) Con Pilas oculta: aviso de Windows → abrir → Inicio → *Permitir una vez* desde la tarjeta → la tarea sigue y escribe; el aviso de Windows se retira solo.
5. Matar un proceso a mano libera sus turnos y la tarea se recupera. ✅ (punto E) `turnos_con_pi_real`: se mató el proceso (`taskkill /T /F`) con el turno tomado; la tarea que esperaba lo recibió 0.5 s después y la otra se recuperó.
6. Nunca hay dos ejecuciones usando el escritorio a la vez, ni dos modelos locales pesados. Se prueba con una prueba multiproceso, **no** cargando modelos reales. ✅ (punto E) `un_escritorio_a_la_vez`: 3 tareas, 3 usos, nunca 2 a la vez; la que espera dice «esperando el escritorio (lo usa «Clic C»)». `un_modelo_local_a_la_vez`: 3 tareas en fila, nunca 2 peticiones a la vez. Ambas con un servidor falso en 127.0.0.1 y `engine/scripts/fixtures/fake-desktop.ts`.
7. Prompt base ≤ 6.1K. ✅ (F2.8) 5725 con `task_plan`.

### Fase 3: rutinas ✅ (9 dic)

| ID | Tarea | Tamaño |
|---|---|---|
| F3.1 ✅ | `routines` + `scheduler.rs` (croner, hora local); corren en la misma cola con prioridad baja | M |
| F3.2 ✅ | Editor: frase en español → horario ("cada lunes a las 9", "de lunes a viernes 8:30", "cada 2 horas", "el día 1 de cada mes") con intérprete local y pruebas; selector como respaldo y las próximas 3 fechas | M |
| F3.3 ✅ | Sin supervisión: "solo mirar" (por defecto) o "seguro"; lo que se niega queda como *Permiso pendiente* con "Permitir y repetir" | M |
| F3.4 ✅ | Resultado: aviso con resumen y *Crear tarea*, archivo opcional en la carpeta del proyecto, historial de corridas | S |
| F3.5 ✅ | Corridas perdidas ("una vez al abrir" o "saltar"); arrancar con Windows minimizada en la bandeja; pausar todas desde la bandeja | S |
| F3.6 ✅ | Atajo global para la captura rápida aunque Pilas esté oculta (configurable) | S |
| F3.7 ✅ | *Probar ahora*; pestaña Rutinas en cada proyecto | S |

Cómo quedó:
- **Horario** (`schedule.rs`): intérprete local, sin modelo ni red, de la frase a un cron de 5 campos en hora local; dice cómo la entendió y avisa si supuso algo. Acepta un cron. El selector de respaldo (Cada día · Ciertos días · Cada tanto · Cada mes) escribe la frase: las 410 combinaciones se entienden sin dudas y dan el horario exacto. `cronstrue` no hizo falta: la explicación en español sale del mismo intérprete.
- **Sin supervisión** (F3.3): modo de permisos `mirar` en `policy.ts` (leer, buscar, comandos que no cambian nada, la propia memoria). El guardián niega lo que pediría permiso, se lo explica al modelo y lo guarda en `runs.denied`; *Permitir y repetir* lo pasa a `routines.allowed`. Al modelo no se le dice el modo: con «solo puede mirar» GLM ni lo intentaba, no se negaba nada y no había qué permitir.
- **Corrida** = tarea oculta (`source = routine`) + su ejecución (`origin = routine`, `unattended`), una a la vez por rutina. *Crear tarea* o seguir su conversación la pasa a tus listas; continuar una conversación usa el modelo con el que iba (también en las tareas normales).
- **Resultado** (F3.4): aviso `routine` en Inicio (ok · le faltó un permiso · falló) con *Permitir y repetir* / *Repetir*, *Crear tarea*, *Abrir archivo* y *✓ Visto*; aviso de Windows solo si falló o le faltó un permiso; archivo opcional `Rutinas/<nombre>/<AAAA-MM-DD HHMM>.md`; dentro de la tarea, de qué rutina viene.
- **Windows** (F3.5, F3.6; `system.rs`): *Arrancar con Windows* (Ajustes, apagado por defecto) registra `pilas.exe --bandeja`, que arranca oculta; la instancia de prueba usa otro nombre en el registro. Atajo global Ctrl+Alt+Espacio (se cambia presionando otro; si otra app lo usa, Ajustes lo dice). Ctrl+K › *Programar…* abre una rutina nueva con ese texto.
- **Cierre** (9 dic): «tú primero» con Pi real (`tus_tareas_antes_que_las_rutinas`: cola con un lugar y turnos con cupo 1; quitando la prioridad falla); la bandeja con su menú real (`scripts/ui/bandeja.ps1`: abrir, clic, pausar/reanudar con el texto sincronizado, salir con y sin tareas trabajando); «solo mirar» revisado y leído como el shell (61 casos nuevos en `policy-test.ts`); desactivar el arranque con Windows borra también `StartupApproved\Run` (auto-launch solo borraba `Run`). Riesgos que quedan: `docs/AUDITORIA.md › Rutinas sin supervisión`.

Hecho cuando:
1. Una rutina corre con la ventana cerrada. ✅ (9 dic) Con el exe arrancado con `--bandeja` (ventana `visible=False`), una rutina «cada minuto» guardada a las 00:30:12 corrió a las 00:31:00 con glm-5-turbo y la ventana siguió oculta. Al abrirla: «Mientras no estabas (1 min): 1 rutina corrió» (hubo que ignorar el foco que WebView2 le da a la ventana oculta al crearla: borraba la marca de «te fuiste»).
2. Si la PC estaba apagada, corre una sola vez al abrir. ✅ (9 dic) Pilas cerrada de 00:36:23 a 00:39:19 con una rutina «cada minuto» (se perdieron 00:37, 00:38 y 00:39): al abrir corrió una vez (00:39:28) y la siguiente quedó a las 00:40. Prueba sin modelo: `rutina_perdida_corre_una_vez`.
3. Una rutina que intenta escribir sin permiso no escribe y deja el pendiente. ✅ (9 dic) Con GLM: «crea nota-rutina.md» → el guardián negó `escritura:proyecto`, el archivo no se creó y el aviso dijo qué faltó; *Permitir y repetir* desde Inicio → corrió otra vez, creó el archivo y el aviso viejo se resolvió. Prueba sin modelo: `rutina_sin_permiso_y_permitir`.
4. El intérprete de frases pasa sus pruebas. ✅ `cargo test --lib schedule::` (8 pruebas, ~65 frases) y las 410 frases del selector contra `routine_preview`.

### Fase 4: ruta y avance ✅ (9 dic)

| ID | Tarea | Tamaño |
|---|---|---|
| F4.1 | `milestones` + avance (hechas/total) + encabezado del proyecto ✅ | M |
| F4.2 | Vista Ruta (Ahora / Siguiente / Después, confianza, fecha opcional) y tablero con arrastrar ✅ | M |
| F4.3 | "Planifica conmigo": sesión de planeación con la herramienta `plan_propose` (solo ahí: 0 tokens en las demás) → propuesta de hitos y tareas que se aplica con un clic ✅ | M |
| F4.4 | Revisión semanal (rutina sugerida, viernes 17:00) con los episodios de la semana → propuesta de qué subir a Ahora y qué archivar ✅ | S |
| F4.5 | Exportar la ruta a Markdown y búsqueda de texto completo (FTS5) en tareas ✅ | S |

Hecho cuando:
1. De una conversación de lluvia de ideas salen hitos y tareas, y se aplican con un clic. ✅ (GLM-5.4: 8 hitos y 28 tareas)
2. El avance cambia al cerrar tareas. ✅
3. La revisión semanal llega el viernes. ✅ (rutina de los viernes a las 17:00; si la PC estaba apagada, al abrir)

**Primer uso real:** al terminar F1, este plan se carga como tareas del proyecto *Pilas*; desde F4, como su Ruta.

### Después de F4: mejoras conocidas (9 dic)

Pedidas por el usuario al cerrar F4 («comienza con las mejoras conocidas»), una por commit; el detalle está en `docs/DESARROLLO.md` (Pendientes) y lo que queda abierto, en `docs/AUDITORIA.md`.

| Mejora | Commit |
|---|---|
| Tareas rápidas: en General, Enter empieza la tarea ya (antes todo iba al Backlog como título) | `36c7b91` |
| Vigilante: si el modelo deja de responder 5 min (15 si es local), la tarea falla sola con aviso | `d1be34f` |
| Limpieza al abrir: corridas de rutina y propuestas resueltas de más de 30 días | `f6914b4` |
| La revisión semanal recuerda lo que no aceptaste (5 semanas) | `ff7125a` |
| Ctrl+K busca también dentro de las conversaciones (migración 8) | `3f34cdc` |
| Subagentes: lecciones en su tarea y prompt sin herramientas ajenas (~315 tokens menos) | `c0f544e` |
| El guardián lee los scripts que se ejecutan | `7c89c70` |
| Títulos: reintento y provisional legible | `9986244` |
| «esperando permiso» en la tarjeta de la herramienta | `0e870ca` |

Queda: abrir Pilas al hacer clic en un aviso de Windows cuando está cerrada (requiere registrar un enlace `pilas://` en Windows; se pregunta antes).

### Razonamiento por modelo ✅ (21 dic)

Detalle en `docs/UX-RAZONAMIENTO.md`.

| Fase | Commit |
|---|---|
| Motor: niveles que cambian de verdad la petición, ayudantes con el nivel más bajo, `--effort` (Claude Code) y `model_reasoning_effort` (Codex), banco remoto por nivel | `9a7e5ca` |
| Rust: nivel por intento, proyecto y rutina (migración 10), en vivo con `set_thinking_level`, predeterminado por modelo (`modelThinkingLevels`) | `0452508` |
| Ventana: junto al modelo en la tarea, proyecto, rutina, otro intento y Equipo › Modelos | `24ceb02` |
| Compacto en la caja de la tarea (`short` e ícono en el `Select` del sistema) | `9cbd2e7` |
| Medición: GLM-5.4 bajo 25/27 en 25 min contra alto 26/27 en 117 min (UX-RAZONAMIENTO §7) | este commit |

### Modelos de Claude al día ✅ (21 dic)

Los modelos nuevos de Anthropic aparecen solos y «Opus», «Sonnet»… pasan al más nuevo aunque Claude Code no se haya actualizado. Detalle en `docs/UX-EQUIPO.md` › Modelos de Claude al día.

### Fase 5: interfaz nueva (en curso, 9 dic)

- Memoria (20 dic): sección propia en el menú, fuera de Ajustes (`docs/UX-MEMORIA.md`, M1–M4 hechas: lo que sabe, mapa de temas, cómo lo aprendió, llevar y traer; M5, recuerda mejor, medida antes y después en §19; M6, se cuida sola: cuaderno por proyecto, vigencia, evidencia y propuestas en ratos libres, en §20; M7, confianza: lo aprendido tras leer de fuera espera tu visto bueno, tarea sin memoria y lecciones de la fricción, en §21). Proyecto › «Notas y skills» pasó a «Skills», con un enlace a Memoria en ese proyecto.

Diseño iterado en maquetas (v1 a v15, base `Inicio v15.html`); decisiones, flujos y fases en `docs/UX-INICIO-Y-NAVEGACION.md`.

| Paso | Commit |
|---|---|
| Rust: quitar un aviso avisa a la ventana; la × y «Marcar hecha» se deshacen (`inbox_reopen`, `run_reopen`, `TaskEvent::Reopen`) | `be1fff3` |
| F5.1: sistema de diseño en `src/ui/` y menú de orilla (de completo a sus íconos) · F5.2: Inicio y «Ahora» | `56efbb0` |
| Editar `src/ui/` en caliente ya no deja la ventana sin trabajo | `c42b9dc` |
| Proyectos: abrir una carpeta que ya tienes o empezar uno nuevo (vista «Nuevo proyecto», Proyecto › «Trabaja en» con «Cambiar carpeta…», soltar carpetas del Explorador; UX §11) | `d8d27a3` (Rust) · `5ec20b5` (interfaz) |

F5.3 ✅ (9 dic): conversación con UI generativa declarativa (F5.3a pasos, tarjetas y línea de estado; F5.3b catálogo de bloques; la vista libre F5.3c queda fuera por decisión del usuario), en `docs/UX-CONVERSACION.md`.

F5.4 ✅ (21 dic): Proyecto, Tarea, Ruta, Rutinas y Ajustes con el mismo sistema (`docs/DESIGN.md` › Vistas; `docs/UX-INICIO-Y-NAVEGACION.md` §F5.4). Estructura sin cambiar flujos: los rediseños de la Tarea que se iteran con el usuario quedan aparte.

| Paso | Commit |
|---|---|
| `ViewPanel` · `ViewTabs` · `ViewBody` · `ViewSection` · `Segmented`; Equipo y Memoria los usan | `354f42d` |
| Proyecto en `ViewPanel`; `StateIcon` y `Tag` de advertencia | `ae9f1f7` |
| Rutinas con su `Routines.css` | `2e14db7` |
| Un solo `Segmented` y un solo `Section`; Ajustes en `ViewPanel` | `0f1534a` |
| Ruta con los carriles del sistema (`.lanes`, compartidos con el tablero) | `20b80ea` |
| Tarea: pestañas del intento con `ViewTabs` | `b23d0fb` |
| Ajustes y Pi con botones y campos del sistema; limpieza de `App.css` | `56908e0` · `5835246` |

Conversación v2 ✅ (11 dic): hora en cada actualización de la conversación (sin pestaña de línea de tiempo, por decisión del usuario), «Desde que te fuiste» y avance por subagente con sus pasos y Corregir en línea; Contexto › «Agentes». Detalle en `docs/UX-CONVERSACION.md` §13. Logotipo ✅ (11 dic, `618653e`): «Pila marcada» + Rubik, tras 5 rondas con el usuario (`pilas-diseno/logo/logo-variantes.md`). Sigue: herramientas de búsqueda web y navegación.

Entre medias (10 dic, pedidos del usuario): eliminar tareas con «Deshacer» y archivar proyectos desde el menú (`ed2522b`); Pi actualizable desde Ajustes › Pi, probando la versión nueva aparte antes de usarla y con vuelta atrás (`src-tauri/src/pi_update.rs`, `engine/scripts/pi-update.mjs`). Equipo (agentes y modelos, `docs/UX-EQUIPO.md`): fase 1 Modelos ✅; fase 2 Agentes ✅ (crear con una frase, editar y probar en una copia con hasta 3 modelos; `src-tauri/src/agents.rs`, `engine/scripts/agent-test.mjs`); agente como «quién lo hace» ✅; fase 4 Claude Code como quien hace la tarea ✅ (`engine/workers/claude-rpc.ts`); revisión de huecos de Equipo ✅ (11 dic, `docs/AUDITORIA.md`); fase 3, locales sin LM Studio: el motor ✅ (11 dic, `src-tauri/src/local.rs`: router de llama.cpp propio con los modelos medidos); su parte en Equipo ✅ (11 dic: «Ahora», página de cada modelo, «En tu disco» y «Dar de alta» con medición, descargar el motor).

## 7. Dependencias nuevas (versión fijada al agregarlas)

| Fase | Rust | npm |
|---|---|---|
| F1 | `rusqlite` 0.43 (`bundled`), `tauri` con `tray-icon`, `tauri-plugin-single-instance` 2.5 | `cmdk` 1.1 |
| F2 | ~~`tauri-plugin-notification` 2.8~~ → `windows` 0.62 (`UI_Notifications`, `Data_Xml_Dom`) y `winreg` 0.56, que ya venían con Tauri (F2.5: el plugin no avisa del clic en escritorio); `similar` 2.7, `flate2` 1.1, `sha2` 0.11 (F2.7: diferencias y copias `.gz` del diario; flate2 y sha2 ya venían con Tauri) | ~~`@tauri-apps/plugin-notification` 2.8~~, `@tanstack/react-virtual` 3.14 |
| F3 | `croner` 5.0.1, `tauri-plugin-autostart` 2.7.0, `tauri-plugin-global-shortcut` 2.4.1 | ~~`cronstrue` 3.66~~ (no hizo falta: `schedule.rs` ya dice en español cómo entendió el horario) |
| F4 | — | ~~`@dnd-kit/core` 6.3, `@dnd-kit/sortable` 10.0~~ (no hizo falta: el arrastre nativo del tablero de F1 sirve para hitos y tareas) |
| F5 | `webview2-com` 0.39 (rutas de lo que sueltas sobre la ventana; ya venía con Tauri, la misma versión) | — (el sistema de diseño es CSS con variables y componentes propios) |

Todas son dependencias del proyecto: nada se instala en el sistema.

## 8. Riesgos

| Riesgo | Mitigación | Fase |
|---|---|---|
| z.ai rechaza por concurrencia (medido: ~6 a la vez en GLM-5.4; los reintentos de Pi no alcanzan) | repartidor por modelo, reintentos más largos, repartir entre modelos | F2 (bloquea subir el límite) |
| Con varios procesos, el escritorio y el modelo local quedan sin protección | pasan al repartidor de Rust antes de permitir más de 1 | F2 (bloquea) |
| Ventana cerrada = nadie procesa eventos | el estado de las ejecuciones vive en Rust | F1 |
| RAM: ~710 MB por proceso, más el modelo local | embeddings compartidos, apagar inactivos, 1 modelo local | F2 |
| Copias sin dependencias | "Preparar copia" por proyecto | F2 |
| Conflictos al integrar | revisión con conflicto + "pide a Pilas que lo resuelva" | F2 |
| Retro duplicada entre procesos | la dispara Rust, una a la vez, con reclamo | F2 |
| Notificaciones de Windows sin clic confiable | probar en F2.5; si falla, la notificación solo avisa y Pilas abre en Inicio | F2 — ✅ ambas cosas: el aviso lleva el clic a Inicio (evento `Activated` mientras Pilas vive; falta probarlo con la mano) y abrir Pilas desde la bandeja después de un aviso también abre en Inicio (probado) |
| Perder la planeación | respaldo diario y antes de cada migración (7 copias de cada uno) | F1 |
| 4 chats transmitiendo a la vez vuelven lenta la UI | eventos crudos solo de la tarea abierta, resúmenes limitados, store por ejecución, virtualización | F1–F2 |
| El prompt crece | contexto en el primer mensaje; herramientas solo donde se usan; medir en cada fase | todas |

## 9. Fuera de alcance (por ahora)

Sincronizar entre PCs, calendarios externos (Google/Outlook), dependencias entre tareas o diagramas de Gantt, varios usuarios y app móvil. El modelo de datos no impide agregarlos después.

## 10. Decisiones menores tomadas (se cambian en Ajustes o aquí)

| Decisión | Por qué |
|---|---|
| Proyectos sin carpeta en `~/Pilas/<Nombre>` | visibles en el Explorador y fuera de OneDrive |
| Apagar procesos inactivos a los 10 min | reanudar cuesta ~2 s y libera ~700 MB |
| Turnos de GLM-5.4: 5 | medido ~6; deja uno libre para retro y títulos |
| "Pregunta" vs. "Revisión": si el último mensaje termina con "?" | sin modelo ni tokens; se corrige con un clic |
| Título de tareas rápidas con GLM-5-turbo | barato y fuera del prompt principal |
| Sesiones viejas → tareas *Hechas* importadas | no se pierde historial y no ensucia el backlog |
