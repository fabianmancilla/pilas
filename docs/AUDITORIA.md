# Auditoría (8 dic 2026)

Revisión de huecos, máquinas de estado implícitas y preparación para lo que sigue.

## Corregido en esta revisión

| Hueco | Evidencia | Arreglo |
|---|---|---|
| La retrospectiva revisaba sesiones de **subagentes** como si fueran del usuario | episodio `yaks4m` salió de `Explore#…` | `retro.ts` las detecta (`parentSession` o nombre `Tipo#xxxxxxxx`) y las marca `skipped: subagente` (probado) |
| Al reiniciar Pi, el `exited` tardío del proceso viejo podía marcar como detenido al nuevo | canales distintos, mismo reducer | `bridge.ts`: solo el canal del arranque más reciente entrega eventos; `starting` cierra lo que quedó abierto |
| "Sesión nueva" dejaba el panel de subagentes y la cola de la sesión anterior | `clear` solo limpiaba items | también limpia `subagents` y `queue` |
| SQLite sin `busy_timeout`: dos procesos (app + pruebas) fallaban con `SQLITE_BUSY` | | `PRAGMA busy_timeout = 5000` |
| `projectRoot` copiado en 3 archivos (riesgo de claves de proyecto distintas) | memory.ts, retro.ts | todos importan `lib/project.ts` |
| (F1 D) Los permisos elegidos en el encabezado de una **tarea** cambiaban el modo **global** (`permissions.json`) | en la instancia de prueba el global pasó a «auto» sin tocar Ajustes | `/pilas-permissions <modo> --sesion` cambia solo esa conversación; el global solo se cambia en Ajustes. Probado en la UI y en `pool_con_pi_real` (el archivo global no cambia) |
| (F1 D) Los paneles de memoria, skills y retro mostraban la última foto que publicó algún proceso | sin proceso vivo, no estaban al día | Proyecto › Notas y skills y Ajustes leen y cambian el disco desde Rust (`knowledge.rs`), sin Pi; la tarea solo muestra lo recordado en el último turno |
| (F1 D) `npm run smoke` no terminaba después de responder | exit 124 con `timeout`, después de `agent_settled` | `process.exit()` tras matar el árbol de Pi: sale en ~5 s |
| (F2.6) Con varios Pi arrancando a la vez, la memoria (`memory.db`) respondía «database is locked» y Pi moría al arrancar (código 1); la tarea quedaba *falló* | 7 de 18 arranques simultáneos en un agente nuevo (`repro-arranque`); también posible con la base real | `busy_timeout` desde la apertura, esquema y migraciones en una transacción `BEGIN IMMEDIATE` con reintentos: 36 de 36 arranques |
| (F2.6) Un Pi que moría al arrancar dejaba la tarea fallida sin reintentar, y la recuperación (de otra ruta) mandaba «te interrumpieron» a una conversación vacía | carrera entre `launch` y `on_exit` | si muere antes de recibir el mensaje, `launch` reintenta 2 veces con el mismo mensaje; al rendirse, el error dice el código y las últimas líneas de stderr (`arranque_que_falla`) |
| (F2.6) `settings.json` del agente se reescribía en cada arranque sin candado ni de forma atómica | varios arranques a la vez | candado + temporal y `rename` (`pi.rs::write_atomic`) |
| (F2.6) `git stash` a secas y `git checkout .` en medio de un comando no preguntaban en *seguro* | se llevaban los cambios sin commit de todos | reglas en `policy.ts`; además se frenan en cualquier modo si hay cambios sin aceptar de otra tarea |
| (F2 E) El candado de un modelo local y el del escritorio eran por proceso | con varios procesos Pi no protegían nada | repartidor de turnos en Rust (`broker.rs`) para todos los procesos y subagentes; pruebas multiproceso sin cargar modelos (`un_modelo_local_a_la_vez`, `un_escritorio_a_la_vez`) |
| (F2 E) z.ai rechazaba la 7.ª y la 8.ª petición simultánea a GLM-5.4 (429/1302) | `bench/pool/concurrencia.mjs` | turnos por modelo (z.ai: 5, ajustable) y 5 reintentos de Pi si el usuario no fijó otros: 8 a la vez sin un 1302 (`ocho_a_la_vez_sin_1302`) |
| (F2 E) Una tarea en cola decía «Arrancando…» aunque esperara minutos | con límite 1 | la cola dice por qué espera (`admission.rs`) en Tarea, Inicio y Proyecto; el límite sube a 4 |
| (F1 D) La instancia de prueba era idéntica a la ventana real | dos ventanas «Pilas» a la vez | título «Pilas · PRUEBA (datos aparte)», etiqueta PRUEBA en la barra, tooltip «Pilas (prueba)» y carpeta del agente propia (`PILAS_AGENT_DIR`) |

## Máquinas de estado implícitas

| Dónde | Estados | Riesgo |
|---|---|---|
| Proceso Pi (`pi.rs` + `store.status`) | stopped → starting → idle ⇄ working → stopped | No hay estado *caído*: si Pi muere, la UI queda en "detenido" y la conversación no se reanuda. Transiciones repartidas entre Rust, `App.start()` y el reducer. |
| Turno (items `streaming`, tools `running`) | se infiere de eventos | Depende de `lastStreaming()`; si se pierde un `message_start`, el texto no tiene dónde ir. Aceptable. |
| Subagentes (`pilas-bridge.ts`) | estados de pi-subagents + polling on/off | El polling se apaga solo; correcto. |
| Retrospectiva (`retro.ts`) | `running`/`last` en memoria + tabla `retros` | Sin "en curso" en la base: dos procesos pueden revisar la misma sesión a la vez. |
| Embeddings | idle → loading → ready / error | Con error cae a búsqueda por palabras. Correcto. |
| Diálogos de extensiones | cola + `window.confirm/prompt` | Bloquea toda la ventana mientras está abierto. No sirve para aprobar acciones de escritorio. |

**Recomendación:** formalizar solo la del proceso Pi (enum + transiciones en un solo lugar, con *caído → reiniciando → reanudado*). Las demás están bien como están.

## Pendiente, por prioridad

### Alta (antes de control de escritorio) — ✅ hecho (ver "Guardián" en el README)
1. **Permisos:** `bash`, `write`, `edit` y `claude_code` (acceptEdits) corren sin aprobación. Pi permite bloquear con el hook `tool_call` → extensión `permissions.ts` + diálogo de aprobación no bloqueante en la UI.
2. **El escritorio es un recurso único:** hasta 4 subagentes en paralelo podrían pelear por mouse y teclado. Dar las herramientas de computer use solo al agente principal (o un "turno" exclusivo).
3. **Modelos locales en paralelo:** `maxConcurrent` es global, no por proveedor. Dos subagentes con modelos locales pesados pueden congelar Windows (ya pasó). Limitar a 1 local a la vez.
4. **Recuperación tras caída:** reabrir la última sesión (`switch_session`) y recargar el chat (`get_messages`).

### Media
- (nuevo) Un script guardado en un skill oculta sus comandos al guardián (`bash script.sh` no coincide con las reglas). Mitigación actual: escribir en `scripts/` siempre pide permiso y muestra el contenido. Idea: re-clasificar el contenido del script al ejecutarlo.
- (nuevo) Los subagentes heredan secciones del prompt que mencionan herramientas que no tienen (`claude_code`, `memory_*`, `tool_search`): gastan tokens y los confunden. Revisar `prompt_mode` de pi-subagents.
- (nuevo) Mientras una herramienta espera permiso, su tarjeta cuenta tiempo como si estuviera corriendo; mostrar "esperando permiso".
5. Los subagentes **no cargan las extensiones de Pilas** (Pi solo pasa `-e` a la sesión principal; verificado con sonda): no reciben lecciones. Inyectarlas en la tarea como se hace con `claude_code`.
6. Escritores en paralelo sobre el mismo repo sin aislamiento → ✅ (F2.6) cola de cambios por archivo: también aplica a los subagentes (el guardián corre dentro de ellos; `subagente_en_la_cola_de_cambios`), sin worktrees.
7. El chat re-renderiza todo en cada token: sesiones largas se volverán lentas (memo + virtualización).
8. Sin vigilante: si el proveedor se cuelga, "trabajando" no termina solo (existe *Detener*).

### Antes de permitir más de una ejecución a la vez (plan F2, `docs/PLAN-PROYECTOS.md`)
- ✅ (F2 E) `LocalModels` (un modelo local) y el dueño del escritorio son candados **por proceso** (globalThis): con varios procesos Pi no protegen nada. → repartidor de turnos en Rust (F2.1).
- ✅ (F2 E) z.ai acepta ~6 peticiones simultáneas en GLM-5.4; la 7.ª y la 8.ª fallaron con 429/1302 aun tras los reintentos de Pi (medido con `bench/pool/concurrencia.mjs`). → turnos por modelo (F2.1).
- La puesta al día de la retro corre en cada proceso al iniciar sesión: dos procesos del mismo proyecto revisarían las mismas sesiones. → la dispara Rust, una a la vez (F2.4).
- `.usage.json` de skills se escribe sin bloqueo entre procesos. → escritura atómica (F2.10).
- Desde el punto B la puesta al día de la retro corre en **cada arranque de proceso**, también al reanudar una tarea tras 10 min sin uso, y puede revisar la propia sesión en pausa (lecciones con dedupe por embeddings; solo sesiones con ≥2 turnos). Aceptable con una ejecución a la vez; → la dispara Rust al terminar cada ejecución (F2.4, `PILAS_RETRO_CATCHUP=0`).
- ✅ (F2 E) Con límite 1, si el usuario empieza otra tarea mientras una trabaja, la nueva queda *en cola* hasta que la anterior termine (se ve en el estado). → F2 sube el límite (4) y la cola dice por qué espera.
- ✅ (F2.6) ~~En automático, dos tareas del mismo repositorio git van una tras otra hasta las copias aisladas.~~ Sin copias aisladas: entran juntas y la cola de cambios por archivo ordena lo que coincida.
- (F2.6) Lo que la cola de cambios NO cubre: comandos de bash que escriben archivos (`sed -i`, formateadores, scripts) no toman el turno del archivo (sí los frena después la regla de no sobrescribir lo no visto, y git no descarta cambios de otra tarea) y no quedan en el diario (no se ven en Resultados ni se deshacen; lo mismo los de Bash de Claude Code); una lectura parcial (`offset/limit`) cuenta como «visto»; las copias son de archivos de hasta 2 MB (más grandes: solo hashes, sin diferencias ni deshacer). ✅ (F2.7) `claude_code` ya entra a la cola con sus hooks (Edit/Write/MultiEdit/NotebookEdit); si sus hooks no responden (Pilas cerrada a medias), Claude Code sigue sin turno ni diario para ese cambio.
- (F2.6) Que dos tareas cambien el mismo archivo sin pisarse no garantiza que juntos tengan sentido (p. ej. ambas renombran la misma función distinto). Por eso la tarea avisa «⚠ también lo cambió otra tarea»: revisarlo al aceptar.
- ✅ (F2.7) ~~*Descartar* no deshace los cambios en archivos.~~ Pregunta: deshacerlos (todos los intentos de la tarea, del último al primero) o conservarlos.
- (F2.7) Deshacer o volver a aplicar sobre la versión de hoy usa contexto como `patch` (fuzz ≤ 2): si otro cambió las líneas de al lado, igual se aplica; si cambió esa misma parte, no se toca el archivo y se dice («cambió después»). Una línea igual en otro lado nunca recibe el cambio sin contexto (solo en su lugar exacto). Riesgo que queda: un bloque con contexto repetido en el archivo (p. ej. plantillas iguales) va al más cercano a donde estaba.
- (F2.7) Si deshaces los cambios de un intento que sigue en revisión y luego le *Pides cambios*, el agente no sabe que se deshicieron: su `edit` falla (el texto ya no está) o el guardián le pide releer; díselo en el mensaje.
- (F2.7) *Quedarme con este intento* sabe sobre qué intentos se construyó cada uno por `runs.from_scratch` (lo calcula Rust al crearlo: no había cambios de intentos anteriores aplicados). Los intentos de antes de la migración 4 cuentan como «encima del anterior».
- (F2.7) Los intentos con Claude Code: el modelo de la ejecución le pasa el trabajo y no edita (instrucción en el primer mensaje, no una regla del guardián).
- (F2.6) La Pilas de uso diario carga el motor (`engine/`) del repo en cada proceso nuevo aunque su Rust sea de antes. Todo lo nuevo del protocolo debe activarse solo si el pool lo entiende: la cola de cambios espera `PILAS_CHANGES_DIR` (si no, una consulta `pilas:consulta` llegaría como pregunta al usuario).
- (F2 E) Con 4 trabajando, cada proceso carga su propio embedder (~320 MB de ~710 MB): ~2.8 GB hasta los embeddings compartidos (F2.3; criterio 3 pide ≤ 2.3 GB).
- (F2 E) «Tus tareas antes que las rutinas» solo está probado en la tabla de `admission.rs`: las rutinas llegan en F3.
- (F2 E) Si otra app usa la misma clave de z.ai al mismo tiempo, el cupo de 5 puede no bastar; quedan los 5 reintentos de Pi y el aviso «reintentando n/5» en la tarea.
- Desde F1 D, memoria y skills se leen y cambian desde Rust sin despertar procesos. Solo «Revisar ahora» (`/pilas-retro`) en una tarea con el proceso apagado lo despierta (~2 s, ~710 MB) hasta el siguiente apagado por inactividad.
- Al **continuar** una conversación (tarea hecha o importada), Pi reporta tokens y costo de toda la sesión: el intento nuevo incluye los anteriores de esa sesión (la etiqueta lo dice). Sumar costos por tarea los contaría dos veces. → guardar la línea base al reanudar (F4, avance y costos).
- Con la ventana a menos de ~1020 px de ancho, la Tarea oculta el panel lateral (Trabajos, subagentes, lo recordado); las herramientas siguen visibles dentro del chat.
- (F1 D) Borrar una nota en Notas y skills vale al instante, también para un proceso vivo (cada búsqueda lee la base). Un skill nuevo, mejorado o borrado se nota desde la siguiente conversación, porque Pi descubre los skills al arrancar.
- (F1 D) Si el modelo barato falla (sin saldo 1113, sobrecarga…), la tarea se queda con el título provisional (su primera línea, recortada) y el error solo va al log.
- (F1 D) El menú de la bandeja (*Abrir Pilas*, *Salir*) no se probó con un clic real, porque CDP no llega al área de notificación. Llama a las mismas funciones que sí se probaron: `show_main` al abrir Pilas otra vez y `request_quit` con `pilas --salir`.
- Diálogos de texto libre (`input`/`editor`) no se responden desde Inicio: «Responder» abre la tarea. Permisos y preguntas con opciones sí.
- El arrastre del tablero se probó con eventos sintéticos por CDP, no con el ratón real (falta la prueba manual).

### Empaquetado
9. `engine_dir()` usa la ruta del código fuente; `node` y Git Bash se toman del sistema; `node_modules` pesa 623 MB (onnxruntime-node 288 MB con binarios de otras plataformas); el modelo de embeddings no se descarga solo en el primer arranque.
10. (F1 D) La Pilas de uso diario es el build de desarrollo: carga la interfaz de Vite (:1420) y recibe en caliente cada cambio de React, aunque su Rust sea de antes. Si se agregan o cambian comandos de Tauri, falla hasta reiniciarla (Salir y volver a abrir). Empaquetar (punto 9) lo elimina.

## ¿Lista la arquitectura para lo que sigue?

- **Control de escritorio:** la base sí. Pi trae MCP nativo (`pi-mcp`, exposición diferida vía `tool_search` = 0 tokens hasta usarse) y pasa imágenes de las herramientas al modelo; `glm-5.4` y `glm-5.3-flash` aceptan imágenes (los locales no). Faltan los puntos 1–3.
- **Versión empaquetada:** falta el punto 9.
- **Local + remoto a la vez:** Pi lo soporta; falta el punto 3.
