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
7. ✅ (F2.9) ~~El chat re-renderiza todo en cada token: sesiones largas se volverán lentas.~~ Chat con ventana (`ChatWindow`) y `memo` por mensaje: con 1100 mensajes, abrir pasó de 584 a 85 ms y cada fragmento de 71 a 8 ms.
8. ✅ (9 dic) ~~Sin vigilante: si el proveedor se cuelga, "trabajando" no termina solo.~~ `Pool::watch_stalls` (cada 30 s): una ejecución `working` que espera al modelo (turno abierto, sin herramientas ni diálogos) y cuyo proceso no manda nada en 5 min (15 con modelo local) queda fallida con el motivo, aviso en Inicio o en el de su rutina, y Pi aborta el turno (si no contesta en 20 s, se cierra su proceso). Lo que no cubre: una herramienta colgada (un `bash` que nunca termina, un subagente cuyo modelo se colgó) sigue hasta *Detener*; los tiempos de espera del cliente HTTP de Pi y sus reintentos pueden hacer que un proveedor lento falle antes por su cuenta (no se midió con un proveedor real colgado).

### Antes de permitir más de una ejecución a la vez (plan F2, `docs/PLAN-PROYECTOS.md`)
- ✅ (F2 E) `LocalModels` (un modelo local) y el dueño del escritorio son candados **por proceso** (globalThis): con varios procesos Pi no protegen nada. → repartidor de turnos en Rust (F2.1).
- ✅ (F2 E) z.ai acepta ~6 peticiones simultáneas en GLM-5.4; la 7.ª y la 8.ª fallaron con 429/1302 aun tras los reintentos de Pi (medido con `bench/pool/concurrencia.mjs`). → turnos por modelo (F2.1).
- ✅ (F2.4) ~~La puesta al día de la retro corre en cada proceso al iniciar sesión: dos procesos del mismo proyecto revisarían las mismas sesiones.~~ La dispara Rust al terminar cada ejecución, una a la vez (`retro.rs`), y una sesión tiene un solo reclamo a la vez en la memoria (`retro_claims`).
- ✅ (F2.10) ~~`.usage.json` de skills se escribe sin bloqueo entre procesos.~~ Candado entre procesos + escritura atómica (`engine/lib/json-file.ts`): antes, con 6 procesos, se contaban 17 de 360 usos y un lector que lo veía a medias lo tomaba por vacío (y su siguiente escritura borraba los demás contadores).
- ✅ (F2.4) ~~Desde el punto B la puesta al día de la retro corre en **cada arranque de proceso**…~~ Los procesos del pool llevan `PILAS_RETRO_CATCHUP=0`; Rust pone al día al abrir Pilas (máximo 10 conversaciones de los últimos 7 días; las que ya están al día no llaman al modelo).
- (F2.4) La retrospectiva gasta una llamada al modelo barato por conversación terminada con ≥ 2 turnos (≈4K tokens de entrada); la primera vez que se abre la versión nueva, la puesta al día puede hacer hasta 10. Una conversación que sigue después se vuelve a revisar al terminar otra vez (el episodio se actualiza, no se duplica).
- (F2.4) El Historial muestra los episodios cuya clave de memoria es la del proyecto (raíz git de su carpeta): si dos proyectos de Pilas comparten repositorio, comparten historial.
- (F2.3) El servicio de embeddings escucha solo en 127.0.0.1 y exige el token que genera Pilas (va en el entorno de los procesos hijos: lo vería otro programa del mismo usuario que lea ese entorno). Si se cae 3 veces en 2 min, los procesos nuevos cargan su propio modelo (~540 MB más cada uno) hasta reiniciar Pilas.
- (F2.8) `task_plan` existe solo en la sesión principal (va con `-e`; los subagentes no lo ven). El plan es del intento: *Otro intento* empieza sin plan y *Pedir cambios* conserva el último hasta que el agente lo actualice. Si el agente no marca el último paso, en revisión se ve como pendiente (○), no en curso.
- (F2.5) Los avisos de Windows registran el nombre «Pilas» y su ícono en `HKCU\Software\Classes\AppUserModelId\com.fabia.pilas` (lo que haría un instalador; la instancia de prueba usa `….prueba`) y copian el ícono a `~/.pilas/pilas-avisos.png`. Al empaquetar con instalador, que lo haga el instalador.
- (F2.5) El clic en un aviso de Windows llega por el evento `Activated` del aviso mientras Pilas vive (sin activador COM): si Pilas ya no corre, el clic no la abre. Se recuerdan los últimos 30 avisos para su clic.
- (F2.5) «Ventana al frente» = visible, con el foco y sin minimizar (lo decide Rust). Dentro de WebView2, `document.hasFocus()` y `visibilityState` dicen «visible» aunque la ventana esté oculta: no usarlos para eso.
- (F2.5) Si Windows no le da el foco a Pilas al abrirse (otra app en uso), Pilas no está «al frente» y los avisos llegan por Windows aunque la ventana se vea.
- (F2.10) El candado de `.usage.json` espera de forma síncrona (bloquea ese proceso de Pi) hasta 5 s si otro lo tiene; uno de un proceso que murió se quita a los 3 s. Se tiene milisegundos, así que en la práctica no se nota.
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
- ✅ (F2.3) ~~Con 4 trabajando, cada proceso carga su propio embedder (~320 MB de ~710 MB): ~2.8 GB.~~ Un solo servicio de embeddings: 4 procesos + servicio = 1353 MB (cada proceso ~177 MB; el modelo y transformers.js/ONNX eran ~540 MB por proceso).
- ✅ (F3) ~~«Tus tareas antes que las rutinas» solo está probado en la tabla de `admission.rs`.~~ Con Pi real: `tus_tareas_antes_que_las_rutinas` (cola con un lugar: la rutina llegó antes y tu tarea entró primero; turnos con cupo 1: la rutina se formó antes y el turno fue para tu tarea). Quitando la prioridad, la prueba falla.
- (F2 E) Si otra app usa la misma clave de z.ai al mismo tiempo, el cupo de 5 puede no bastar; quedan los 5 reintentos de Pi y el aviso «reintentando n/5» en la tarea.
- Desde F1 D, memoria y skills se leen y cambian desde Rust sin despertar procesos. ✅ (F2.4) ~~Solo «Revisar ahora» (`/pilas-retro`) en una tarea con el proceso apagado lo despierta.~~ El botón *retrospectiva* de la Tarea va a la cola de Rust: no despierta ningún proceso de Pi.
- ✅ (F2.9) ~~Al **continuar** una conversación, Pi reporta el costo de toda la sesión: sumar por tarea lo contaría dos veces.~~ Cada intento guarda lo que ya llevaba la conversación (`cost_base`) y solo se cuenta lo suyo (`own_cost`).
- Con la ventana a menos de ~1020 px de ancho, la Tarea oculta el panel lateral (Trabajos, subagentes, lo recordado); las herramientas siguen visibles dentro del chat.
- (F1 D) Borrar una nota en Notas y skills vale al instante, también para un proceso vivo (cada búsqueda lee la base). ✅ (F2.10) Las notas nuevas de otro proceso (otra tarea, la retrospectiva) también entran con su vector en la siguiente búsqueda. Un skill nuevo, mejorado o borrado se nota desde la siguiente conversación, porque Pi descubre los skills al arrancar.
- (F1 D) Si el modelo barato falla (sin saldo 1113, sobrecarga…), la tarea se queda con el título provisional (su primera línea, recortada) y el error solo va al log.
- ✅ (F3) ~~El menú de la bandeja no se probó con un clic real.~~ `scripts/ui/bandeja.ps1` abre el menú real del ícono (el mensaje que manda el shell al soltar el clic) y elige con el teclado: *Abrir Pilas*, clic izquierdo, *Pausar/Reanudar rutinas* (el texto también cambia al pausar desde la vista) y *Salir* (si algo trabaja, la ventana pregunta; si no, sale). Solo falta el clic físico del ratón. UI Automation no ve las opciones (muda dibuja el menú): se leen con Win32.
- Diálogos de texto libre (`input`/`editor`) no se responden desde Inicio: «Responder» abre la tarea. Permisos y preguntas con opciones sí.
- El arrastre del tablero se probó con eventos sintéticos por CDP, no con el ratón real (falta la prueba manual).

### Rutinas sin supervisión (F3)
- «Solo mirar» es una lista de lo permitido, leída como la lee el shell: comillas, escapes y tramos; en PowerShell también los comandos dentro de `( )`, `$( )` y `{ }`, y a la derecha de `$x =`. Lo que no reconoce pide permiso, y sin supervisión se niega. Un shell completo no se puede leer perfecto, así que queda un riesgo: un programa de la lista con una opción que escribe o ejecuta y que no está prevista. Al cerrar F3 se revisó (61 casos en `policy-test.ts`): `git -c` / `--config-env` / `--exec-path` / `--output` / `grep -O`, `rg --pre`, `sed` con `w`/`e`/`-f`, `sort --compress-program`, `tree -o`, `less -o`, `file -C`, `date -s`, `curl --libcurl/--trace`, `wget -o/-e`, variables de entorno (solo `LANG`, `LC_*`, `TZ`, `NO_COLOR`…), `${…}`, `$'…'`, `{a,b}`, y en PowerShell `& …`, `[clase]::` (salvo `[math]`, `[datetime]`…), métodos que no son de texto o fecha (`.Delete()`, `.Replace()` de un archivo) y `$env:X =`. Antes, un `;` entre comillas partía el comando y se llevaba opciones a otro tramo, y `gci | % { rm $_ }` pasaba.
- Una rutina que lee páginas web puede encontrar instrucciones escondidas en ellas («prompt injection»). Por eso «solo mirar» es el predeterminado y lo negado espera tu aprobación. Darle «seguro» a una rutina que lee la web la deja escribir en el proyecto y correr comandos comunes sin que nadie mire.
- Una corrida ocupa uno de los lugares mientras trabaja: tus tareas pasan primero en la cola y en los turnos del modelo, pero no la interrumpen.
- Cada corrida deja una tarea oculta (`source = routine`) y su conversación en disco: una rutina cada hora deja 24 al día. Desde el 9 dic, al abrir Pilas se borran las de más de 30 días que no pasaste a tarea, con su sesión (`sessions::cleanup_old`; primero el archivo, para que la importación no la traiga de vuelta), salvo si tienen un aviso sin ver o una propuesta abierta; el historial de cada rutina muestra entonces solo el último mes. La retrospectiva no las revisa (necesita 2 mensajes tuyos y una corrida tiene 1), así que no gastan modelo.
- Al modelo no se le dice el modo de permisos (con «solo mirar» ni intentaba escribir y no quedaba nada que permitir): a una rutina que le falta un permiso le cuesta una corrida descubrirlo; lo negado queda en el aviso para *Permitir y repetir*.
- El archivo del resultado va a `Rutinas/` en la carpeta del proyecto: en un repositorio git aparece como archivo nuevo (agrégalo a `.gitignore` si no quieres versionarlo).
- *Arrancar con Windows* registra la ruta del exe con que se activó (hoy el de desarrollo, que arranca su Vite al abrir). Al mover la carpeta o instalar Pilas aparte, desactivarlo y volver a activarlo.
- El atajo Ctrl+Alt+Espacio es AltGr+Espacio en un teclado en español: en otras apps, AltGr+Espacio abre la captura de Pilas. Si otra app ya lo tiene, Windows no deja registrarlo y Ajustes lo dice.
- Con la PC apagada varios días, «una vez al abrir» corre una sola vez, no una por cada hora perdida. La hora es la local de Windows (croner): cambiar la zona horaria mueve las próximas corridas.

### Ruta y propuestas (F4)
- El modelo nunca cambia la ruta: `plan_propose` solo deja una propuesta, Rust la vuelve a acotar (15 hitos, 30 tareas por grupo, 50 para archivar) y nada cambia hasta que la aplicas. Al aplicar, lo que menciona por id se busca de nuevo (si ya no existe o es de otro proyecto, se salta y lo dice); archivar cierra las conversaciones terminadas de esas tareas.
- La herramienta solo existe donde se usa (planeación y revisión semanal, `PILAS_PROPOSE`): una conversación normal no la ve ni paga sus tokens (+531 en la planeación).
- La revisión semanal corre en *solo mirar* y no necesita abrir archivos: su mensaje ya trae la semana y la ruta. Cuesta una corrida por semana (con GLM-5.4: ~2 min, $0.06–0.08 con 6 proyectos de prueba) y toma hasta 8 proyectos (los de más movimiento). ✅ (9 dic) Ya sabe lo que no aceptaste en las revisiones de las últimas 5 semanas (lo no marcado o lo descartado, con ids) y se le pide no repetirlo salvo que algo haya cambiado; sigue siendo una instrucción al modelo, no una regla: si insiste, lo vuelves a desmarcar.
- Las propuestas resueltas (aplicadas, descartadas o reemplazadas) se borran a los 30 días, al abrir Pilas; las abiertas se quedan.
- Buscar (Ctrl+K) usa el índice FTS5 de las tareas (disparadores de la migración 7) más «contiene el texto», así que una búsqueda que no esté en el índice igual encuentra por título o notas. ✅ (9 dic) Las conversaciones también (migración 8: `messages` + `messages_fts`, rama activa, solo texto tuyo y de Pilas). Lo que queda: el texto se guarda otra vez en `pilas.db` (crece con las conversaciones); la primera vez que abre la versión nueva lee todas las sesiones (en segundo plano); los números con signos se parten («$1,840» se busca como «840»); lo de una rama abandonada o de un subagente no se encuentra.

### Empaquetado
9. `engine_dir()` usa la ruta del código fuente; `node` y Git Bash se toman del sistema; `node_modules` pesa 623 MB (onnxruntime-node 288 MB con binarios de otras plataformas); el modelo de embeddings no se descarga solo en el primer arranque.
10. (F1 D) La Pilas de uso diario es el build de desarrollo: carga la interfaz de Vite (:1420) y recibe en caliente cada cambio de React, aunque su Rust sea de antes. Si se agregan o cambian comandos de Tauri, falla hasta reiniciarla (Salir y volver a abrir). Empaquetar (punto 9) lo elimina. Desde el 9 dic, si Vite no corre (p. ej. tras reiniciar la PC: la ventana se quedaba en «localhost rechazó la conexión»), Pilas lo arranca oculto antes de mostrar la ventana y lo cierra al salir (Job Object, `devserver.rs`); si ya corría, lo usa sin tocarlo. Si la Pilas que lo arrancó sale mientras otra lo usa, esa otra se queda sin recarga en vivo hasta reabrirla: por eso `lanzar-prueba.mjs` arranca Vite aparte (salvo con `--sin-vite`) y la instancia de prueba nunca es su dueña.

## ¿Lista la arquitectura para lo que sigue?

- **Control de escritorio:** la base sí. Pi trae MCP nativo (`pi-mcp`, exposición diferida vía `tool_search` = 0 tokens hasta usarse) y pasa imágenes de las herramientas al modelo; `glm-5.4` y `glm-5.3-flash` aceptan imágenes (los locales no). Faltan los puntos 1–3.
- **Versión empaquetada:** falta el punto 9.
- **Local + remoto a la vez:** Pi lo soporta; falta el punto 3.
