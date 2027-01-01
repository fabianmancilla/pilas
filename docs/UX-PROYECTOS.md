# Proyectos, tareas, avance y rutinas — propuesta de UX

Estado: propuesta del 8 dic 2026, ya construida. La navegación y los dibujos de §4 son los de entonces: desde el 21 dic el menú lleva las conversaciones y el proyecto empieza por ellas (`docs/UX-INICIO-Y-NAVEGACION.md` §5 y §13).

## 1. Qué hacen hoy las herramientas de agentes (investigación)

| Producto | Idea que vale la pena tomar | Fuente |
|---|---|---|
| Claude Code desktop (rediseño abr 2026) | Barra lateral con todas las sesiones activas y recientes; filtrar por estado/proyecto o agrupar por proyecto; las sesiones se archivan solas al cerrarse su PR; "side chat" para preguntar sin ensuciar el hilo. | [1] |
| Claude Code "agent view" | Una pantalla para despachar tareas independientes, ver su estado de un vistazo y **entrar solo cuando una te necesita**. | [2] |
| Codex app | Proyecto = carpeta; hilo = conversación; cada hilo puede trabajar en su **copia aislada (worktree)** para que varios agentes no choquen. | [3] |
| Conductor | La decisión clave de paralelismo: ¿las tareas avanzan **independientes** (espacios separados) o **comparten** estado (varios agentes en uno)? | [4] |
| Vibe Kanban | Tablero → tarjeta → "intento" en copia aislada → revisar el cambio → aceptar. Varios intentos por tarea. | [5] |
| Linear + agentes | Delegar = asignar la tarea a un agente; **tú sigues siendo responsable**; selección múltiple → delegar en paralelo; el estado de la sesión del agente vive dentro de la tarea. | [6] |
| LangChain "ambient agents" / Agent Inbox | Los agentes interrumpen de 3 formas: **avisar, preguntar, pedir revisión** → una bandeja tipo correo. | [7] |
| Diseño de "control room" para flotas de agentes | La portada es **un resumen, no un feed**; el detalle se abre en panel lateral sin perder tu lugar; nombres legibles en vez de IDs. | [8] |
| Roadmap Ahora / Siguiente / Después | Tres horizontes con confianza alta/media/baja; fechas solo donde hay confianza. | [9] |
| Cursor Automations, tareas programadas de ChatGPT/Claude | Agentes que corren por **horario o por evento** y entregan resultados para revisar. | [10] |
| Things 3 | Áreas (permanentes) vs. Proyectos (terminan); Bandeja de entrada / Hoy / Próximas. | — |

## 2. Modelo: separar cuatro cosas que las apps suelen mezclar

| Concepto | Qué es | Ejemplo |
|---|---|---|
| **Proyecto** | Dónde vive el trabajo: objetivo, carpeta(s) opcional(es), memoria y skills propios. Sirve igual para código, investigación, un viaje o una tesis. | "Viaje Oaxaca" (sin carpeta), "Pilas" (repo) |
| **Tarea** | Qué hay que lograr, con "hecho cuando…". Su estado es **tu plan**. Puede no tener proyecto (vive en *General*). | "Comparar 3 hoteles en Centro" |
| **Ejecución** | Un agente trabajando en una tarea (una sesión de Pi). Su estado es **lo que está pasando ahora**. Una tarea puede tener varios intentos. | Intento 2 con Claude Code |
| **Rutina** | Cuándo se hace algo solo: horario (o evento) + instrucción + proyecto opcional. Cada corrida crea una ejecución. | "Lunes 9:00: revisa dependencias" |

Regla de oro: **el estado de la tarea lo decides tú; el estado de la ejecución lo informa el sistema.** Mezclarlos es lo que hace que los tableros de agentes mientan ("En curso" cuando el agente ya terminó hace una hora).

## 3. Cuatro formas de navegar (comparadas)

| | A. Proyectos + hilos | B. Tablero primero | C. Bandeja primero | D. Conversación orquestadora |
|---|---|---|---|---|
| Inspiración | Codex, Claude Code desktop | Vibe Kanban, Linear | Agent Inbox, Things "Hoy" | Claude projects (un chat que lanza hilos) |
| Tarea rápida suelta | ★★★ | ★ | ★★ | ★★★ |
| Varias a la vez / saber qué pasa | ★★ (hay que recorrer la barra) | ★★★ | ★★★ | ★ (todo en un chat) |
| Backlog y ruta | ★ (pegado) | ★★★ | ★ | ★ |
| Trabajo no-código | ★★ | ★★ | ★★★ | ★★★ |
| Rutinas y resultados | ★ | ★ | ★★★ | ★★ |
| Atención (qué me necesita) | ★ | ★★ | ★★★ | ★ |
| Riesgo | Mucho paralelo se pierde en la barra | Pesado para preguntas rápidas | Se siente como correo si no se vacía | Opaco, depende del modelo, caro en tokens |

**Ninguna gana sola.** Recomendación: **C como portada + B dentro de cada proyecto + A para entrar a una tarea**, y la conversación (D) como forma de *crear y planear*, no de navegar.

## 4. Navegación recomendada: 3 niveles + paleta

- **Nivel 0 — Inicio**: *Necesita tu atención* (preguntas, permisos, revisiones, resultados de rutinas) · *En curso* (todas las ejecuciones, de todos los proyectos) · *Hoy* (tareas y rutinas de hoy) · resumen "mientras no estabas".
- **Nivel 1 — Proyecto**: encabezado con objetivo y avance del bloque *Ahora*; pestañas **Tareas** (lista agrupada por estado, o tablero) · **Ruta** (Ahora/Siguiente/Después + hitos) · **Rutinas** · **Notas y skills** (memoria del proyecto) · **Historial** (episodios de la retrospectiva; ✅ F2.4: por día, con su tarea y lo que aprendió).
- **Nivel 2 — Tarea**: la pantalla de chat actual + encabezado (estado, "hecho cuando", intento y modelo) + panel derecho **Plan · Resultados · Trabajos**.
- **Siempre**: `Ctrl+K` captura rápida / ir a… · barra lateral con puntos vivos (● trabajando, número = te necesita).

### Inicio
```
┌─────────────────────────────────────────────────────────────────────────────────────────────┐
│ Pilas                            Ctrl+K  Buscar o crear…                            + Tarea │
├─────────────────┬──────────────────────────────────────┬────────────────────────────────────┤
│ Inicio        2 │ NECESITA TU ATENCIÓN (3)             │ EN CURSO  3/4 · 1 en cola          │
│ General         │                                      │                                    │
│                 │ ? Pilas · migrar DB                  │ ● Pilas · tests guardián           │
│ PROYECTOS       │   ¿Borro la tabla vieja?             │   editando policy.ts  2m           │
│ ▸ Pilas     ● 2 │   [Responder]                        │ ● GenerMedia · lote voces          │
│ ▸ GenerMedia    │                                      │   6/10 clips          8m           │
│ ▸ Viaje Oaxaca  │ ✓ Viaje · itinerario listo           │ ○ Tesis · resumir cap. 3           │
│ ▸ Tesis         │   Revisar resultado                  │   en cola (límite 4)               │
│ + Proyecto      │   [Ver] [Aceptar]                    │                                    │
│                 │                                      │ HOY                                │
│ Rutinas         │ ↻ Rutina: precios vuelos             │   09:00 ↻ resumen correo           │
│                 │   Bajó 12% MEX-OAX                   │   ☐ Llamar al hotel                │
│                 │   [Crear tarea] [Archivar]           │   ☐ Pilas · revisar ruta           │
│                 │                                      │                                    │
│ Ajustes         │                                      │                                    │
├─────────────────┴──────────────────────────────────────┴────────────────────────────────────┤
│ Mientras no estabas: 4 hechas · 1 falló · $0.42                        GLM ok · local libre │
└─────────────────────────────────────────────────────────────────────────────────────────────┘
```

### Proyecto › Tareas
```
┌────────────────────────────────────────────────────────────────────────────────────────────┐
│ Pilas                           Ctrl+K  Buscar o crear…                            + Tarea │
├─────────────────┬──────────────────────────────────────────────────────────────────────────┤
│ Inicio        2 │ Pilas  ·  Asistente de código propio            Ahora: Guardián v2  62%  │
│ General         │ [Tareas]  Ruta  Rutinas  Notas y skills  Historial        Lista | Tablero│
│                 │                                                                          │
│ PROYECTOS       │ EN CURSO (2)                                                             │
│ ▸ Pilas     ● 2 │  ● Tests del guardián          Pilas      2m   ▸ editando policy.ts      │
│ ▸ GenerMedia    │  ? Migrar memoria a servicio   Pilas      —    ▸ espera tu respuesta     │
│ ▸ Viaje Oaxaca  │ REVISIÓN (1)                                                             │
│ ▸ Tesis         │  ✓ Markdown en el chat         Claude C.  —    [Revisar]                 │
│ + Proyecto      │ SIGUIENTE (3)                                                            │
│                 │  ☐ Empaquetado release                         [▶ Ejecutar]              │
│ Rutinas         │  ☐ Lecciones a subagentes                                                │
│                 │  ☐ Panel de costos                                                       │
│                 │ BACKLOG (7)                                    ver todo                  │
│                 │                                                                          │
│ Ajustes         │ ☑ 3 seleccionadas   [▶ Ejecutar en paralelo]  [Mover a…]  [Programar]    │
└─────────────────┴──────────────────────────────────────────────────────────────────────────┘
```

### Tarea
```
┌─────────────────────────────────────────────────────────────────────────────────────────────┐
│ Pilas                            Ctrl+K  Buscar o crear…                            + Tarea │
├─────────────────┬──────────────────────────────────────────────┬────────────────────────────┤
│ Inicio        2 │ ‹ Pilas   Tests del guardián     ● En curso  │ PLAN                       │
│ General         │ Hecho cuando: 4 pruebas pasan y README       │ ☑ leer skill               │
│                 │ Intento 1 de 1 · GLM-5.4 · copia propia      │ ☑ policy-test              │
│ PROYECTOS       │                                              │ ◐ guard-test               │
│ ▸ Pilas     ● 2 │ Tú: corre las pruebas del guardián…          │ ☐ actualizar README        │
│ ▸ GenerMedia    │                                              │                            │
│ ▸ Viaje Oaxaca  │ Pilas: Cargo el skill pilas-guard-tests      │ RESULTADOS                 │
│ ▸ Tesis         │   → bash policy-test.ts      ok 47           │   policy.ts (+12 −3)       │
│ + Proyecto      │   → bash guard-test.ts       ...             │   informe.md               │
│                 │                                              │                            │
│ Rutinas         │                                              │ TRABAJOS                   │
│                 │ [ Escribe para corregir el rumbo… ]          │   escritorio · subagentes  │
│                 │ [■] [➤]  (ver UX-CONVERSACION §16)          │                            │
│                 │                                              │                            │
│ Ajustes         │                                              │                            │
└─────────────────┴──────────────────────────────────────────────┴────────────────────────────┘
```

### Proyecto › Ruta
```
┌────────────────────────────────────────────────────────────────────────────────────────────┐
│ Pilas · Ruta               Ctrl+K  Buscar o crear…                [Replanificar con Pilas] │
├─────────────────┬────────────────────────┬────────────────────────┬────────────────────────┤
│ Inicio        2 │ AHORA  (confianza alta)│ SIGUIENTE  (media)     │ DESPUÉS  (baja)        │
│ General         │                        │                        │                        │
│                 │ Guardián v2            │ Empaquetado release    │ App móvil (aprobar)    │
│ PROYECTOS       │  5/8 tareas  62%       │  0/6                   │                        │
│ ▸ Pilas     ● 2 │                        │                        │ Sincronizar 2 PCs      │
│ ▸ GenerMedia    │ Skills propios         │ Varias tareas a la vez │                        │
│ ▸ Viaje Oaxaca  │  3/3  hecho ✓          │  0/9                   │                        │
│ ▸ Tesis         │                        │                        │                        │
│ + Proyecto      │                        │                        │                        │
│                 │                        │                        │                        │
│ Rutinas         │                        │                        │                        │
│                 │                        │                        │                        │
│                 │                        │                        │                        │
│                 │                        │                        │                        │
│ Ajustes         │                        │                        │                        │
├─────────────────┴────────────────────────┴────────────────────────┴────────────────────────┤
│ Arrastra entre columnas · hitos con fecha solo si tú la pones             Ahora = este mes │
└────────────────────────────────────────────────────────────────────────────────────────────┘
```

### Rutinas
```
┌─────────────────────────────────────────────────────────────────────────────────────────────┐
│ Pilas                            Ctrl+K  Buscar o crear…                            + Tarea │
├─────────────────┬────────────────────────────────────┬──────────────────────────────────────┤
│ Inicio        2 │ RUTINAS                            │ NUEVA RUTINA                         │
│ General         │                                    │                                      │
│                 │ ↻ Resumen de correo                │ ¿Qué hago?                           │
│ PROYECTOS       │   diario 09:00 · General           │  [Revisa dependencias con            │
│ ▸ Pilas     ● 2 │   última: hoy ✓                    │   vulnerabilidades y propón…]        │
│ ▸ GenerMedia    │                                    │ ¿Cuándo? [cada lunes a las 9]        │
│ ▸ Viaje Oaxaca  │ ↻ Precios de vuelos                │  → lun 15 dic 09:00, 22 dic…         │
│ ▸ Tesis         │   lun y jue 08:00 · Viaje          │ Proyecto: [Pilas ▾]                  │
│ + Proyecto      │   última: ayer · 1 hallazgo        │ Sin supervisión: [Solo mirar ▾]      │
│                 │                                    │ Resultado: [Bandeja + tareas ▾]      │
│ Rutinas         │ ↻ Revisión semanal                 │ Si la PC estaba apagada:             │
│                 │   vie 17:00 · todos                │  [Correr al abrir, una vez ▾]        │
│                 │                                    │                                      │
│                 │ + Nueva rutina                     │ [Probar ahora]   [Guardar]           │
│ Ajustes         │                                    │                                      │
└─────────────────┴────────────────────────────────────┴──────────────────────────────────────┘
```

### Captura rápida (Ctrl+K, desde cualquier lugar)
```
┌──────────────────────────────────────────────────────────────────────┐
│ Ctrl+K  —  captura rápida                                            │
├──────────────────────────────────────────────────────────────────────┤
│ Revisa por qué falla el build de GenerMedia y arréglalo█             │
│                                                                      │
│ Proyecto:  [GenerMedia ▾]  (sugerido por el texto)                   │
│                                                                      │
│ [▶ Hazlo ahora]   [☐ Al backlog]   [↻ Programar…]   Esc              │
│                                                                      │
│ Ir a…  Pilas › Tests del guardián · Rutinas › Precios de vuelos      │
└──────────────────────────────────────────────────────────────────────┘
```

## 5. Reglas de estado (qué aparece dónde)

| Elemento | Estados | Quién lo cambia | Dónde se ve |
|---|---|---|---|
| Tarea | Backlog → Siguiente → En curso → **Entregada** → Cerrada (o Archivada) | Tú; el sistema solo pone *En curso* al ejecutar y *Entregada* al terminar | Proyecto › Conversaciones; Inicio › Para hoy |
| Ejecución | En cola → Trabajando → **Tu turno** → Entregada / Falló / Detenida | El sistema | Inicio; su renglón en el menú y en el proyecto |
| Aviso en Inicio | Permiso · Pregunta · Falla · Rutina · Revisión semanal | Se va al contestarlo o quitarlo (×) | Inicio › Tu turno (agrupado por proyecto) |
| Rutina | Activa / Pausada; cada corrida = una ejecución con origen "rutina" | Tú | Rutinas (global y por proyecto) |

Reglas:
1. Una tarea **termina Entregada, no Cerrada**: tú la cierras (salvo rutinas de "solo informar"), o se cierra sola si ya la viste y lleva 7 días sin moverse (Ajustes › General).
2. Una ejecución a la vez por tarea; varias tareas a la vez con **límite global (4)**, **1 con modelo local** y límite opcional por proyecto. Lo que no cabe queda *En cola* y se ve.
3. Dos tareas que editan el **mismo repo** trabajan a la vez sobre la misma carpeta, sin copias aisladas (decisión del 8 dic: casi nunca se cambian los mismos archivos a la vez). Si coinciden en un archivo, Pilas ordena sus cambios: una escritura a la vez por archivo, nadie pisa una versión que no ha visto y cada cambio queda registrado con copia de antes y de después. La tarea muestra qué archivos cambió y cuáles tocó también otra.
4. Las conversaciones sueltas viven en **General**; cualquiera se puede *Mover a otro proyecto*, sola o con otras.
5. Notificación del sistema **solo** para Pregunta, Permiso, Falla y un subagente que dejó de dar señales. Lo demás espera en Inicio. (✅ F2.5: varias juntas van en un aviso; con Pilas al frente avisa la ventana, no Windows; un clic lleva a su conversación, justo en lo que te pide.)
6. Lo que una rutina hace sin supervisión usa un modo de permisos propio (por defecto **solo mirar**); si necesita algo riesgoso, deja un aviso de Permiso en vez de hacerlo.

## 6. Flujos principales

1. **Algo rápido sin proyecto**: Inicio o `Ctrl+K` → escribes → Enter → se abre su conversación en General y corre. (2 pasos) La caja de Inicio es la misma en cada proyecto: Enter la empieza y Ctrl+Enter la guarda en el backlog.
2. **Proyecto nuevo desde una lluvia de ideas**: *Agregar proyecto* → nombre y (opcional) carpeta → "cuéntame qué quieres lograr" → Pilas propone backlog y ruta Ahora/Siguiente/Después → ajustas arrastrando → *Ejecutar* lo primero.
3. **Varias tareas en paralelo**: en el proyecto seleccionas 3 → *Ejecutar en paralelo* → Inicio › Trabajando muestra las 3 con su paso actual → una pregunta algo → aparece en *Tu turno* → respondes ahí mismo sin abrir la tarea.
4. **Revisar un resultado**: la tarea queda Entregada → abres su conversación → **Cambios** (archivos con sus diferencias, primero lo que más conviene leer, y capturas) → *Cerrar* · escribirle lo que falta (sigue la misma conversación) · *Otro intento* (un modelo o Claude Code; desde cero —deshago lo anterior— o encima) · *Descartar* (si hay cambios en la carpeta: deshacerlos o conservarlos). Para comparar: el selector de intentos cambia lo que muestra Cambios (las diferencias de cada intento se ven aunque ya no estén en la carpeta) y *Quedarme con este intento* deja la carpeta con los suyos. Cada archivo se puede deshacer o volver a aplicar solo.
5. **Rutina de un proyecto**: Proyecto › Rutinas › *Nueva rutina* → "cada lunes a las 9 revisa…" → Pilas muestra las próximas 3 fechas → *Probar ahora* → el resultado llega a Inicio con *Crear tarea* → *Guardar*.
6. **Revisión semanal** (rutina global sugerida, viernes): Pilas arma el resumen por proyecto (de los episodios de la retrospectiva), propone qué subir a Ahora y qué archivar → aceptas o arrastras.
7. **Cambiar de contexto**: `Ctrl+K` → "tesis" → saltas al proyecto; el menú dice en cuáles es tu turno.

## 7. Qué implica en la arquitectura (honesto)

- Hoy Pilas = **un** proceso de Pi = una conversación a la vez (los subagentes viven dentro de ella). Tareas en paralelo requieren un **grupo de procesos Pi** administrado por Rust (uno por ejecución, con los límites de arriba), cada uno con su carpeta de trabajo.
- Cada proceso carga el modelo de embeddings (~0.3 GB): conviene moverlo a **un servicio compartido** antes de permitir 4 en paralelo.
- Datos: proyectos, tareas, ejecuciones y rutinas en SQLite (`~/.pilas/pilas.db`); la memoria por proyecto ya existe (clave = raíz del proyecto).
- Inicio necesita una **bandeja unificada**: los diálogos (permisos, preguntas) de todos los procesos llegan a un solo lugar, etiquetados con su tarea.
- Rutinas: programador en Rust + Pilas viva en la **bandeja de Windows** al cerrar la ventana; corridas perdidas se recuperan al abrir (una vez).

## 8. Fases

| Fase | Entrega | Valor |
|---|---|---|
| 1 | Proyectos, General y tareas (una a la vez); lista/tablero; `Ctrl+K`; tarea = conversación que se reabre | Orden y backlog desde el día 1 |
| 2 | Varias a la vez: grupo de procesos, Inicio con *En curso* y bandeja unificada, cola de cambios por archivo, Revisión e intentos | Paralelismo con control |
| 3 | Rutinas: programador, permisos sin supervisión, recuperación, *Probar ahora* | Trabajo que ocurre solo |
| 4 | Ruta y avance: Ahora/Siguiente/Después + hitos, resumen vivo del proyecto, revisión semanal, "planifica conmigo" | Visión y seguimiento |

## 9. Decisiones (aprobadas el 8 dic 2026 tal como se recomendaron; plan de construcción en `docs/PLAN-PROYECTOS.md`)

1. **¿Pilas sigue viva en la bandeja de Windows al cerrar la ventana?** Cambia Rutinas y tareas largas. *Recomendado: sí, con opción de arrancar con Windows.*
2. **¿Qué abre Pilas al iniciar?** Inicio (resumen + lo que te necesita) o la última tarea. Cambia la barra y la captura rápida. *Recomendado: Inicio.*
3. **Paralelismo**: un proceso por ejecución (aislado, robusto, más RAM) o varias sesiones en un proceso (menos RAM; Pi RPC no lo soporta hoy). *Recomendado: un proceso por ejecución, límite 4, embeddings compartidos.*

## Fuentes
[1] https://claude.com/resources/articles/claude-code-desktop-redesign · [2] https://code.claude.com/docs/en/agents · [3] https://ai.shakacode.com/codex-desktop-projects-worktrees-cleanup/ · [4] https://www.conductor.build/docs/concepts/parallel-agents · [5] https://github.com/BloopAI/vibe-kanban · [6] https://linear.app/enablement/guide/ai-agents · [7] https://blog.langchain.com/introducing-ambient-agents/ · [8] https://dev.to/aleksey_stepikin_67efffe9/designing-a-control-room-for-ai-agent-fleets-30-screens-what-i-learned-1602 · [9] https://productovi.com/blog/now-next-later-roadmap · [10] https://cursor.com/docs/cloud-agent/automations
