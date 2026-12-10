# Pilas π

Asistente de código personal: interfaz **Tauri 2 (Rust + React/TS)** sobre el harness **Pi** en modo RPC.
Pi gasta ~1.5K tokens propios por llamada, así que el contexto queda para tu trabajo.
Claude Code se usa como trabajador por CLI (`claude -p`), y se pueden combinar modelos locales y remotos.

## Arquitectura

```
React/TS (src/)            Inicio · Proyecto (Tareas | Rutinas | Notas y skills | Historial) · Tarea (chat) · Rutinas · Ajustes · Ctrl+K — solo pinta
   ▲ Channel app_subscribe │ invoke: task_quick_start · run_prompt · run_rpc · run_stop · knowledge_* · …
Rust (src-tauri/src/)      dueño del estado: pilas.db (proyectos, tareas, ejecuciones, avisos)
   pool.rs                 una ejecución = una sesión de Pi = ≤1 proceso; apagado por inactividad,
                           reanudación con --session, recuperación tras caída
   admission.rs            quién sale de la cola: 4 a la vez, límite del proyecto, una con modelo local
   broker.rs               turnos entre procesos: cupo por modelo, un modelo local, un escritorio,
                           una escritura a la vez por archivo
   changes.rs              cola de cambios por archivo: diario, quién más tocó un archivo, copias;
                           revisión: tramos por intento, estado hoy, deshacer y volver a aplicar
   review.rs               diferencias por líneas y aplicar/deshacer un cambio sobre la versión de hoy
   embed.rs                un solo servicio de embeddings para todos (engine/services/embed.ts)
   retro.rs                retrospectiva al terminar cada ejecución, una a la vez (engine/helpers/retro.ts)
   scheduler.rs            rutinas a su hora (cron local, schedule.rs: frase en español → horario), aunque
                           la ventana esté cerrada; corridas perdidas, pausa; sin supervisión (modo «mirar»)
   tray.rs                 bandeja de Windows: cerrar = ocultar, Abrir / Pausar rutinas / Salir, una instancia
   system.rs               arrancar con Windows (--bandeja) y el atajo global de la captura rápida
   titles.rs · helpers.rs  títulos con el modelo barato vía engine/helpers/*.ts (fuera del agente)
   ▲ JSONL (proc.rs: Job Object por proceso, sin huérfanos)
node engine/…/pi --mode rpc --session-dir … --session-id <ejecución> -e engine/extensions/*.ts
   ├─ extensions/claude-code.ts → herramienta `claude_code` → claude -p --output-format stream-json
   │                          (con hooks de Claude Code → guard/claude-hook.mjs: turno por archivo y diario)
   └─ modelos: ~/.pilas/agent/models.json (LM Studio, Ollama) + proveedores remotos de Pi
```

| Ruta | Qué es |
|---|---|
| `engine/package.json` | Versión **fijada** de Pi (`@earendil-works/pi-coding-agent` 1.8.0). Actualizar = cambiar la versión y correr `npm run smoke`. |
| `engine/extensions/` | Extensiones TS de Pilas. Todo `*.ts` aquí se carga automáticamente: `claude-code.ts` (trabajador Claude Code), `plan.ts` (`task_plan`: el plan de la tarea y su avance, F2.8; +128 tokens), `subagents.ts` (carga `@tintinweb/pi-subagents` 0.26.3, versión fijada) y `pilas-bridge.ts` (lleva el estado de los subagentes a la UI y registra `/pilas-steer` y `/pilas-stop`). |
| `engine/scripts/smoke-rpc.mjs` | Prueba del protocolo RPC sin la interfaz. |
| `src-tauri/src/admission.rs` | Quién pasa de la cola a trabajar (decisión pura con pruebas de tabla): hasta 4 a la vez (Ajustes, 1 a 8; cada proceso pesa ~0.15 GB más el servicio de embeddings compartido), el límite *a la vez* del proyecto (automático = sin límite propio), una sola con modelo local, tus tareas antes que las rutinas; lo bloqueado no tapa a lo demás. La que espera dice por qué («en cola: este proyecto trabaja de una en una»). |
| `src-tauri/src/changes.rs`, `engine/guard/files.ts` | Cola de cambios por archivo (sin copias aisladas): varias tareas trabajan en el mismo repositorio. `edit` y `write` son las mismas herramientas de Pi (0 tokens) con `operations` propias: toman el turno `file:<ruta>` solo mientras leen y escriben (nada se empalma); si el último cambio del archivo es de otra tarea y esta no vio esa versión, la hacen leerla primero y conservar esos cambios; `write` no sobrescribe lo que cambió fuera desde que se leyó. Cada cambio va al diario (`changes`: hashes de antes y después, líneas) con copias en `~/.pilas/cambios/` (30 días). git no descarta cambios sin aceptar de otra tarea (`policy.ts › discardTargets`). Tarea › «N archivos cambiados» dice quién más tocó cada uno. |
| `src-tauri/src/review.rs`, `src/views/Results.tsx` | Revisión (F2.7). Tarea › **Resultados**: el resumen del intento, cada archivo con sus diferencias (del diario y sus copias: se ven aunque ya no estén en la carpeta), documentos nuevos y capturas. Cada intento se deshace o se vuelve a aplicar (todo o por archivo) **sobre la versión de hoy** del archivo: como `patch` (contexto exacto, «fuzz» hasta 2 sin quedarse nunca sin una línea propia del cambio), así no se lleva lo que otra tarea o tú cambiaron después en otra parte; si cambiaron esa misma parte, no toca nada y dice por qué. *Otro intento* (un modelo o Claude Code; desde cero deshaciendo lo anterior, o encima), *Quedarme con este intento* (la carpeta queda con sus cambios; sabe sobre qué intentos se construyó por `runs.from_scratch`) y *Descartar* (deshaciendo o conservando). Claude Code entra a la misma cola con sus hooks PreToolUse/PostToolUse (`engine/guard/claude-hook.mjs`). |
| `src-tauri/src/broker.rs`, `engine/lib/turns.ts` | Repartidor de turnos entre procesos y subagentes: el guardián pide turno antes de cada llamada al modelo y antes de la primera acción de escritorio del turno (diálogo RPC `pilas:turno` que Rust contesta «ok»; se suelta con un widget). Cupo por modelo remoto (z.ai: 5, ajustable en Ajustes), un modelo local y un dueño del escritorio para todos; si un proceso muere, suelta todo. Solo actúa con `PILAS_TURNS=1` (lo pone el pool): smoke y Pi a mano no esperan. |
| `src-tauri/src/pool.rs` | Procesos Pi por ejecución: cola con admisión (`admission.rs`) y turnos (`broker.rs`), arranque bajo demanda, apagado a los 10 min sin uso, reanudación (`--session`), recuperación tras caída (máx. 3 en 2 min), diálogos → avisos. Eventos a la UI por un solo canal (`AppEvent`). |
| `src-tauri/src/proc.rs`, `runs.rs` | Un proceso `pi --mode rpc` (JSONL solo por LF, respuestas por `id`, Job Object); intérprete puro de eventos de Pi → estado, actividad ("editando policy.ts"), costo y diálogos. |
| `src-tauri/src/db.rs`, `model.rs`, `work.rs` | `~/.pilas/pilas.db` (WAL, migraciones, respaldo diario); reglas de estado de Tarea y Ejecución como funciones puras; comandos Tauri. |
| `src-tauri/src/sessions.rs` | Leer una conversación sin arrancar Pi (rama activa) e importar las sesiones viejas como tareas *hechas* (proyecto por repositorio git; sin subagentes). |
| `src-tauri/src/pi.rs` | Rutas de Pi y del motor, registro del guardián, catálogo de modelos (`--list-models`, en memoria), modelo predeterminado (`settings.json`). Override de pruebas: `PILAS_AGENT_DIR`. |
| `src-tauri/src/tray.rs` | Bandeja de Windows: cerrar la ventana la oculta y las tareas siguen; *Abrir Pilas* / *Salir* (si algo trabaja, la ventana pregunta antes); tooltip «Pilas · N trabajando · N te necesitan». Una sola instancia (`tauri-plugin-single-instance`): abrir Pilas otra vez muestra la que está; `pilas --salir` pide salir a la que corre. Las instancias de prueba (`PILAS_DB`) tienen identificador propio y dicen PRUEBA en el título y la barra. |
| `src-tauri/src/titles.rs`, `helpers.rs`, `engine/helpers/` | Título automático de capturas largas (más de 60 caracteres o varias líneas) con el modelo barato, en segundo plano (la tarea se crea al instante con un título provisional); el texto completo queda como primer mensaje o en las notas; no pisa un título que cambiaste. `helpers.rs` corre ayudantes de Node de una sola llamada (`title.ts`, `skills.ts`): JSON por stdin, una línea JSON por stdout. |
| `src-tauri/src/schedule.rs` | Rutinas (F3.2): intérprete local (sin modelo ni red) de una frase en español → cron de 5 campos en hora local: «cada lunes a las 9», «de lunes a viernes 8:30», «lunes, miércoles y viernes a las 7 a.m.», «cada 2 horas de 9 a 18», «el día 1 de cada mes», «el último viernes de cada mes», «a la una y media de la tarde»… También acepta un cron. Devuelve cómo lo entendió y avisa si supuso algo (hora ambigua, palabras que no usó). Lo evalúa `croner` 5.0.1. |
| `src-tauri/src/scheduler.rs`, `src/views/Routines.tsx` | Rutinas (F3). Cada rutina corre a su hora (también con la ventana cerrada) como una ejecución sin supervisión en la misma cola, con prioridad baja (tus tareas primero): una tarea oculta (`source = routine`) + su ejecución, una corrida a la vez por rutina. Si la PC estaba apagada: «una vez al abrir» (aunque se hayan perdido varias) o «saltar». *Pausar todas* (vista o bandeja) no pone al día al reanudar. El resultado llega a Inicio (`routine`: ok · le faltó un permiso · falló; aviso de Windows solo si falló o le faltó un permiso), opcionalmente también en `Rutinas/<nombre>/<fecha>.md` en la carpeta del proyecto. Sin supervisión, el guardián niega lo que pediría permiso y lo guarda en `runs.denied`: *Permitir y repetir* lo agrega a `routines.allowed` y la corre otra vez. *Crear tarea* o seguir su conversación la pasa a tus listas (con el modelo de la rutina). Editor: qué hace, cuándo (frase con las próximas 3 fechas, ejemplos y un selector de días y hora que escribe la frase), qué puede hacer sin supervisión, resultado, corridas perdidas, modelo; *Probar ahora* (la guarda en pausa y la corre ya) e historial. Barra lateral › Rutinas (● corriendo, ⏸ en pausa) y Proyecto › Rutinas; Ctrl+K › *Programar…*. |
| `src-tauri/src/system.rs` | Pilas en Windows (F3.5, F3.6; Ajustes › Pilas en Windows). *Arrancar con Windows* (`tauri-plugin-autostart` 2.7.0, `HKCU\…\Run` con `--bandeja`: arranca oculta y «Mientras no estabas» cuenta lo que hicieron las rutinas; la instancia de prueba usa otro nombre y nunca toca el de tu Pilas). Atajo global de la captura rápida (`tauri-plugin-global-shortcut` 2.4.1; Ctrl+Alt+Espacio por defecto; se graba presionándolo; si otra app ya lo usa, Ajustes lo dice): trae la ventana y abre Ctrl+K aunque Pilas esté oculta. La ventana nace oculta (`tauri.conf.json`) y se muestra al arrancar salvo con `--bandeja`. |
| `src-tauri/src/inbox.rs` | Avisos (F2.5): de Windows **solo** para pregunta, permiso y falla (WinRT, nombre «Pilas» registrado en `HKCU\Software\Classes\AppUserModelId`); juntos si llegan en 1.5 s; con la ventana al frente los dice la ventana (`notice`). Clic → Inicio con el aviso marcado; se retiran del centro de notificaciones al responderse. Ajustes › *Avisos de Windows*. Resultado de una rutina (F3.4): aviso de Windows solo si falló o le faltó un permiso. |
| `src-tauri/src/embed.rs`, `engine/services/embed.ts` | Embeddings compartidos (F2.3): un solo EmbeddingGemma para todos los procesos, en 127.0.0.1 con token. Lo arranca el primer proceso que usa la memoria (Job Object), se apaga tras 10 min sin procesos o al salir; si se cae, vuelve en el mismo puerto, y si se cae 3 veces en 2 min cada proceso carga el suyo (`embedder.ts` también lo carga si el servicio no responde). 4 tareas: de 2860 MB a 1353 MB. `PILAS_EMBED_SHARED=0` lo apaga. |
| `src-tauri/src/retro.rs`, `engine/helpers/retro.ts`, `engine/lib/retro-core.ts` | Retrospectiva al terminar cada ejecución (F2.4): cuando se apaga el proceso de una ejecución que ya no trabaja, su conversación entra a una cola de una a la vez; el ayudante la revisa fuera del agente con el modelo barato y deja episodio, lecciones y calificaciones en la memoria. Una sesión no se repite (cola + reclamo en `memory.db`). Al abrir Pilas pone al día las que faltan. `PILAS_RETRO=0` la apaga. |
| `src/views/History.tsx` | Proyecto › **Historial**: un resumen por conversación terminada (qué se pidió, qué se logró, qué quedó), por día, con su tarea y lo que Pilas aprendió de ella; muestra las que se están repasando. |
| `engine/lib/json-file.ts` | JSON compartido entre procesos (F2.10): candado con O_EXCL y escritura atómica. Lo usa `skills/.usage.json`. |
| `src-tauri/src/db.rs` (`own_cost`, `costs_by_project`, `away_summary`), `src/work/away.ts` | Costos y regreso (F2.9). Pi cuenta la conversación entera: cada ejecución guarda lo que ya llevaba al empezar (`cost_base`, lo mide el pool) y lo que no sale en sus cuentas (`extra_cost`: Claude Code por `details.costUsd`, subagentes por el `totalCostUsd` del puente). «Mientras no estabas»: tras ≥ 5 min sin foco, lo que terminó, lo que espera y su costo. |
| `src/components/chat.tsx` (`ChatWindow`) | Chat con ventana (F2.9): es dueño de su contenedor; monta los últimos 120 elementos, «Mostrar anteriores» de a 200 sin mover la lectura; sigue el final si estabas abajo antes de que llegara lo nuevo, y mientras lo sigues la ventana avanza; `memo` por mensaje. Banco: `bench/chat/largo.js` (también en vivo y con ids repetidos). |
| `src-tauri/src/presence.rs` | Cuándo te fuiste y volviste (F2.9), con los eventos de la ventana (foco, ✕ a la bandeja, abrir desde la bandeja): `AppEvent::Returned {since}` → «Mientras no estabas». No con la página: en WebView2 no cambia al ocultarla. Arrancar con `--bandeja` cuenta como «te fuiste»; el foco de una ventana oculta no cuenta (WebView2 se lo da al crearla). |
| `src-tauri/src/knowledge.rs` | Proyecto › Notas y skills y Ajustes, leídos del disco sin proceso de Pi: memoria (`memory.db`: notas del proyecto por raíz git o carpeta, globales, olvidar), skills (globales y `.pi/skills` del proyecto; borrar con respaldo en `.trash`; aplicar un borrador de la retrospectiva con las reglas de `skills-store.ts`) y retrospectivas ubicadas por tarea. |
| `src/work/api.ts`, `src/pi/bridge.ts`, `src/pi/store.ts` | Cliente TS (proyectos, tareas, ejecuciones, eventos) + `rpc()` a la tarea abierta + reducer de eventos de Pi. |
| `src/work/store.ts`, `src/pi/runViews.ts`, `src/nav.ts` | Estado de la ventana: proyectos, ejecuciones abiertas, avisos y pool (copia de lo que manda Rust); una vista por ejecución con `useSyncExternalStore` (solo la tarea abierta se repinta con cada token); navegación con atrás/adelante. |
| `src/views/` · `src/components/` | Inicio, Proyecto (Tareas en lista o tablero · Notas y skills, con modelo y permisos del proyecto), Tarea, Ajustes (modelos, permisos, memoria global y su núcleo, skills, retrospectivas, salir); barra lateral con puntos vivos, Ctrl+K (`cmdk`), piezas del chat. |
| `scripts/ui/` | Prueba de la UI sin tocar tus datos: `node scripts/ui/lanzar-prueba.mjs [--copiar] [--escritorio] [--exe <pilas.exe>] [--bandeja]` (`--exe`: un build aparte, `cargo build --target-dir target/prueba`, cuando tu Pilas abierta no deja reemplazar `target/debug/pilas.exe`) abre una instancia aislada y marcada PRUEBA (base, proyectos, sesiones, perfil de WebView2 y carpeta del agente aparte: copias de memoria, skills y ajustes, enlaces a las credenciales; puerto CDP 9223; convive con la Pilas real) y `--salir` la cierra; `cdp.mjs` la maneja (eval, teclas, texto, capturas; junta errores en `window.__errs`); `bandeja.ps1 -ProcId <pid> [-Elegir "Pausar rutinas" | -Clic | -Ocultar | -Visible]` usa su ícono de la bandeja sin el ratón (abre el menú real y elige con el teclado). |
| `~/.pilas/agent/` | Config de Pi **solo para Pilas**: `models.json`, `auth.json`, `settings.json` y sesiones. |
| `docs/` | `AUDITORIA.md` (huecos y riesgos), `UX-PROYECTOS.md` (propuesta de UX), `PLAN-PROYECTOS.md` (plan por fases). |
| `bench/pool/` | Mediciones del pool de procesos Pi: arranque, RAM, concurrencia del proveedor y sesiones con ID fijo. |

Documentación de Pi (protocolo RPC, eventos, extensiones): `engine/node_modules/@earendil-works/pi-coding-agent/docs/`.

## Uso

```sh
npm install
npm run engine:install      # instala Pi fijado en engine/
npm run smoke               # get_state + modelos (sin UI)
npm run smoke -- lmstudio/lfm3-1.7b "di hola"   # prueba un prompt (LM Studio con servidor activo)
npm run tauri dev           # app en modo desarrollo
src-tauri/target/debug/pilas.exe   # o el exe de desarrollo (el acceso directo): si Vite no corre, lo arranca él
```

- **Modelos locales:** levanta LM Studio (`lms server start`) y carga **un solo modelo pesado a la vez**, porque la memoria es unificada. Edita `~/.pilas/agent/models.json` para agregar modelos.
- **Modelos remotos:** `login.cmd <proveedor>` guarda la key en `~/.pilas/agent/auth.json`, sin mostrarla. **Z.AI GLM Coding Plan** ya está conectado (`login.cmd zai`). Orquestador por defecto: `zai/glm-5.4` (en `~/.pilas/agent/settings.json`). Tu plan **no** incluye los modelos `*-highspeed` (error 429 código 1311).
- **Claude Code:** usa el `claude` instalado con su propio login. Pilas **no** reutiliza tokens OAuth de Claude en Pi. El modo `plan` es solo lectura; el modo `edit` acepta ediciones. Los comandos de shell que requieren aprobación se niegan, salvo los permitidos en `.claude/settings.json` del proyecto.

Variables opcionales: `PILAS_ENGINE_DIR`, `PILAS_NODE`, `PILAS_CLAUDE_BIN`.

Atajos de la ventana: Ctrl+K (nueva tarea o buscar), Ctrl+B (menú completo o solo sus íconos), Ctrl+Alt+B («Ahora» en Inicio), Ctrl+Z (deshace lo último que ofreció «Deshacer»), Alt+← / Alt+→ (atrás y adelante) y, en Inicio, ↑/↓ o J/K entre avisos, Enter para abrir y Supr para quitar.

## Memoria

| Capa | Dónde vive | Cómo entra al prompt |
|---|---|---|
| Núcleo | `~/.pilas/agent/memory/core.md` (editable desde la UI) | Siempre, como sección estable del system prompt; tope 150 tokens (`PILAS_MEMORY_CORE_CAP`) |
| Proyecto | `AGENTS.md` del repo (lo carga Pi) | Siempre; mantenerlo corto |
| Lecciones y datos | `~/.pilas/agent/memory/memory.db` (SQLite, `node:sqlite`) | Solo las relevantes al mensaje: puntaje ≥ 0.32 y a menos de 0.12 de la mejor, máximo 6, tope 800 tokens por turno (`PILAS_MEMORY_BUDGET`). Inyección **efímera**: no se guarda en la sesión |
| Episodios | misma base, `kind=episode` | Solo con la herramienta `memory_search` |
| Procedimientos | skills de Pi | Descripción de una línea; el cuerpo se carga al usarse |

- Embeddings: EmbeddingGemma-300m q4 en CPU (ver `bench/embeddings`), en **un solo servicio para todos los procesos** (`engine/services/embed.ts`, lo maneja `embed.rs`). Sin Pilas (Pi en una terminal) o si el servicio no responde, el modelo carga dentro del proceso (~1.6 s); si no está disponible, la búsqueda cae a palabras (FTS5). Prueba: `node engine/scripts/embed-test.ts`.
- Herramientas: `memory_search`, `memory_save` (detecta duplicados a partir de 0.90 de similitud y pide `replaces` o `force`) y `memory_forget`. Su costo fijo es de ~360 tokens (prompt base: 4.9K → 5.3K).
- La UI muestra qué notas se usaron en cada turno y deja ver o borrar todas las notas y editar el núcleo.
- Pruebas: `node engine/scripts/memory-test.ts` (calidad y respaldo, sin Pi) y `SMOKE_CHECK_EPHEMERAL=1 npm run smoke -- <modelo> "<pregunta>"` (con Pi).

## Auto-mejora

```
fricción (automática, 0 tokens) → retrospectiva (modelo barato, fuera del contexto) → memoria
```

1. **Fricción:** se registran sin costo, como entradas `pilas-friction` de la sesión que no entran al contexto: errores de herramientas, turnos abortados y correcciones del usuario a mitad de turno. Las notas que se inyectaron quedan en entradas `pilas-recall`.
2. **Retrospectiva:** `PILAS_RETRO_MODEL` (por defecto `zai/glm-5-turbo`) recibe la sesión resumida (≈4K tokens como máximo), las fricciones, las notas usadas y las lecciones parecidas que ya existen. Devuelve JSON con:
   - un **episodio** (uno por sesión, se actualiza si la sesión se vuelve a revisar);
   - **hasta 3 lecciones** con evidencia, que se deduplican o reemplazan a una existente con `replaces`;
   - un **veredicto por nota usada**: útil +1, irrelevante -1, o incorrecta, que se corrige o se borra. Una nota que llega a -3 se borra sola;
   - **skills sugeridas**: solo se proponen, no se crean.
3. **Cuándo corre:**
   - en Pilas, al terminar cada ejecución: cuando se apaga su proceso (aceptada, descartada, detenida, fallida o en revisión tras 10 min sin uso), en una cola de una a la vez (`retro.rs` → `engine/helpers/retro.ts`). Al abrir Pilas pone al día las conversaciones terminadas de los últimos 7 días que no tienen retrospectiva o que siguieron después de la suya (máximo 10). El episodio aparece en Proyecto › **Historial**;
   - con el botón *retrospectiva* de la Tarea (va primero en la misma cola; no despierta a Pi);
   - Pi en una terminal (sin Pilas): `/pilas-retro` y la puesta al día al iniciar cada sesión (máximo 3).
   La lógica es una sola (`engine/lib/retro-core.ts`) y una sesión la revisa uno solo a la vez (reclamo en `memory.db`).
4. **Costo en el prompt principal:** 0 tokens. No registra herramientas; es solo un comando.

Pruebas: `node engine/scripts/retro-test.ts` (sin modelo: omitidas, episodio, lección, «al día», reclamo), `cargo test --lib -- --ignored retro_al_terminar --nocapture` (Pi real + modelo falso: aceptar → retrospectiva → Historial) y `SMOKE_PERSIST=1 SMOKE_FOLLOWUP="..." SMOKE_RETRO=1 npm run smoke -- <modelo> "<prompt>"`.

## Guardián: permisos, un modelo local, recuperación

| Pieza | Dónde | Qué hace |
|---|---|---|
| Política | `engine/lib/policy.ts` | Decide qué pregunta. **seguro** (por defecto): borrar en masa, git push/destructivo, instalar en el sistema, scripts descargados, secretos, escribir fuera del proyecto y toda herramienta MCP (escritorio). **estricto**: toda escritura/comando. **auto**: nada. **mirar** (rutinas, F3.3): solo leer, buscar, comandos que no cambian nada (`readOnlyCommand`) y la propia memoria; todo lo demás pregunta, y sin supervisión (`PILAS_UNATTENDED=1`) se niega con una explicación y queda para *Permitir y repetir* (`PILAS_ALLOWED`: lo ya permitido). Al modelo no se le dice el modo: con «solo puedes mirar» ni lo intentaba y no quedaba nada que permitir. «Solo mirar» lee el comando como el shell (comillas, escapes y tramos; en PowerShell también los comandos dentro de `( )`, `{ }` y tras `$x =`) y revisa las opciones que escriben o ejecutan de cada programa de la lista (`git -c`, `rg --pre`, `sed w`…). Prueba: `node engine/scripts/policy-test.ts` (203 casos). |
| Guardián | `engine/guard/index.ts` | Hook `tool_call`. Se registra en `~/.pilas/agent/settings.json → extensions` (lo escribe `pi.rs` en cada arranque) para que corra **también dentro de los subagentes**, que no reciben las `-e`. 0 tokens. |
| Permisos | `engine/extensions/permissions.ts` | Pregunta en la UI de la sesión principal (tarjeta no bloqueante, 5 min = rechazar); "permitir en esta sesión" por clase de acción; widget `pilas:permissions`; `/pilas-permissions <modo>`. |
| Un modelo local | `engine/lib/guard-runtime.ts` | Rechaza lanzar un subagente con *otro* modelo local; como red de seguridad, las peticiones a un segundo modelo local esperan a que termine el primero. Prueba: `node engine/scripts/guard-test.ts`. Entre procesos lo aseguran `admission.rs` (una ejecución con modelo local) y `broker.rs` (un turno de modelo local a la vez). |
| Cambios por archivo | `engine/guard/files.ts` + `src-tauri/src/changes.rs` | Solo con un Pilas que la entienda (`PILAS_CHANGES_DIR`: el motor se carga del repo aunque la Pilas abierta sea de antes). Una escritura a la vez por archivo entre todos los procesos y subagentes; no deja pisar versiones no vistas (de otra tarea: tampoco con `edit`); `git checkout -- / restore / reset --hard / clean -f / stash` se frenan en cualquier modo si descartarían cambios sin aceptar de otra tarea (antes de preguntar el permiso). |
| Turnos | `engine/lib/turns.ts` + `src-tauri/src/broker.rs` | Antes de cada llamada al modelo y de la primera acción de escritorio del turno pide turno a Rust; la tarea se ve «esperando turno de glm-5.4 (lugar 2 en la fila)» o «esperando el escritorio (lo usa «…»)». Pi reintenta 5 veces los 429/1302 (si `settings.json` no fija otra cosa). |
| Recuperación | `src-tauri/src/pool.rs` (+ `model.rs`) | La hace Rust, aunque la ventana esté cerrada: si el proceso de una ejecución activa muere, se relanza con la misma sesión y se repite el turno (máx. 3 veces en 2 min; luego la ejecución queda *falló* con el final del stderr). Probado matando el proceso a mitad de turno (`pool_con_pi_real`). |

Smoke: `SMOKE_APPROVE=once|session|deny` responde los diálogos de permiso.

Pruebas con varios procesos (Pi real; en `src-tauri`: `cargo test --lib -- --ignored <nombre> --nocapture`): `turnos_con_pi_real` (~45 s, ~$0.025: fila de turnos, matar un proceso con el turno tomado, dos tareas en el mismo repositorio), `ocho_a_la_vez_sin_1302` (~15 s, ~$0.05: 8 a la vez con glm-5.4), `un_modelo_local_a_la_vez`, `un_escritorio_a_la_vez`, `un_archivo_varias_tareas` (3 tareas cambian el mismo archivo), `subagente_en_la_cola_de_cambios` (también dentro de un subagente), `arranque_que_falla` (Pi que muere al arrancar se reintenta con el mismo mensaje), `intentos_deshacer_y_quedarse` (otro intento desde cero, quedarse con uno y con otro, descartar deshaciendo), `claude_code_en_el_diario` (Claude Code falso, `engine/scripts/fixtures/fake-claude.mjs`, que corre los hooks como el de verdad), `embeddings_compartidos` (ningún proceso de Pi carga el modelo; el servicio se cae y vuelve; se apaga con el pool), `retro_al_terminar`, `rutina_sin_permiso_y_permitir`, `rutina_perdida_corre_una_vez` y `tus_tareas_antes_que_las_rutinas` (una rutina nunca le gana el lugar ni el turno del modelo a una tarea tuya) — gratis: modelo falso con guion en 127.0.0.1 y extensiones de prueba en `engine/scripts/fixtures/`; no cargan modelos ni tocan el escritorio.

## Skills propios (Pilas aprende procedimientos)

| Pieza | Dónde | Qué hace |
|---|---|---|
| Almacén | `engine/lib/skills-store.ts` | `SKILL.md` (Agent Skills) en `~/.pilas/agent/skills/` (global) o `<repo>/.pi/skills/` (proyecto); Pi los descubre al arrancar y en el prompt solo van nombre + descripción. Frontmatter generado por Pilas, descripción ≤220 car., contenido ≤16 KB, sin secretos, solo `references/ scripts/ templates/ assets/`, respaldo en `.trash/` antes de cambiar o borrar. Prueba: `node engine/scripts/skills-test.ts`. |
| Herramienta | `engine/extensions/skills.ts` | `skill_manage` (create, patch, write_file, delete; +347 tokens). Antes de crear compara con los existentes por embeddings (≥0.86 → mejora el existente). Uso: cada vez que el modelo lee un `SKILL.md` suma al contador y deja `pilas-skill-use` en la sesión. Widget `pilas:skills`. |
| Permisos | `engine/lib/policy.ts` | Crear y mejorar: libre en *seguro*. **Scripts** (`scripts/`) y **borrar**: piden permiso (el diálogo muestra el contenido del script: es el momento de revisarlo, porque luego `bash script.sh` no deja ver lo que hace). *Estricto*: todo pregunta. |
| Retrospectiva | `engine/extensions/retro.ts` | Ve los skills existentes y el contenido de los usados en la sesión; propone como máximo 1: **crear** (procedimiento de varios pasos que se repetirá) o **mejorar** (un skill usado falló o le faltaban pasos), con el borrador completo. En la UI: «ver borrador» → «crear skill» / «aplicar mejora» (`/pilas-skill-apply`). |
| UI | `src/App.tsx` | Panel *Skills*: cuántos, cuántos de Pilas, cuánto cuestan en el prompt (⚠ > 1500 tok), usos, abrir y borrar. |

Un skill nuevo entra a la lista del prompt en la **próxima sesión** (botón *Nueva*); en la sesión actual el modelo ya conoce su contenido.

## Control del escritorio

| Pieza | Dónde | Qué hace |
|---|---|---|
| Motor | `engine/lib/tools-install.ts` | **cua-driver 0.52.0 fijado** (URL oficial + SHA-256). Pilas lo descarga sola la primera vez a `~/.pilas/tools/cua-driver-0.52.0/` (≈16 s); nada de instaladores del sistema. Cambiar de versión = editar la tabla y probar. |
| Conexión | `engine/extensions/desktop.ts` | `pi.registerMcpServer("escritorio", …)` → solo la **sesión principal** (los subagentes no lo ven: verificado). Exposición `hidden` + 32 herramientas curadas en `deferred` (se encuentran con `tool_search`): **+266 tokens** al prompt base. Ocultas: portapapeles, matar procesos, config, descargas, `run_script` (además deshabilitado). Telemetría de cua apagada solo para esta copia (`CUA_TELEMETRY=0`). |
| Permisos | `engine/lib/policy.ts` | Mirar (`get_*`, `list_*`, `zoom`, `verify_state`) no pregunta; actuar (clic, teclear, abrir apps) pide permiso, clave `mcp:escritorio` ("permitir en esta sesión" vale para todo el escritorio). |
| Contexto | `engine/lib/images.ts` | Solo las **2 últimas capturas** viajan al modelo (`PILAS_KEEP_SCREENSHOTS`); las viejas se cambian por texto en el hook `context` (efímero). |
| UI | `src/App.tsx` | Las tarjetas de trabajos muestran la última captura en vivo (clic = grande); la UI conserva 12. |

Pruebas: `node engine/scripts/images-test.ts`, `node engine/scripts/policy-test.ts`.

## Estado (esqueleto)

Verificado el 7 dic 2026:
- Protocolo RPC con streaming: funciona.
- Modelo local (LFM3 1.7B) → `claude_code` → Claude Code (Opus), con avance en vivo en el panel: funciona.
- Al cerrar la ventana termina el árbol de procesos: funciona.

Pendiente:
- [x] Subagentes en paralelo (`pi-subagents` + `pilas-bridge.ts`). Verificado con el motor: 2 en paralelo, corregir a mitad de la tarea y detener. Ajustes en `~/.pilas/agent/subagents.json` (descripción `compact` y workflows como skill): el prompt base pasa de ~10.4K a ~4.9K tokens. Pruebas: `SMOKE_STEER="..."`, `SMOKE_STOP=1` y `SMOKE_LINGER=ms` en `smoke-rpc.mjs`.
- [ ] Revisar el panel de subagentes en la UI (hecho, pero sin prueba visual).
- [x] Memoria con presupuesto fijo de tokens (`engine/extensions/memory.ts`, `engine/lib/`). Detalles abajo.
- [x] Episodios automáticos: la retrospectiva guarda uno por sesión.
- [x] `claude_code` recibe hasta 3 lecciones relevantes dentro de la tarea delegada (puntaje ≥ 0.35).
- [x] Ciclo de auto-mejora (`engine/extensions/retro.ts`). Detalles abajo.
- [x] Uso de computadora vía cua-driver (MCP). Ver "Control del escritorio".
- [x] El contador de costo suma el modelo principal, `claude_code` y los subagentes.
- [x] Markdown en el chat (`src/components/Markdown.tsx`): GFM, resaltado de código con botón copiar, enlaces que se abren en el navegador. El HTML crudo no se interpreta y las imágenes remotas no se cargan solas. Los paneles están aislados con `ErrorBoundary`.
- [ ] Empaquetar `engine/` como recurso de Tauri para el build de release.
- [ ] Pilas instalada aparte de la carpeta de desarrollo y un método para actualizarla con versiones probadas (decidido el 8 dic: más adelante, cuando falte menos trabajo). Hoy el acceso directo abre `src-tauri/target/debug/pilas.exe`: carga la interfaz de Vite (:1420; si no corre, p. ej. tras reiniciar la PC, Pilas lo arranca al abrir y lo cierra al salir, `devserver.rs`; cada cambio en desarrollo se recarga en vivo) y cada tarea nueva usa `engine/` del repositorio tal como esté. Propuesta: `AppData/Local/Programs/Pilas` con el exe de `tauri build --no-bundle` (interfaz adentro) + su copia de `engine/` (`engine_dir()` buscaría `<carpeta del exe>/engine`), el acceso directo apuntando ahí y `npm run instalar` con Pilas cerrada. *Arrancar con Windows* (F3.5) registra el exe con el que se activa: hoy el de desarrollo, que arranca su Vite al abrir; al instalarla aparte, desactivarlo y activarlo desde la copia instalada.
- [x] Proyectos, tareas en paralelo, rutinas y ruta (F1–F4 completas el 9 dic). Plan por fases con IDs de tarea y criterios de "hecho" en `docs/PLAN-PROYECTOS.md`; pantallas y flujos en `docs/UX-PROYECTOS.md`.
  - [x] F1: proyectos y tareas, una ejecución a la vez (pilas.db, pool de procesos, Inicio, Ctrl+K, bandeja de Windows). Los 7 criterios de «hecho» verificados (ver `docs/PLAN-PROYECTOS.md`).
    - [x] Punto A: base de datos y reglas de estado (`cargo test --lib`).
    - [x] Punto B: el chat corre sobre el pool como "una tarea": Pi arranca con el primer mensaje (no al abrir), se apaga sin uso y se reanuda al escribir; al abrir se reabre la última tarea leyendo su sesión del disco; las sesiones viejas se importaron como tareas hechas. Prueba con Pi real: `cargo test --lib -- --ignored pool_con_pi_real --nocapture` (~40 s, ~$0.015 con glm-5-turbo). Falta la prueba visual de una conversación en la ventana.
    - [x] Punto C: navegación. Barra lateral con puntos vivos (● trabajando, número = te necesita); Inicio (Necesita tu atención con permisos y preguntas que se responden ahí, En curso, Hoy, Recientes); Proyecto › Tareas en lista agrupada o tablero (arrastrar entre Backlog, Siguiente y Hechas), alta rápida, ☀ para hoy, mover; Tarea con encabezado (estado, «hecho cuando», fecha, notas, proyecto, intento, modelo, permisos), ▶ Ejecutar (el contexto de la tarea va en el primer mensaje), Aceptar / Pedir cambios / Otro intento / Descartar, continuar conversaciones hechas o importadas; Ctrl+K con *Hazlo ahora* / *Al backlog* y proyecto sugerido por el texto. Probado en una instancia aislada por CDP (`scripts/ui/`).
    - [x] Punto D: bandeja de Windows (cerrar = ocultar, Abrir/Salir, una sola instancia, `--salir`); títulos automáticos con el modelo barato; Proyecto › Notas y skills y Ajustes leídos del disco (memoria, skills, retrospectivas, modelos y permisos globales) y modelo y permisos por proyecto; los permisos de una tarea ya no cambian los globales; instancias de prueba marcadas y con agente aislado.
  - [x] F2: varias a la vez. Puntos de control E–H en `docs/PLAN-PROYECTOS.md`; criterios 1–7 verificados.
    - [x] Punto E: turnos y pool a 4. Repartidor de turnos entre procesos (cupo por modelo, un modelo local, un escritorio; un proceso que muere suelta todo) y admisión (4 a la vez en Ajustes, *a la vez* por proyecto, una por repositorio git, tus tareas antes que las rutinas); la tarea en cola dice por qué espera. Criterios 1, 5 y 6 verificados con Pi real: 8 a la vez con glm-5.4 sin un 1302; matar un proceso con el turno tomado lo libera en 0.5 s; nunca dos usando el escritorio ni dos con modelo local.
    - [x] Punto F: embeddings compartidos, retro disparada por Rust, bandeja de avisos con notificaciones, escrituras concurrentes. Criterios 3 (1813 MB con 4 trabajando) y 4.
      - [x] F2.3: un solo servicio de embeddings para todos los procesos (4 tareas: de 2860 MB a 1353 MB), con respaldo local.
      - [x] F2.4: retrospectiva al terminar cada ejecución, una a la vez y sin repetir; Proyecto › Historial; el botón *retrospectiva* ya no despierta a Pi.
      - [x] F2.10: `skills/.usage.json` con candado y escritura atómica (antes se perdían usos y podía borrarse); reclamo de la retrospectiva por sesión; las notas nuevas de otro proceso se encuentran por significado sin reiniciar.
      - [x] F2.5: Inicio responde todo ahí mismo (permisos, preguntas con opciones o texto, preguntas al final del turno); avisos de Windows solo para pregunta, permiso y falla, juntos si llegan seguidos, con clic a Inicio; con la ventana al frente avisa la app. Criterio 4.
    - [x] Punto G: cola de cambios por archivo (sin copias aisladas) y revisión completa.
      - [x] F2.6: varias tareas en el mismo repositorio; una escritura a la vez por archivo, nadie pisa versiones que no vio, git no descarta cambios de otra tarea, diario y copias de cada cambio, Tarea › archivos cambiados. Al probarlo con procesos reales se arreglaron: «database is locked» en la memoria al arrancar varios Pi a la vez, reintento del arranque con el mensaje original, error con código y stderr, `settings.json` escrito con candado y de forma atómica.
      - [x] F2.7: Tarea › Resultados (resumen, diferencias por archivo, documentos nuevos, capturas); deshacer o volver a aplicar cada intento (todo o por archivo) sin llevarse lo que otros cambiaron después; *Otro intento* con un modelo o con Claude Code, desde cero o encima; *Quedarme con este intento*; *Descartar* deshaciendo o conservando. Claude Code entra a la cola de cambios con sus hooks.
    - [x] Punto H: plan y paso actual, ejecutar en paralelo, costos, chat virtualizado.
      - [x] F2.8: `task_plan` → panel Plan de la Tarea y «2/5 paso · lo que hace» en Inicio y Proyecto (+128 tokens).
      - [x] F2.9: costo propio de cada intento (sin contar dos veces la conversación que continúa; Claude Code y subagentes incluidos) en Tarea, Proyecto y Ajustes › Gasto; «Mientras no estabas» en Inicio; selección múltiple y *Ejecutar en paralelo*; chat con ventana (1100 mensajes: abrir 584 → 85 ms, cada fragmento 71 → 8 ms).
  - [x] F3: rutinas. Los 4 criterios de «hecho» verificados con el exe y glm-5-turbo (ver `docs/PLAN-PROYECTOS.md`).
    - [x] F3.1–F3.2: `routines` + `scheduler.rs` (cron local con `croner`, prioridad baja en la misma cola); intérprete de frases en español con pruebas y selector de días y hora que escribe la frase (410 combinaciones entendidas sin dudas).
    - [x] F3.3–F3.4: sin supervisión con «solo mirar» (por defecto) o «seguro»; lo negado queda en el aviso con *Permitir y repetir*; resultado en Inicio con *Crear tarea*, archivo opcional en `Rutinas/`, historial de corridas y aviso dentro de la tarea de cada corrida.
    - [x] F3.5–F3.7: corridas perdidas (una vez al abrir o saltar); arrancar con Windows oculta en la bandeja; pausar todas desde la bandeja o la vista; atajo global para la captura rápida (Ctrl+Alt+Espacio, configurable); *Probar ahora*; Proyecto › Rutinas; Ctrl+K › *Programar…*.
    - [x] Cierre: «tú primero» probado con Pi real (cola y turnos); la bandeja probada con su menú real (`bandeja.ps1`); «solo mirar» revisado: leía mal las comillas y dejaba pasar opciones que escriben o ejecutan (61 casos nuevos); desactivar *Arrancar con Windows* ya no deja `StartupApproved\Run` en el registro; riesgos que quedan en `docs/AUDITORIA.md`.
  - [x] F4: ruta y avance (hitos Ahora/Siguiente/Después, "planifica conmigo", revisión semanal).
    - [x] F4.1–F4.2: hitos (`roadmap.rs`, migración 7) con avance hecho/total; el avance de Ahora en el encabezado del proyecto; Proyecto › Ruta con tres columnas, arrastrar hitos entre columnas y tareas a un hito o a «Sin hito» (con su alternativa sin ratón), cerrar y reabrir hitos; el hito en la Tarea y en la lista y el tablero; exportar la ruta a Markdown (copiar o `RUTA.md`). Sin `@dnd-kit`: el arrastre nativo del tablero alcanzó.
    - [x] F4.3: «Planifica conmigo» (Ruta › 🗺): una conversación de planeación con la ruta de hoy y sus ids; `plan_propose` (`engine/extensions/roadmap.ts`) solo existe ahí (+531 tokens en esa conversación, 0 en las demás); la propuesta queda en `proposals` y se aplica toda o lo que marques, desde la Ruta o desde la conversación; si la ruta cambia, el siguiente mensaje lleva la nueva. Probado con GLM-5.4: de una lluvia de ideas salieron 8 hitos y 28 tareas, aplicados con un clic (criterio 1).
    - [x] F4.4: revisión semanal, una rutina global (`routines.kind = review`) que se sugiere en la Ruta (*Activar* · *Ahora no*) y en Rutinas: viernes 17:00, solo mirar, si la PC estaba apagada corre al abrir (criterio 3). Su mensaje lleva, por proyecto con ruta o con movimiento, lo cerrado en la semana, los resúmenes de la retrospectiva, lo que lleva 2 semanas sin moverse y la ruta con ids; propone con `plan_propose` uno por proyecto (`project` obligatorio). Las propuestas llegan a la Ruta de cada proyecto y el aviso de Inicio lleva a revisarlas; cuando ya no queda ninguna abierta, el aviso se va. Probado con GLM-5.4 en la instancia de prueba: 3 propuestas en ~2 min y $0.06–0.08. Los avisos de Inicio ya no muestran las marcas de Markdown.
    - [x] F4.5: buscar tareas (Ctrl+K) con el índice de texto completo (FTS5, migración 7): sin acentos ni mayúsculas, cada palabra como prefijo y en cualquier orden, también en notas y «hecho cuando»; por relevancia (el título pesa más y la palabra completa más que el prefijo) y también lo que contenga el texto tal cual. Si salió por las notas, el resultado muestra el pedazo. Exportar la ruta a Markdown ya estaba (F4.1–F4.2).
    - [x] Cierre: las tres de GLM (`pool_con_pi_real`, `turnos_con_pi_real`, `ocho_a_la_vez_sin_1302`) más `planifica_conmigo` y `revision_semanal`; `turnos_con_pi_real` falló una vez esperando un estado (tiempos del proveedor) y pasó en las dos repeticiones. Riesgos en `docs/AUDITORIA.md` › Ruta y propuestas.
  - [ ] Mejoras tras F4 (pedidas el 9 dic; lo que queda abierto, en `docs/AUDITORIA.md`):
    - [x] Tareas rápidas: en General, Enter empieza la tarea ya y abre su conversación (Ctrl+Enter la guarda en el Backlog); en un proyecto, Enter la guarda, Ctrl+Enter la manda a Siguiente y Alt+Enter o *▶ Empezar* la empieza. La caja crece (Shift+Enter: otra línea) y un texto largo queda como instrucciones, con título automático (antes todo el texto se volvía el título).
    - [x] Vigilante: si el modelo no manda nada en 5 min mientras Pilas lo espera (15 con un modelo local: cargarlo o prellenar un contexto largo no manda nada), el turno se cancela y la tarea queda fallida con el motivo y aviso en Inicio (una rutina, en su aviso); su lugar se libera y se le puede volver a escribir. No cuenta mientras trabaja una herramienta, te pregunta algo o espera turno. Prueba `vigilante_proveedor_colgado` (Pi real con un modelo falso que se cuelga).
    - [x] Limpieza al abrir Pilas: las corridas de rutina de más de 30 días que no pasaste a tarea se borran con su conversación, sus cambios y sus avisos ya vistos (se quedan las que tienen un aviso sin ver o una propuesta abierta), y también las propuestas resueltas de esa edad. Tus tareas nunca se borran por aquí, y los resultados que las rutinas guardaron en `Rutinas/` se quedan.
    - [x] La revisión semanal recuerda lo que no aceptaste: al aplicar solo parte de su propuesta o descartarla, lo no marcado se guarda (`result.declined`) y las revisiones de las 5 semanas siguientes lo reciben por proyecto, con la instrucción de no volver a proponerlo salvo que algo haya cambiado. Lo que no marcas en «Planifica conmigo» no cuenta (ahí suele ser «después», no «no»).
    - [x] Subagentes: reciben las lecciones de la memoria relevantes para su tarea (al final de lo que les pide `Agent`, como `claude_code`), y el prompt que heredan del agente principal ya no trae las líneas de herramientas que no tienen (`claude_code`, `memory_*`, `skill_manage`, `task_plan`, `SubagentWorkflow`): ~315 tokens menos por llamada de un general-purpose y ninguna invitación a herramientas que no existen para él. Lo hace el guardián, que corre en los dos lados (`engine/lib/subagent-prompt.ts`; prueba sin modelo `node engine/scripts/subagent-prompt-test.ts` con un prompt real capturado).
    - [x] El guardián lee los scripts que se ejecutan (`bash x.sh`, `python x.py`, `powershell -File x.ps1`…): su contenido pasa por las mismas reglas que un comando, así que un script guardado en un skill ya no esconde un `rm -rf` o un `git push` (en *seguro* pregunta «… (lo hace el script x.sh)» con el renglón). Probado en vivo: con el permiso negado, el script no corrió.
    - [x] Títulos automáticos: si el modelo barato falla, se vuelve a pedir a los 30 s y a los 3 min, y el título provisional ya se lee bien (primera frase o cortado en una palabra, no a media palabra).
    - [x] Una herramienta que espera tu permiso lo dice en su tarjeta («esperando permiso») en vez de contar tiempo, y esa espera no entra en su duración.
    - [x] Buscar dentro de las conversaciones: Ctrl+K también encuentra lo que dijeron tú y Pilas (grupo «En conversaciones», con el pedazo y quién lo dijo), sin acentos, por prefijos y en cualquier orden. Índice en `pilas.db` (migración 8, `sessions::index_conversations`): al abrir Pilas se ponen al día las conversaciones nuevas o cambiadas y cada turno agrega la suya. No entran herramientas, razonamiento, subagentes ni corridas de rutina.
  - [ ] F5: interfaz nueva con un sistema de diseño (iterada en maquetas v1–v15 en `C:\Users\fabia\dev\pilas-diseno`; decisiones y fases en `docs/UX-INICIO-Y-NAVEGACION.md`).
    - [x] F5.1: sistema de diseño en código (`src/ui/`, sin dependencias nuevas): tokens de color, sombra (una sola luz, arriba a la izquierda) y movimiento; botones neumórficos con su carril; etiquetas y contadores planos y teñidos (ámbar si algo te necesita, azul lo que corre, gris lo demás); avisos abajo con «Deshacer» (5 s o Ctrl+Z) o con una acción; ayudas propias con su atajo; íconos. Con «reducir animaciones» de Windows, nada se anima. El menú es un panel de orilla que va de completo (232 px) a sus íconos (56 px) con Ctrl+B, un clic en su asa o jalándola, y nunca desaparece; en ventanas de menos de 900 px se queda en sus íconos y sale completo encima, con velo (Esc, un clic afuera o elegir algo lo recogen). Pilas recuerda cómo dejaste cada panel.
    - [x] F5.2: Inicio nuevo. «Necesita tu atención» agrupa por proyecto en el orden del menú, con tarjetas de anatomía fija y acciones con nombre de resultado (*Permitir*, *Responder*, *Marcar hecha*, *Reintentar*, *Revisar propuestas*); el resultado se ve en su lugar y la tarjeta se cierra. La × y «Marcar hecha» se deshacen (`inbox_reopen`, `run_reopen`: solo el último intento). Teclado: ↑/↓ o J/K, Enter abre, Supr quita, Esc suelta. Desde 1700 px de ancho, el aviso completo a un lado. «Ahora» (Ctrl+Alt+B): lo que trabaja con su reloj y la barra de su plan (ámbar y quieta si espera tu permiso), lo de hoy (o *Elegir de Siguiente*) y lo reciente; sale de la pantalla y deja una pestaña con el número de lo que corre. Probado en la instancia de prueba por CDP a 860, 1040, 1280, 1670 y 1760 px, con y sin animaciones.
    - [ ] F5.3: conversación con UI generativa (una tarjeta por tipo de trabajo y una línea de estado).
    - [ ] F5.4: Proyecto, Tarea, Ruta, Rutinas y Ajustes con el mismo sistema (hoy conservan su estilo de `App.css` dentro de la estructura nueva).
