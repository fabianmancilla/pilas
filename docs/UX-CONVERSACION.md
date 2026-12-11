# UX: la conversación y la UI generativa (F5.3)

Propuesta del 9 dic 2026, a partir de la captura de la conversación que mandó el usuario («ahora sigue el diseño de la conversación y de la UI generativa… Debe poder usarse el design system en conjunto con los LLM»). Maqueta: `C:\Users\fabia\dev\pilas-diseno\Conversación v1.html`, con las variantes A, B y C, un caso con código y otro sin código, los momentos (trabajando, pregunta, permiso, para revisar, falló) y la página «Catálogo».

**Principio:** la conversación es donde ves trabajar a Pilas y donde intervienes. Lo que hace se lee de un vistazo (una línea por paso) y lo que te necesita se nota sin buscar. Lo que el modelo quiere mostrarte con forma (un resultado, una pregunta, una comparación) se pinta con el sistema de diseño, no como texto suelto.

## 1. Lo que no funciona hoy

| Qué se ve | Causa en el código |
|---|---|
| Un bloque de salida cruda por comando, cada uno con su propia barra de desplazamiento | `ToolCard` (`components/chat.tsx`) pinta cualquier herramienta igual: nombre, argumentos y los últimos 2000 caracteres de la salida en un `<pre>` de alto fijo |
| No se sabe qué encontró: «3 commits nuevos, nada choca» queda enterrado entre logs | Ninguna tarjeta resume; solo el texto del modelo lo dice |
| Tarjetas «razonamiento» casi vacías y «glm-5.4» repetido en cada mensaje | `ChatItem` pinta cada mensaje del asistente con su `<details>` de razonamiento y su modelo, aunque no tenga texto |
| No hay una línea que diga si va bien, si te espera o si falló | El estado es una píldora del encabezado; los permisos salen debajo de la conversación, lejos de donde ocurrieron |
| «Trabajos» repite a la derecha las mismas tarjetas | `jobs` son las mismas herramientas al revés |
| «Pedir cambios» se ve apagado | `disabled` mientras la caja está vacía (se lee como roto) |
| Nombres técnicos: `bash`, `mcp__escritorio__click` | Se muestra `item.name` tal cual |

## 2. Qué es la UI generativa hoy

- **Tres tipos**, según cuánto controla la app y cuánto inventa el modelo:[1][2]
  - **Estática:** los componentes ya existen; el agente elige cuál mostrar y lo llena con datos.[2] El reporte de OpenUI la llama selección, no diseño.[1]
  - **Declarativa:** el agente escribe una especificación con piezas de un catálogo, y quien la pinta la valida y usa sus componentes propios (A2UI, json-render).[3][5] A2UI lo resume como «UI con datos, no con código».[3]
  - **Abierta:** el modelo escribe HTML que corre aislado, como las MCP Apps en un iframe con sandbox.[7] Cuesta de 5 a 10 veces más tokens.[1]
- **En producción, la declarativa es la opción por omisión**, y la abierta entra como una pieza más del catálogo para lo que no cabe.[1]
- **El catálogo es el contrato** entre el agente y quien pinta.[4] El SDK de A2UI arma con él el texto que lee el modelo y valida lo que sale.[4] Storybook publica manifiestos para que los agentes sepan qué componentes hay.[14] Figma usa el sistema de diseño como contexto de los agentes.[15] En Adaptive Cards, quien muestra la tarjeta decide cómo se ve (HostConfig).[13] Las MCP Apps reciben del anfitrión sus colores y letras como variables CSS.[8]
- **Evidencia y riesgo:** si no se cuenta lo que tarda en generarse, la gente prefiere las interfaces generadas al texto del modelo.[9] Ese texto suele ser «un muro de texto en Markdown».[10] Pero las interfaces que cambian todo el tiempo causan problemas de uso.[11]
- **Formato:** JSON paga llaves, comillas y corchetes en cada campo; un formato por líneas no.[1]
- **Mercado inestable:** Tambo apagó su API hospedada este año.[20] No conviene depender de un SDK ajeno para algo central.

## 3. Cómo lo resuelven otros

| Producto | Idea que vale la pena tomar | Fuente |
|---|---|---|
| pi-tidy (para Pi) | Las llamadas de un turno se pliegan en una línea; ediciones, fallas y trabajos en segundo plano quedan a la vista, y las ediciones nunca se pliegan | [16] |
| Zed | Tras los cambios, el panel dice qué archivos cambiaron, cuántos y cuántas líneas | [17] |
| Claude Code (escritorio) | Muchas tareas en marcha y tú orquestando: cada una tiene que decir su estado | [18] |
| OpenAI Apps SDK | Tarjetas ligeras de un solo propósito dentro de la conversación, con una sola acción opcional | [12] |
| Smashing Magazine | Un círculo que gira no basta para esperas de un agente: hay que mostrar el proceso y el estado | [19] |

## 4. Qué tanto aplica a Pilas

Pilas es el anfitrión: Pi corre las herramientas, y Rust y React pintan. Las tres capas aplican, en este orden:

| Capa | En Pilas | Valor | Tokens | Riesgo | Cuándo |
|---|---|---|---|---|---|
| 1. Estática | **Tarjetas del trabajo:** cada herramienta de Pi con su tarjeta, pasos plegados por turno y la línea de estado | Alto: resuelve la captura | 0 | Bajo: solo React | F5.3a |
| 2. Declarativa | **Bloques:** resultado, opciones, comparación, aviso, pasos y datos | Medio-alto: preguntas con botones, resúmenes y comparaciones, con o sin código | ~255 fijos en el prompt (medido como texto: 920 caracteres; se mide con smoke) | Medio: si no valida, se ve como texto | F5.3b |
| 3. Abierta | **Vista libre:** HTML del modelo en un marco aislado con los tokens de Pilas | Bajo-medio: gráficas y prototipos | 5–10 veces más por respuesta[1] | Alto: seguridad y consistencia | Después, solo para archivos |

La mayor parte del valor está en la capa 1, y no le cuesta nada al modelo: todo lo que necesita ya viene en los eventos de Pi.

## 5. El sistema de diseño con los LLM: un catálogo

- **Un solo archivo** (`src/ui/blocks/catalog.ts`) define cada bloque: su nombre, para qué sirve (lo que lee el modelo), un ejemplo, `parse` (valida) y `render` (lo pinta con componentes de `src/ui`).
- **De ese archivo sale todo:**
  - el texto que lee el modelo;
  - la validación;
  - la página «Catálogo», para revisar cada pieza en todos sus estados (como un Storybook propio);
  - su sección en `docs/DESIGN.md`.

  Si un bloque cambia, el modelo se entera en la siguiente tarea.
- **El modelo dice qué es; Pilas decide cómo se ve.** Los bloques no llevan colores, tamaños ni HTML.
- **Formato:** `:::tipo título` … `:::`, Markdown con bloques. Va por líneas, así que gasta pocos tokens, se lee bien aunque no se pinte y se puede pintar mientras llega.
- **Si no valida,** se ve como texto normal, nunca como una tarjeta rota. Mientras llega, se pinta lo que ya valida.
- **Las tarjetas del trabajo** usan un registro parecido. Cada herramienta (y, dentro de `bash`, cada programa conocido: git, npm, cargo, vitest…) tiene un `resumir(args, salida)` que devuelve ícono, título y datos. Lo desconocido usa una tarjeta genérica.
- **Las herramientas propias** (`claude_code`, `task_plan`, memoria, subagentes) mandan en `details` lo que su tarjeta necesita, como ya hace `plan_propose`.
- **Tokens:** el prompt base mide hoy 5725 de un tope de 6100, y el catálogo suma unos 255 (≈5980). Si la medición real pasa del tope, queda una línea en el prompt y el detalle se va a una skill.

## 6. Opciones comparadas

- **A · Una columna:** el plan va en la línea de estado («paso 2 de 4», con puntos) y los archivos, en «Para revisar». No hay nada a los lados.
- **B · Contexto en la orilla:** lo mismo que A, más un panel «Contexto» que sale por la derecha, en el lugar de «Ahora» en Inicio. Tiene el plan, los archivos, lo que corre en paralelo y la memoria usada. Se guarda y deja su pestaña.
- **C · Resultado arriba:** una tarjeta fija con «Hecho cuando», el plan y lo logrado; la conversación va debajo, con los turnos viejos plegados.

| Trabajo | A | B | C |
|---|---|---|---|
| Saber si va bien sin leer | Línea de estado | Línea de estado y plan en «Contexto» | Línea de estado y tarjeta fija |
| Notar que te necesita | Tarjeta ámbar al final y línea ámbar | Igual, y la pestaña se pone ámbar | Igual que A |
| Leer qué hizo | Pasos plegados | Igual | Turnos viejos plegados: un clic más |
| Ver plan y archivos | Escondidos (puntos y menú) | A la vista; si lo guardas, no quita lugar | A la vista, pero quita alto |
| Ventana de ~1040 px | Todo el ancho para conversar | «Contexto» guardado, con su pestaña | La tarjeta fija quita ~120 px de alto |
| Tareas largas | Mucho desplazamiento | Igual | Lo logrado siempre arriba |
| Trabajo sin código | Bien | Bien | Muy bien: lo que importa es el resultado |
| Riesgo | El plan queda escondido | Un panel más, pero es el mismo de «Ahora» | La tarjeta se desactualiza si el modelo no escribe resultados |

**Recomendación: B.** Con «Contexto» guardado, B es A. La tarjeta fija de C conviene probarla después en rutinas y tareas largas sin supervisión.

## 7. Pantalla (B, ~1280 px)

```
┌─────────────────┬──────────────────────────────────────────────────────────────┬─────────────────────────┐
│ Pilas π         │ zerebro-web                                                  │ CONTEXTO                │
│ [+ Nueva tarea] │ Traer lo último de main                             ···      │                         │
│                 │ Hecho cuando: main al día sin perder lo que no he subido     │ Plan                4/4 │
│ Inicio        2 │ Conversación   Resultados · 1 archivo     Intento 1 · ~\Dev\…│ ✓ Traer los cambios     │
│ General         │                                                              │ ✓ Revisar qué tocan     │
│                 │                      ┌──────────────────────────────────┐    │ ✓ Actualizar main       │
│ PROYECTOS   + ▾ │                      │ Trae lo último de main y dime si │    │ ✓ Correr las pruebas    │
│  zerebro-web  • │                      │ algo choca con lo que no subí.   │    │                         │
│  Pilas        1 │                      └──────────────────────────────────┘    │ Archivos              1 │
│  Mudanza a P…   │ › ▣ Trajo 3 commits de origin/main [1 rama nueva]    2.9 s   │ .gitignore      +1 −0   │
│  Viaje Oaxaca   │ Reviso qué tocan los commits entrantes.                      │ [Revisar en Resultados] │
│                 │ › ▣ Los 3 commits tocan 5 archivos [src/services]    0.6 s   │                         │
│  Abrir carpeta… │ Ninguno toca tu carpeta sin rastrear. Avance rápido:         │ En paralelo           0 │
│  Proyecto nuevo │ › ▣ ⚗ 2 pasos  Actualizó main · 128 pruebas pasaron  7.2 s   │ Nada más corre aquí.    │
│                 │ Listo, sin choques.                                          │                         │
│                 │ ┌────────────────────────────────────────────────────────┐   │ Memoria                 │
│                 │ │ ✓ main quedó al día con origin                         │   │ Usó 1 nota del          │
│                 │ │ · 3 commits nuevos, solo avance rápido                 │   │ proyecto: «main solo    │
│                 │ │ · 128 pruebas pasaron                                  │   │ avanza con avance       │
│                 │ │ Para comprobarlo: git log --oneline -3                 │   │ rápido»                 │
│                 │ └────────────────────────────────────────────────────────┘   │                         │
│                 │ ┌────────────────────────────────────────────────────────┐   │ Intento 1 · glm-5.4     │
│                 │ │ ? ¿Qué hago con scripts/bench-simple-algo/?            │   │                         │
│                 │ │ [Agregarla a .gitignore]  [Dejarla así]  [Commit]      │   │                         │
│                 │ │   git deja de mostrarla …                              │   │                         │
│                 │ └────────────────────────────────────────────────────────┘   │                         │
│                 │                                                              │                         │
│                 │ ──────────────────────────────────────────────────────────   │                         │
│                 │ TE NECESITA  Pregunta: ¿Qué hago con scripts/bench…?   Ver   │                         │
│                 │ [ Elige arriba o escribe otra respuesta…    ] [Responder]    │                         │
│                 │ glm-5.4 ▾  Seguro ▾                       Enter responde     │                         │
├─────────────────┴──────────────────────────────────────────────────────────────┴─────────────────────────┤
│ La conversación se desplaza sola · la línea de estado y la caja quedan fijas                    ~1280 px │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

## 8. Reglas

| Elemento | Estados | Quién lo cambia | Dónde se ve |
|---|---|---|---|
| Línea de estado | **Trabajando** (azul, punto que late, qué hace, paso n de m, reloj, «Parar»); **Te necesita** (ámbar: permiso o pregunta, «Ver» si no está a la vista); **Para revisar** (azul: archivos cambiados, «Revisar cambios», «Marcar hecha»); **Falló** (rojo: el motivo, «Reintentar»); **En cola** (gris: por qué espera); **Hecha** (verde, «Deshacer») | Rust, según el estado de la ejecución | Abajo, sobre la caja, siempre |
| Paso | Corriendo (círculo y reloj), bien, falló, interrumpido | Pi, con sus eventos de herramienta | Plegado en su grupo; lo que corre y lo que falló siempre a la vista |
| Grupo de pasos | Plegado o abierto | Tú | Entre dos cosas que dice el modelo; un paso solo es su propio renglón |
| Cambio de archivo | — | Pi y el diario de cambios | Tarjeta con el diff; nunca se pliega |
| Permiso | Pide, permitido una vez, en esta tarea, no permitido | Tú | Tarjeta ámbar donde ocurrió; después queda una línea de registro |
| Pregunta (bloque «opciones») | Abierta o respondida | Tú, con un botón o escribiendo | Al final de la respuesta; después dice «Elegiste …» |
| Bloque | Llegando, listo o no valida (se ve como texto) | El modelo | En su respuesta |

1. Hay una sola línea de estado; el encabezado no repite el estado.
2. Lo que corre, lo que falló y los cambios a archivos nunca se pliegan.
3. No hay barras dentro de barras: la salida muestra 12 líneas y «Ver toda» abre un visor encima de la conversación.
4. Lo que te necesita es lo último de la conversación. Si te alejaste, aparece «↓ Te pide permiso».
5. El modelo y el costo no van en los mensajes: el modelo se elige abajo y el costo vive en «Contexto».
6. Ningún botón se ve apagado: con la caja vacía, Enter la hace temblar.
7. Mientras trabaja, escribir corrige el rumbo (se entrega al terminar el paso en curso) o se deja para después (Ctrl+Enter).
8. El razonamiento va plegado en «Pensó 3 s», dentro de los pasos.

## 9. Flujos

1. **Ver si va bien:** mirar la línea de estado (**0 pasos**).
2. **Dar un permiso:** «Permitir» en la tarjeta (**1 paso**). También desde Inicio o desde el aviso de Windows.
3. **Responder una pregunta:** el botón de la opción (**1 paso**) o escribir otra respuesta.
4. **Corregir el rumbo mientras trabaja:** escribir y Enter (**1 paso**).
5. **Ver qué hizo un comando:** clic en su renglón (**1 paso**); toda la salida con «Ver toda» (**2 pasos**).
6. **Revisar y aceptar:** «Revisar cambios» lleva a Resultados; «Marcar hecha» acepta (**1 paso**).
7. **Reintentar una falla:** «Reintentar» (**1 paso**), en la misma conversación.

## 10. Implicaciones

- **`pi/store.ts`:** la lista plana de `Item` pasa a turnos con partes. Los pasos se agrupan entre dos textos; los cambios, los permisos y los bloques son partes propias. Pi ya manda lo que hace falta:
  - `toolcall_start/delta/end` trae los argumentos mientras el modelo los escribe;
  - `tool_execution_start/update/end` trae la salida parcial y los `details`.
- **`components/chat.tsx`:** `ToolCard` se reemplaza por el registro de tarjetas de `src/ui/work/`. Tiene resúmenes por programa para `bash` (git fetch, pull, log y status; npm, cargo y vitest) y una tarjeta genérica.
- **Bloques:** van en `src/ui/blocks/` (catálogo, `splitBlocks`, `parse` y `render`), con pruebas de cada bloque: válido, mal escrito y a medias.
- **Prompt:** una sección generada del catálogo, medida con `npm run smoke`.
- **Rust:** si una respuesta termina con un bloque `opciones` sin contestar, la ejecución queda en «Te necesita · Pregunta» (Inicio y aviso de Windows), no en «Para revisar». `runs.rs` ya lee el texto final; hace falta una fila más en la tabla de `model.rs`.
- **Línea de estado:** sale de lo que Rust ya da: `RunState`, `activity`, `plan_json` y `run_changes`.
- **Sistema de diseño:**
  - `StateBadge` gana los tonos `run` (Trabajando) y `queued` (En cola);
  - la base (`box-sizing` y la letra de los controles) pasa de `App.css` a `src/ui`.
- **Panel lateral:** «Trabajos» desaparece. Plan, Archivos, En paralelo (hoy «Agentes», §13) y Memoria pasan a «Contexto».
- **Dependencias:** ninguna nueva.
- **Riesgo:** los modelos chicos o locales pueden escribir mal los bloques, y entonces se ven como texto. Hay que medir cuántos bloques validan y cuántos no.

## 11. Fases

| Fase | Qué | Qué ganas |
|---|---|---|
| F5.3a ✅ (9 dic) | Tarjetas del trabajo, pasos plegados, línea de estado, caja nueva, visor de la salida y «Contexto» | Saber cuándo intervenir sin leer logs (0 tokens) |
| F5.3b ✅ (9 dic) | Catálogo de bloques (resultado, opciones, comparar, aviso, pasos, datos), el texto que lee el modelo, la pregunta como «Te necesita» y la página «Catálogo» | Preguntas con botones y resultados claros, con o sin código |
| F5.3c (por ahora no: decisión del 9 dic) | Vista libre: HTML del modelo aislado, con los tokens de Pilas, en Resultados | Gráficas y prototipos sin salirse del diseño |
| Conversación v2 ✅ (11 dic) | Hora en cada actualización, «Desde que te fuiste» y el avance de cada subagente (§13) | Procesos de horas sin perderse: cuándo pasó qué y en qué va cada agente |

## 12. Decisiones abiertas

1. **Dónde vive el contexto.** Recomendado: **B**. Las alternativas son A (una columna) y C (resultado arriba).
2. **Cómo pregunta el modelo.** Recomendado: un **bloque al final de su respuesta**. No agrega herramientas ni vueltas, sirve con cualquier modelo y en Inicio se ve como pregunta. La alternativa es una herramienta que pausa la ejecución, como los permisos: más fiel, pero cuesta una vuelta más y tokens de herramienta.
3. **El razonamiento.** Recomendado: plegado en «Pensó 3 s», dentro de los pasos. La alternativa es dejarlo siempre a la vista.

## 13. Conversación v2: horas y subagentes (11 dic)

Pedido del usuario: «a veces los procesos duran horas y no quiero tener que andar buscando y regresando en una conversación perdido por no saber cuándo y a qué hora sucedió algo», y «le falta un poco de observabilidad del avance por subagente». Maqueta aprobada: `pilas-diseno/Conversación v2.html` («me agrada cómo luce»), **sin** pestaña ni sección de línea de tiempo («solo que cada actualización de la conversación traiga la hora a la que ocurre»).

- **Hora en cada actualización.** Un riel a la izquierda con la hora (hh:mm) de cada mensaje, grupo de pasos y subagente; si cae en el mismo minuto que la anterior, un punto (la hora sale al pasar el ratón). Cada paso desplegado lleva hh:mm:ss. Tus mensajes guardan su hora (`Item.at`); los pasos, la suya desde Pi (`startedAt`; en conversaciones guardadas, fin − duración).
- **Separadores.** El día («Hoy · jueves 11 dic»); un hueco de 15 min o más («2 h después»); y, bajo un paso largo, cuánto tardó («1 h 55 min · terminó 14:05»).
- **Desde que te fuiste.** Si saliste de la tarea (o de Pilas, `presence.rs`) 5 min o más, al volver la conversación abre en la marca «Desde que te fuiste · 12:05», no al final, y arriba queda fijo «Mientras no estabas (12:05–14:32): …» con «Desde las 12:05», «Al final» y ×. La marca se queda hasta que tú mueves la conversación.
- **Subagentes.** Una tarjeta por grupo de subagentes lanzados juntos, cada uno con estado (Trabajando, Listo, Falló, Detenido), qué hace ahora y hace cuánto («Leyendo admission.rs · hace 32 s»; «sin novedades hace 3 min» si está quieto), desde qué hora y cuánto lleva o tardó. «N pasos» abre sus pasos con hora, leídos de su propio archivo (`sessionFile`, que pi-subagents escribe al momento; `ui/work/subagentSteps.ts` lo lee cada 2 s solo mientras trabaja y alguien lo mira). «Corregir» abre un campo en la tarjeta (Enter manda, Esc cancela, vacío se sacude); «Detener» lo para. Nada de `window.prompt` ni modales.
- **Contexto › Agentes** (antes «En paralelo»): una fila por subagente con estado, en qué va y su tiempo; clic lleva a su tarjeta y la resalta.
- **El intento** muestra su hora en la cabecera («13:12–13:49 · 37 min», o «desde 13:12») y la línea de estado dice «Terminó a las 13:49».
- **Pruebas:** `scripts/ui/conversacion-test.ts` (16 casos, incluye horas por parte y pasos leídos del archivo) y `sessions.rs › subagentes_guardados_por_id`. Probado en vivo con subagentes Explore y general-purpose: tarjetas, pasos, Corregir, Detener, «Mientras no estabas» y 1040 px sin desborde.

## Fuentes

- [1] OpenUI, «The State of Generative UI 2026: A2UI, AG-UI, MCP Apps compared»: https://www.openui.com/blog/state-of-generative-ui-report
- [2] CopilotKit, «The Developer's Guide to Generative UI in 2026»: https://www.copilotkit.ai/blog/the-developer-s-guide-to-generative-ui-in-2026
- [3] A2UI (Agent-to-User Interface), README: https://github.com/a2ui-project/a2ui
- [4] A2UI v1.0, «Catalogs»: https://a2ui.org/concepts/catalogs
- [5] Vercel Labs, json-render, README: https://github.com/vercel-labs/json-render
- [7] Model Context Protocol, «MCP Apps»: https://modelcontextprotocol.io/extensions/apps/overview
- [8] MCP Apps, especificación 2026-01-26: https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
- [9] Google Research, «Generative UI: A rich, custom, visual interactive user experience for any prompt»: https://research.google/blog/generative-ui-a-rich-custom-visual-interactive-user-experience-for-any-prompt
- [10] Leviathan et al., «Generative UI: LLMs are Effective UI Generators» (proyecto): https://generativeui.github.io
- [11] Nielsen Norman Group, «Generative UI and Outcome-Oriented Design»: https://www.nngroup.com/articles/generative-ui
- [12] OpenAI, Apps SDK «UI guidelines»: https://developers.openai.com/apps-sdk/concepts/ui-guidelines
- [13] Microsoft Learn, «HostConfig for Adaptive Cards»: https://learn.microsoft.com/en-us/adaptive-cards/rendering-cards/host-config
- [14] Storybook, «Manifests»: https://storybook.js.org/docs/ai/manifests
- [15] Figma, «Design systems and AI: Why MCP servers are the unlock»: https://www.figma.com/blog/design-systems-ai-mcp
- [16] pi-tidy, plegado de herramientas para Pi, README: https://github.com/Andy8647/pi-tidy
- [17] Zed, «Agent Panel»: https://zed.dev/docs/ai/agent-panel
- [18] Anthropic, «Redesigning Claude Code on desktop for parallel agents»: https://claude.com/resources/articles/claude-code-desktop-redesign
- [19] Smashing Magazine, «Practical Interface Patterns For AI Transparency (Part 2)»: https://smashingmagazine.com/2026/05/practical-interface-patterns-ai-transparency
- [20] Tambo AI, README: https://github.com/tambo-ai/tambo

## Estado

- **9 dic, decisión del usuario:** «obviamente no vamos a usar ui generativo abierto de momento». Se construyen F5.3a y F5.3b; la vista libre (F5.3c) queda fuera.
- **F5.3a hecha (9 dic):** `src/ui/work/` (registro de herramientas, partes, pasos, tarjetas, línea de estado, visor), «Contexto» en el panel de la orilla (`views/TaskContext.tsx`, por portal en el lugar de «Ahora»). Los permisos pedidos antes de abrir la tarea salen de Inicio (inbox) y van igual al final de la conversación. Con 2600 mensajes, cada fragmento del streaming cuesta p50 5.6 ms (`bench/chat/largo.js`).
- **F5.3b hecha (9 dic):** catálogo `src/ui/blocks/spec.ts` (doc para el modelo, ejemplo, mal escrito, `parse`, `splitBlocks`, `trailingQuestion`, `promptText`) y `Blocks.tsx` (cómo se ve cada uno). El motor lo lee del mismo archivo (`engine/extensions/blocks.ts`, solo en conversaciones de Pilas y no en rutinas sin supervisión). Prompt base medido con `PILAS_DESKTOP=0 SMOKE_ARGS=--no-skills npm run smoke -- zai/glm-5-turbo "di ok"`: 5725 → 5939 (+214; el texto para el modelo quedó en inglés y corto: en español con «» costaba +286). Elegir una opción la manda como tu respuesta y el bloque queda «Elegiste …»; una respuesta que termina en `:::opciones` pone la línea en «Te necesita · Pregunta» y, en Rust (`runs.rs › trailing_question`), el aviso de Inicio es de pregunta con su texto; los avisos van sin las marcas de los bloques (`without_block_marks`). Ajustes › «Bloques de la conversación» muestra cada bloque bien y mal escrito, y lo que lee el modelo. Probado con glm-5-turbo: usó comparar, aviso, opciones, pasos y resultado sin que se lo pidieran por nombre.
