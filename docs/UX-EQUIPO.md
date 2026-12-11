# Equipo: agentes y modelos (propuesta, 10 dic)

Aprobada por el usuario (10 dic: «me gusta todo, los precios no son necesarios»). Pedido del usuario (10 dic): «crear agentes y probarlos, seleccionar más modelos, detectar realmente los locales que hay (que corran sin LM Studio), que al darlos de alta optimice sus parámetros GLM-5.4, conectarnos al CLI de Claude Code para correr modelos de Claude, quitar de la lista modelos que no usamos». Maqueta: `pilas-diseno\Equipo v1.html`.

## Principio

Una sola vista para **quién hace el trabajo**: los agentes (qué hacen, con qué instrucciones y permisos) y los modelos (con qué cabeza). Se crea, se prueba y se ajusta en el mismo lugar, sin ir a archivos.

## Navegación

| Opción | A favor | En contra |
|---|---|---|
| Secciones dentro de Ajustes | ya existe | Ajustes es una página larga; probar un agente necesita espacio y volver seguido |
| Pestañas en Ajustes (General · Modelos · Agentes) | todo lo configurable junto | los agentes no son un ajuste: se crean, se prueban, tienen historial |
| **Vista «Equipo» en el menú (abajo, con Rutinas y Ajustes), pestañas Agentes · Modelos** ✅ | objeto de primera clase como Rutinas; lista → detalle igual que Proyecto → Tarea | una entrada más en el menú |
| Agentes por proyecto (pestaña del proyecto) | contexto del proyecto | la mayoría valen en todos; se cubre con «Vale en» |

Recomendación: «Equipo». Los modelos predeterminado y barato pasan de Ajustes › Modelos a Equipo › Modelos (Ajustes conserva un enlace).

## Agentes

- **Lista**: «Agente nuevo» arriba (una frase → GLM-5.4 escribe el borrador; o «Empezar en blanco»), luego «Tuyos» y «De serie» (General, Explorar, Planear: se personalizan haciendo tu copia). Cada fila: nombre, cuándo usarlo, modelo, qué puede hacer y su última prueba (o «sin probar»).
- **Detalle**: dos columnas que se desplazan por su cuenta: **Definición** (cuándo usarlo · instrucciones con tokens · modelo · pensamiento · qué puede hacer: Solo mirar / Editar archivos / Todo, con herramientas una por una · límite de pasos · vale en) y **Probar** (tarea de prueba, dónde —siempre una copia—, hasta 3 modelos para comparar, resultado por modelo con tiempo, costo, pasos, hallazgos y lo que intentó y no podía; «Usar este modelo»; pruebas anteriores con la versión de instrucciones).
- Guardar escribe `~/.pilas/agent/agents/<nombre>.md` (o `.pi/agents/` del proyecto) en el formato de pi-subagents; el modelo principal lo puede llamar desde la siguiente tarea y también se elige como «quién lo hace» en una tarea.
- Sin modales: borrador y cambios se marcan «sin guardar» en el encabezado; Eliminar con Deshacer.

## Modelos

- Arriba: predeterminado y barato, cuántos aparecen en los selectores, «Ver ocultos».
- Por proveedor (z.ai · Claude Code · En este equipo · Otros sin conectar), cada fila con interruptor (aparece o no en todos los selectores, subagentes incluidos = `enabledModels`), contexto, velocidad medida (locales) y uso en 30 días para decidir qué ocultar. Sin precios (decisión del usuario, 10 dic). Lo que no se puede usar dice por qué («no está en tu plan»), sin interruptor.
- **Claude Code**: Opus · Sonnet · Haiku. Elegirlo hace que la tarea entera la haga el CLI oficial (`claude -p` en stream-json), con sus pasos, permisos y costo en la conversación de Pilas. No se usa Claude como modelo dentro de Pi.
- **En este equipo**: los GGUF encontrados (`~/.lmstudio/models`, `~/.cache/huggingface`, `~/.pilas/models`, `D:\LLMs` si está conectado). «Dar de alta» en la misma fila: leer el archivo (arquitectura, contexto, herramientas, imágenes) → GLM-5.4 lee su ficha (temperatura y demás recomendados, avisos) → Pilas mide 2–4 configuraciones en tu equipo (contexto, caché, capas en GPU; descarta lo que no cabe) → una tarea corta con herramientas → «Queda así…» con «Dar de alta» o «Ajustar a mano». Corren con un llama.cpp propio de Pilas (versión fija, se pregunta antes de descargarlo), arrancan al usarse, se apagan a los 10 min y respetan «uno pesado a la vez».
- **Otros proveedores**: «Conectar» explica `login.cmd <proveedor>`; sus modelos llegan ocultos.

### Propuesta para «En este equipo» (11 dic, maqueta `pilas-diseno\Modelos locales v1.html`, por iterar)
- **Lista y página, como en Agentes.** Los modelos locales siguen en la pestaña Modelos (los interruptores viven en un solo lugar); el nombre abre su página («Modelos ›»). Se descartaron: abrir todo dentro de la fila (la tabla de mediciones empuja la lista), un panel lateral (a 1040 px se encima) y una pestaña aparte (partiría los interruptores en dos lugares).
- **Una sola fila para todos los proveedores**: interruptor · nombre con etiquetas · contexto · velocidad y memoria (solo locales) · uso en 30 días · ›. Etiquetas: imágenes, la aceleración elegida (MTP, DFlash2, n-gramas, adaptador) y «cuenta personal» solo cuando lo es.
- **«Ahora» arriba del grupo**: qué modelo está cargado, cuánta memoria usa de 32 GB, si una tarea lo usa y cuándo se descarga solo, con «Descargar ahora». Si una tarea lo usa, la confirmación va en la misma tarjeta («se detiene y queda para continuar después»), sin modal.
- **Falta el motor**: la primera fila lo dice con origen (lemonade-sdk), tamaño y «Descargar»; muestra descarga → huella SHA-256 → Defender → listo.
- **Página de un modelo**: «Queda así» (escribe, lee, memoria, contexto y la frase de la aceleración), «Lo que se midió» (cada configuración contra la de sin acelerar: idéntico / cambia / no cabe), «Archivos y de dónde vienen» (cada pieza con publicador, tamaño y huella), «Cómo lo usa» (lo de la ficha). Acciones: Medir otra vez, Ajustar a mano, y en «…» abrir carpeta, quitar de Pilas o borrar los archivos (a la Papelera).
- **En tu disco, sin dar de alta**: lo encontrado en las carpetas de modelos; las piezas de modelos ya dados de alta (adaptadores, borradores, lectores de imágenes) no se listan. «Dar de alta» abre la página del modelo con 5 pasos: de dónde viene → leer el archivo → ficha → medir (contexto que cabe y cada aceleración, descartando lo que cambia el texto) → una tarea corta → «Queda así» con Dar de alta / Ajustar a mano / Descartar. Sigue solo si sales; la fila dice en qué paso va.
- **Cuenta personal**: el primer paso se detiene y pregunta («Seguir de todos modos» / «Mejor no»). **No sirve**: el paso que falla dice por qué (p. ej. Q2_0 que b1404 no lee) y queda marcado en la lista.
- **LM Studio**: si sus modelos son los mismos archivos, el grupo lo dice y ofrece «Ocultar los 4».

## Fases

1. ✅ (10 dic) Modelos: lista, interruptores, predeterminado/barato, uso en 30 días y «Conectar» (abre una consola con `auth login`; la llave la pega el usuario).
2. ✅ (10 dic) Agentes: lista, editor, borrador con el modelo predeterminado (GLM-5.4) y banco de pruebas. Cómo quedó:
   - Archivos: `.md` de pi-subagents (`name` = tipo, `display_name`, `description`, `model`, `thinking`, `tools`, `max_turns`, `allowed_subagents`) más `pilas_permisos: mirar|editar|todo`. «Solo mirar» lo hace cumplir el guardián en los subagentes de ese tipo (niega sin preguntar lo que no sea mirar; `engine/lib/agent-file.ts`). Personalizar uno de serie = un archivo con su mismo nombre.
   - Probar (`engine/scripts/agent-test.mjs`): Pi en RPC con las instrucciones del agente como TODO el prompt (`--system-prompt`, `-nc`), sus herramientas y su pensamiento, en un clon aparte (`git clone --shared`, sin `origin`: ramas, stash, config y hooks propios; nada queda registrado en tu repositorio) con tus cambios sin guardar y tus archivos nuevos, o una copia sin lo pesado (máx. 300 MB / 20 000 archivos) o una carpeta vacía. Lo que pide permiso se niega y se reporta («Intentó lo que no podía»). Remotos en paralelo; locales de uno en uno, nunca junto a una tarea local ni a otra prueba local (turno local de pruebas que el pool también respeta). La prueba en curso se retoma al volver a la ficha. Resultados en `~/.pilas/pruebas-agentes/<nombre>/<fecha>/m<i>/` (sesión + `resultado.json`): respuesta, pasos, tokens, tiempo y archivos que cambió en la copia (huella antes/después). Sin costo en pantalla (decisión del usuario).
   - El tipo (`name`, el que guardan tareas, proyectos y rutinas como `agente/<name>`) se fija al crearlo: cambiar el nombre visible no lo cambia. Lo que Pilas no entiende del frontmatter (`enabled`, `skills`, `isolated`, `allowed_subagents` con lista) se conserva al guardar; `enabled: false` no se ofrece como «quién lo hace». Eliminar avisa qué proyectos y rutinas lo usaban. Los borradores nuevos tienen cada uno su id y se ven en «Tuyos» como «borrador sin guardar».
   - ✅ (11 dic) Un agente como «quién lo hace» de una tarea: el selector de modelo (tarea, intento, rutina, proyecto) trae el grupo «Agentes»; el valor es `agente/<nombre>` en `runs.model` y Rust lo resuelve al lanzar (`src-tauri/src/worker.rs`): Pi con sus instrucciones sumadas al prompt (`--append-system-prompt`), su pensamiento (`--thinking`), sus herramientas (`--tools +x` / `--exclude-tools`, que también quita edit/write del guardián) y su modelo (o el del proyecto, o el predeterminado). «Solo mirar» = conversación en modo mirar y el guardián niega sin preguntar, también en todos los subagentes que lance (`PILAS_AGENT_PERM` ya resuelto por Rust, regla 7). Cambiar a/desde un agente con el proceso vivo lo reinicia (misma conversación).
3. Locales sin LM Studio: detección, llama.cpp propio, dar de alta con medición.
   - ✅ (11 dic) Motor: Pilas corre su propio router de llama.cpp (build fijo por SHA-256) desde el registro `~/.pilas/motores/modelos.json`; los 5 modelos medidos aparecen como `local/<id>` y se cargan al usarse (`src-tauri/src/local.rs`, docs/MOTORES-LOCALES.md §9).
   - Falta, en Equipo › Modelos «En este equipo»: estado del motor (y descargarlo con permiso si falta), los modelos del registro con lo medido, los GGUF encontrados en disco y «Dar de alta» con medición. Se itera con el usuario.
4. ✅ (11 dic) Claude Code como quien hace la tarea. Cómo quedó:
   - En «quién lo hace» (tarea, intento, rutina, proyecto) el grupo «Claude Code»: Opus · Sonnet · Haiku (si el CLI `claude` está instalado; en Equipo › Modelos con interruptor, guardado aparte en `pilasClaudeModels` para que Pi no avise «No models match»). El valor `claude-code/<modelo>` hace que Rust lance `engine/workers/claude-rpc.ts` en vez de Pi (`SpawnSpec.program`): habla el MISMO RPC que Pi, así pool, bandeja, conversación, Resultados y costos no cambian.
   - Por dentro: `claude -p --input-format/--output-format stream-json --include-partial-messages --permission-mode dontAsk --setting-sources user` (un proceso por conversación, varios mensajes en orden aunque esté arrancando; «Corregir» = interrumpir + mensaje; Detener = `control_request interrupt`, y si hay mensajes en cola se corta el proceso); `--resume <id>` al reabrir (el id va en una entrada `custom` del archivo de sesión, que tiene el formato de Pi). El CLI es la ruta que encontró Rust (`PILAS_CLAUDE_BIN`, también `.cmd`); si no arranca, la tarea termina con el error.
   - Costo: cada mensaje lleva su `usage.cost.total` (la diferencia de `total_cost_usd` de su proceso), como Pi: la cuenta de la conversación es la misma aunque se cambie de Pi a Claude Code o de modelo.
   - Permisos: hook PreToolUse en TODAS las herramientas → `gate` (`engine/lib/claude-changes.ts`) decide con `policy.classify` (Bash → bash, Edit → edit…), pregunta con la misma tarjeta 🔐 y, si Pilas no responde, niega (dontAsk; el hook sin Pilas también niega). Tras Detener, gate niega todo. Si una herramienta corre sin haber pasado por gate (hook caído, ajustes del usuario), se detiene la tarea y se avisa. Sus Edit/Write toman el turno del archivo y van al diario; el turno se suelta por herramienta (`tool_result`), no al empezar otra (subagentes en paralelo). Rutinas sin supervisión: lo que pediría permiso queda pendiente como con Pi.
   - Cambiar de modelo a Claude Code (o al revés) a media conversación: Claude recibe la conversación hasta ahí en su primer mensaje; Pi lee la de Claude del archivo de sesión.
   - El intento nuevo (Resultados) ya no tiene el selector «Un modelo / Claude Code (lo dirige X)»: Claude Code está en «quién lo hace». La herramienta `claude_code` (Pi le delega) sigue para el modelo principal.
