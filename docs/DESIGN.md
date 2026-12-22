# Sistema de diseño (v1)

Vive en `src/ui/` (CSS con variables y componentes React pequeños, sin dependencias nuevas). Las pantallas lo importan de `../ui`. `main.tsx` carga `ui/index.css` antes que todo, así que lo de cada pantalla se apoya en él.

El porqué de cada decisión (una sola luz, volumen «Sutil», etiquetas planas, paneles de orilla, movimiento) está en `docs/UX-INICIO-Y-NAVEGACION.md` §4 y §10. La maqueta de referencia es `Inicio v15.html` (las maquetas de diseño viven fuera de este repo).

**Regla:** una pantalla nueva o rediseñada usa solo esto. `App.css` viste lo que aún no pasa al sistema (Proyecto, Tarea, Ruta, Rutinas, Ajustes, Ctrl+K y los diálogos) y se adelgaza pantalla por pantalla (F5.4). Para no chocar con él, las clases del sistema tienen nombres propios (`.btn--primary`, `.state-badge`, `.tag`, `.nav-panel`, `.now-panel`…).

## Archivos

| Archivo | Qué tiene |
|---|---|
| `tokens.css` | Color, tipografía, radios, sombras, movimiento, `@keyframes` y las variables registradas de los paneles (`--side-k`, `--now-k`) |
| `components.css` | Íconos, botones, etiquetas, superficies, resultado en su lugar, ayudas y avisos |
| `shell.css` | Estructura de la ventana: menú, vista y «Ahora» como paneles de orilla, asas y lo adaptable |
| `icons.tsx` | `Icon`, `EdgeIcon` |
| `Button.tsx` | `Button`, `IconButton`, `SplitButton`, `PopMenu` |
| `Badge.tsx` | `StateBadge`, `Tag`, `Counter` |
| `toast.tsx` | `notify`, `dismissToast`, `undoLast`, `ToastHost` |
| `tooltip.ts` | `installTooltips` |
| `panels.ts` · `EdgeHandle.tsx` | Estado de los paneles y su asa |
| `motion.ts` | `reducedMotion`, `replay`, `useBump`, `useFlip`, `collapse` |
| `blocks/` | Bloques que escribe el modelo (F5.3b): `spec.ts` (catálogo), `Blocks.tsx` (`Block`) y `blocks.css` |
| `work/` | La conversación (F5.3a): `describe.ts` (qué hizo cada herramienta, en una línea), `group.ts` (los mensajes en partes), `Work.tsx` (`StepGroup`, `StepRow`, `EditCard`, `PermissionCard`, `StatusLine`, `PlanDots`, `OutputViewer`, `MoreMenu`, `SysLine`, `Inline`), `Running.tsx` + `running.css` («En marcha») y `work.css` |

## Tokens

**Color** (solo por variable; nada de colores sueltos en las pantallas):

| Papel | Variables |
|---|---|
| Fondo (una cuadrícula de borde a borde) | `--bd-base`, `--grid`, `--bd-light-1`, `--bd-light-2` |
| Superficies | `--pane-bg` (vidrio de los paneles), `--surface-2` (tarjetas), `--sunken` (hundido) |
| Bordes | `--hairline`, `--border`, `--border-strong` |
| Texto | `--text`, `--text-2`, `--muted`, `--faint` |
| Acento (azul marino) | `--accent`, `--accent-hover`, `--accent-soft` |
| Estados | `--ok`/`--ok-soft` (hecha), `--warn`/`--warn-soft`/`--warn-tint`/`--warn-ink` (te necesita), `--err`/`--err-soft` (falló) |
| Campos tallados | `--well-bg` (su fondo; el hundido es `--sh-well`) |

**Tipografía (v1):** **Inter para todo** — UI, prosa y títulos — embebida (`ui/fonts/Inter-var-latin.woff2`, variable 100–900, SIL OFL 1.1; declarada en `ui/fonts.css`) para que Pilas se vea igual en macOS y en Windows. `--font` la usa con respaldo de Segoe UI/system-ui. El trato **display** (`--w-display: 700`, `--ls-display: -0.022em`) no es otra cara: es Inter a 700 con el tracking apretado, y va en los títulos de respuesta (`h1`–`h4`), el título de la decisión, el título de la tarea y la marca de Pilas; los encabezados de tabla van en versalitas (11.5 px, tracking 0.04 em). `--mono` (Cascadia/JetBrains/Consolas) solo en comandos, rutas y tiempos. Escala: 12 · 13 · 14 · 16 (prosa) · 17 (decisión) · 20. La prosa en Inter y no en serif: decisión de Fabian (18-dic) tras comparar Fraunces, Source Serif 4, Newsreader y Literata en `~/Desktop/outputs/pilas/redisenio/tipografias.html`.

**Forma:** radios `--r-s` 6, `--r-m` 10, `--r-l` 14; el espacio va de 4 en 4 (4, 8, 12, 16, 24).

**Volumen «Sutil»** (una sola luz, arriba a la izquierda: sombras abajo y un poco a la derecha, brillos en los cantos de arriba y de la izquierda):

| Variable | Para |
|---|---|
| `--sh-xs` | controles chicos |
| `--sh-card` · `--sh-md` | tarjeta en reposo · al pasar el ratón o elegida |
| `--sh-pane` · `--pane-blur` | paneles de vidrio |
| `--groove` | carril «Profundo» donde se mete cada botón |
| `--sh-well` | campos tallados (cajas de respuesta) |

**Movimiento:** `--t-press` 80 ms (presionar), `--t-quick` 140 ms (cambios chicos), `--t-move` 240 ms (abrir y cerrar), `--t-emph` 450 ms (énfasis), `--t-panel` 300 ms (paneles). Curvas: `--ease-out` al entrar, `--ease-in` al salir, `--ease-spring` solo en contadores y `--ease-panel` en los paneles.

## Acciones

- `Button`: variantes `primary`, `secondary` (por defecto), `ghost` y `danger`; tamaños `md` (32 px) y `sm` (28 px). `icon` pone un ícono antes del texto, `kbd` muestra el atajo en la ayuda y `sending` cambia el ícono por un círculo que gira mientras se envía.
- `IconButton`: botón de solo ícono, siempre con `label` (es su nombre y su ayuda).
- `SplitButton`: la acción principal y una flecha con más opciones (`PopMenu`).
- `PopMenu`: menú con teclado (↑/↓, Enter, Esc) que se cierra al hacer clic afuera. Con `listbox` es una lista de elección: `selected` marca la elegida con palomita (y el foco empieza en ella), `group` dibuja un encabezado y `icon` va antes de la etiqueta.
- `Select`: la lista de elección del sistema; **sustituye al `<select>` nativo** en toda la UI. `button` (por defecto) es la tecla 3D; `quiet` es texto plano con caret para lo que vive en una línea de estado (modelo, permisos, intento, proyecto de la tarea). La lista mide su contenido y, cerca de una orilla de la ventana, se corre para no salirse. En una línea estrecha el botón cerrado puede decir menos que la lista: `short` por opción («alto» en vez de «razonamiento alto») y `icon` del control, que dice qué se elige (el razonamiento de la caja de la tarea: ícono `think` + nivel).

Reglas: como máximo una principal por tarjeta, abajo a la derecha. La etiqueta dice el resultado («Marcar hecha», «Permitir», «Responder»), no el gesto. Quitar siempre es la × de la esquina, con un aviso que ofrece «Deshacer». Solo lo que se presiona tiene relieve. Un botón que abre algo en su lugar («Cambiar carpeta…») se queda hundido (`is-pressed`) mientras está abierto.

## Formularios

- `.well`: campo tallado de una línea (32 px, el mismo hundido que la caja de respuesta). Con `shake` (vía `replay`) dice que falta algo.
- `.form-field`: etiqueta arriba y campo abajo; «(opcional)» va en `<span class="optional">`.
- `.linkbtn`: un enlace dentro de un texto que hace algo ahí mismo («otra ubicación»).
- `Select` (ver Acciones) para elegir entre varios; nunca un `<select>` nativo (se ve distinto en cada plataforma y no sigue los tokens).

## Etiquetas

Planas: sin brillo ni sombra.

- `StateBadge`: el tipo de aviso con palabra, color e ícono. Tonos: `need` (ámbar: «Te necesita», «Pregunta»), `review` (azul: «Para revisar»), `fail` (rojo: «Falló»), `ok` (verde) y `routine` (gris: «Rutina»).
- `Tag`: un dato que sirve para decidir («1 archivo», «2 propuestas»); con `code`, en mono (un comando). Si no cabe, se corta con «…»; con `title`, la ayuda muestra el texto completo. `icon` pone un ícono chico antes, `tone="accent"` dice a qué pertenece («ya es «Pilas»») y `small` es para filas densas (listas de carpetas).
- `Counter`: un número teñido. `warn` (ámbar) si algo te necesita, `run` (azul) para lo que corre y `calm` (gris) para lo demás; da un brinco breve cuando cambia.

El modelo y el costo no van en las tarjetas: se ven en la tarea.

## Íconos

SVG en línea con trazo fino (1.8) y sin emoji. `Icon` mide 16 px (`small`: 14 px); con `drawn`, el trazo se dibuja al aparecer. Nombres: `home`, `tray`, `folder`, `loop`, `gear`, `plus`, `chev`, `x`, `check`, `alert`, `eye`, `fail`, `open`, `play`, `clock`, `circle`, `half`, `file`, `send`, `stop`, `folderOpen` (abrir una carpeta que ya tienes), `folderPlus` (proyecto nuevo), `drive`, `branch` (git), `chevr` (entrar), `search` (buscar), `clip` (adjuntar), `lock` (permiso seguro), `shield` (permiso estricto), `agent` (un agente; también el modo de permisos «auto») y `think`, `mem`, `code`, `desk`, `term` para los bloques. `EdgeIcon` es el ícono de las asas.

## Avisos y ayudas

- `notify(texto, { tone, action, undo, ms })` muestra un aviso abajo. Duración: 5 s con `undo` (también Ctrl+Z, fuera de los campos de texto), 9 s con `action`, 7 s si es error y 3.5 s en otro caso. Una línea abajo muestra cuánto queda y se pausa con el ratón encima. `toast()` y `toastError()` de `components/ui.tsx` pasan por aquí. `ToastHost` se monta una vez, en `App`.
- `installTooltips()` (una vez, en `App`) cambia el `title` del sistema por una ayuda propia a los 450 ms, con el atajo de `data-kbd`. En el menú y en las asas sale de lado. No aparece si el texto ya se ve completo.

## Estructura de la ventana

**v1: la barra de títulos es de la app** (`components/Toolbar.tsx`, `.toolbar`). `.app` tiene dos renglones: la barra (`--tb-h`, 38 px) arriba, y abajo las tres columnas. La barra arrastra la ventana con `data-tauri-drag-region` en el elemento que recibe el mousedown (la barra, la marca y el hueco central; los controles no lo llevan); **exige `core:window:allow-start-dragging` y `core:window:allow-internal-toggle-maximize` en `capabilities/default.json`** — `core:default` no los trae y sin ellos el arrastre falla en silencio. Doble clic en la barra = zoom. `-webkit-app-region` no sirve: WKWebView lo ignora. A la izquierda la marca y el asa del menú; al centro lo que la vista ponga (`.tb-grow`); a la derecha «Buscar o empezar algo…» (la paleta, ⌘K) y el asa de la orilla. En macOS la ventana no tiene barra nativa (`src-tauri/tauri.macos.conf.json`: `titleBarStyle: Overlay`, `hiddenTitle`, semáforos en `16, 19`: la `y` de `trafficLightPosition` no es el hueco superior sino el alto extra del contenedor de la barra — AppKit deja los botones 7 px sobre su fondo, así que el hueco real es `y − 7`; 19 los centra en los 38 px) y `.app.is-mac` fija `--lights-inset: 84px` para que la marca empiece después de los semáforos; en Windows la barra nativa se queda y el hueco es 0. Con menos de 900 px, los paneles que salen encima empiezan debajo de la barra.

Debajo de la barra, `.app` es una rejilla de tres columnas: el menú (`.nav-panel`), la vista (`.main`; en Inicio, `.main.main--home`) y «Ahora» (`.now-panel`, solo en Inicio, con la clase `has-now`).

- Cada panel se mueve con una variable registrada: `--side-k` y `--now-k` (1 = afuera, 0 = recogido). De ella salen el ancho de su columna, la posición del panel y la de su asa, el velo y qué tanto se ve cada cosa (`--full`: lo que solo vive en el menú completo; `--mini`: lo que solo vive en la barra de íconos; `--room-r`: el lugar de la pestaña de «Ahora»).
- El menú va de `--side-w` (232 px) a `--rail` (56 px) y nunca desaparece. «Ahora» mide `--now-w` (300 px), sale de la pantalla y deja su pestaña.
- `usePanels()` da el estado, `setPanel` y `togglePanel` lo cambian, `panelClasses()` da las clases de `.app` y `closeOverlay()` recoge el que salió encima. Se guarda en `localStorage` (`pilas-paneles`).
- Con menos de 900 px de ancho, los paneles salen encima con velo (`overlay`); Esc, un clic afuera o elegir otra vista los recoge.
- `EdgeHandle`: el asa de cada panel; vive en la barra de títulos (la del menú junto a la marca, la de la orilla a la derecha). Responde a un clic o a un jalón (al soltar decide por dónde quedó o hacia dónde lo aventaste). La de «Ahora» lleva el número de lo que corre (`count`), en ámbar si algo espera tu permiso (`waiting`).
- Atajos: Ctrl+B (menú) y Ctrl+Alt+B («Ahora»).
- Una vista que se desplaza por su cuenta (Inicio, «Nuevo proyecto») quita el margen de `.main` con `main--home` o `main--flush`.
- Mientras arrastras algo del Explorador sobre la ventana, `.app` lleva `is-dropping` (`work/drop.ts`): el menú dice qué pasa si lo sueltas y las zonas para soltar se encienden.

Trampas conocidas:

- Una columna de la rejilla con `minmax(0, 1fr)` evita que el contenido largo empuje los paneles. Su mínimo de contenido sí cuenta.
- Lo que anima un cierre solo debe recortar mientras se cierra: si recorta siempre, corta la sombra de la tarjeta.
- No anidar `backdrop-filter` dentro de un panel que ya lo tiene, porque pinta una franja más blanca.

## Movimiento

- `reducedMotion()` lee al momento la preferencia de Windows («reducir animaciones»). Con ella activa, el CSS apaga transiciones y animaciones y el código salta directo al final.
- `replay(el, clase)` vuelve a lanzar una animación de CSS (resaltar, sacudir, asomarse).
- `useBump(valor)` hace brincar un número cuando cambia.
- `useFlip(contenedor, deps)` desliza las filas con `data-flip` a su nuevo lugar cuando cambia el orden; lo nuevo entra desde arriba y se resalta.
- `collapse(el, abierto)` abre o cierra un bloque animando su alto (plegar Proyectos en el menú).

Reglas (UX §4.7): toda acción responde donde se hizo en menos de 100 ms; el movimiento explica a dónde van las cosas; nada más brinca; lo que corre se ve vivo y tranquilo; lo que te necesita se resalta una vez al llegar.

**Microinteracciones (v1): cada pieza dice qué es con cómo responde.** Presionar hunde la tecla 3D (`--t-press`) o encoge la quieta (`scale(.97)`); el hover revela el ícono que se iba a volver azul y la lista que se abre gira su caret 180°; un valor que cambia da un brinco corto (`pop-in` en la etiqueta de un `Select`, `bump` en un contador) para que se note sin leer; la palomita de la opción elegida entra deslizándose (`rise-in`, `--t-quick`); las listas y menús crecen desde su esquina (`menu-in`); lo que corre lleva latido (`.live`, 2.4 s) y lo que llega se resalta una vez (`is-flash`). Duraciones: `--t-press` 80 ms, `--t-quick` 140 ms, `--t-move` 240 ms, `--t-emph` 450 ms. Nada anima por decoración: si un movimiento no explica causa, destino o cambio, no va. Con «reducir animaciones» todo salta al final.

## Componentes con datos

Piezas que usan dos pantallas o más pero hablan con Rust, así que viven en `src/components/` y no en `src/ui/` (el sistema no importa `work/api`):

- `ProviderConnect` (`components/ProviderConnect.tsx` y `.css`): «Conectar» un proveedor en su misma fila. `useProviderConnect()` guarda la fila abierta y hace el inicio de sesión (OAuth de Pi; el navegador lo abre la UI) y la llave (se prueba con una respuesta de una palabra); `ProviderRow` pinta la fila con sus botones, el código o la llave abajo y, con `connected`, «Conectado». La lista de proveedores es una sola, `work/providers.ts`. Lo usan Equipo › Modelos y la primera vez (`views/Welcome.tsx`).
- `FolderChooser` (`components/FolderChooser.tsx` y `.css`): elegir una carpeta sin salir de Pilas. Las sugeridas y un explorador en línea (`exploreOnly` va directo al explorador; `here` marca la carpeta del proyecto como «la de ahora»). Avisa la ruta con `onPick` y no decide nada. Con él: `FolderFacts` (las etiquetas «ya es «X»» y «git»), `FolderDropZone` (soltar una del Explorador), `folderLeaf` y `sameFolder`. Lo usan «Nuevo proyecto» y Proyecto › «Trabaja en».

## La conversación

La Tarea pinta su conversación con `src/ui/work/` (docs/UX-CONVERSACION.md §8). Ningún mensaje se pinta como texto crudo de una herramienta:

| Pieza | Qué muestra | Reglas |
|---|---|---|
| `StepRow` | Un paso: chevron (si tiene detalle), ícono o círculo que gira, qué hizo en pasado (`title`) o qué hace (`act`), sus datos como `Tag` y cuánto tardó | Al abrirlo: el comando y las últimas 12 líneas; «Ver toda la salida» abre `OutputViewer` encima de la conversación (nunca una barra dentro de otra). Esperando permiso: candado y «espera tu permiso» en ámbar |
| `StepGroup` | Los pasos entre dos cosas que dice el modelo | Uno solo es su renglón; varios se pliegan en «N pasos» con íconos y resumen. Lo que corre y lo que falló siempre a la vista. «Pensó» y el plan son pasos tenues que no cuentan |
| `EditCard` | Un archivo que cambió, con su diff corto | Nunca se pliega; «Ver en Resultados» |
| `PermissionCard` | Un permiso, donde ocurrió | «No permitir» y `SplitButton` «Permitir ▾» (en esta tarea). Al contestarlo queda una `SysLine` antes del paso |
| `StatusLine` | Una sola línea sobre la caja: Trabajando · Te necesita · Para revisar · Falló · En cola · Hecha · Lista | El encabezado no repite el estado. Lleva la acción que toca (Parar, Ver, Revisar cambios, Marcar hecha, Reintentar) y `MoreMenu` para lo demás |
| `describeTool` | El registro de herramientas (y, en `bash`, de programas: git, pruebas, compilar, buscar…) | Lo desconocido cae en «Corrió `comando`». Para una herramienta nueva: una entrada en `describe.ts` y su caso en `scripts/ui/conversacion-test.ts` |

**Bloques que escribe el modelo** (`src/ui/blocks/`, F5.3b): `spec.ts` es el catálogo y la única fuente (lo que lee el modelo, ejemplo, mal escrito y `parse`); `Blocks.tsx` decide cómo se ve cada uno (`resultado`, `opciones`, `comparar`, `aviso`, `pasos`, `datos`) y `blocks.css` lo viste. El modelo nunca elige colores, tamaños ni íconos. Para agregar un bloque: su entrada en `spec.ts`, su pieza en `Blocks.tsx`, su caso en `scripts/ui/conversacion-test.ts`, medir el prompt con smoke y revisarlo en Ajustes › «Bloques de la conversación».

`StateBadge` tiene dos tonos más para la línea de estado: `run` (Trabajando, con el punto que late) y `queued` (En cola).

## Vistas (F5.4): una sola estructura para cada sección

`src/ui/View.tsx` + `ui/view.css`. Proyecto, Equipo, Memoria, Rutinas y Ajustes viven en la misma pieza; Inicio (Actividad) y la Tarea (lienzo) tienen la suya (la Tarea usa `ViewTabs` para Conversación · Resultados). Cada vista guarda lo propio en su CSS (`views/Project.css`, `Routines.css`, `Roadmap.css`…) con tokens; `App.css` ya solo viste lo que falta (Resultados y sus diálogos, Conocimiento e Historial, Ctrl+K, Markdown).

- `ViewPanel`: el panel de vidrio que llena la columna central (10 px de margen; `main--flush` en `App.tsx`), con su encabezado: título (16 px, display), una frase (`sub`), acciones chicas a la derecha (`actions`) y lo que la sección necesite debajo (`meta`). Sin `title`, sin encabezado (una página interna pone el suyo). `scrollAll` hace que el encabezado se desplace con el contenido (el del proyecto, alto por su carpeta); sin él se quedan el encabezado y las pestañas.
- `ViewTabs`: pestañas con subrayado del acento, su número (`Counter` calm) y `end` a la derecha en el mismo renglón; con poco ancho se desplazan a lo ancho. ←/→ eligen.
- `ViewBody`: el cuerpo que se desplaza, con una columna centrada de 940 px (`wide`: todo el ancho).
- `ViewSection`: un grupo con rótulo en versalitas, su número plano y una acción chica a la derecha. Sin caja: la pone lo que va dentro.
- `Segmented`: elegir uno entre pocos (Lista · Tablero; Cada día · Ciertos días): carril tallado y la elegida en relieve. `role="tablist"` si cambia qué se ve, `radiogroup` si es un dato. Una opción sin `label` es solo ícono (con `ariaLabel`); `block` reparte el ancho (un campo de formulario); `disabled` apaga todo. Es el único: Memoria, Mapa, Llevar, agentes, vista previa, Conocimiento y la región de z.ai lo usan (antes había cuatro copias: `.seg`, `.mm-seg`, `.ag-seg`, `.pv-seg`).
- `Section` (`components/ui.tsx`) es `ViewSection` con el nombre de siempre: un solo rótulo de grupo en toda la app.
- Carriles (`.lanes`, `.lane`, `.lane-head`, `.lane-card`, `.lane-add`, `.lane-empty`): el tablero del proyecto y la Ruta. Columna hundida, tarjetas de papel; estados `.can-drop`, `.is-over`, `.is-dragging`, `.drop-before`. El número de columnas y su mínimo van en `--lanes` y `--lane-min`.
- `StateIcon` (`ui/Badge.tsx`): el estado de una tarea en un ícono (trabajando gira; te necesita y espera en ámbar; falló en rojo; para revisar, en curso y lo que corre en azul; hecha en verde). Lo usan Actividad, las filas y tarjetas del proyecto y la Ruta (`Glyph` → `taskState()`).
- `Tag tone="warn"`: una advertencia que se puede aceptar (vencida).
- El panel es contenedor `vp` (`@container vp (…)`); una vista que necesita su propio nombre lo agrega (`container: vp team / inline-size`).

## Cómo agregar algo

1. Si ya existe en `src/ui/`, se usa tal cual.
2. Si es nuevo y lo van a usar dos pantallas o más, va en `src/ui/` con nombre propio y se documenta aquí.
3. Lo de una sola pantalla va en el CSS de esa vista (p. ej. `views/Home.css`), solo con tokens.
4. Se revisa en la instancia de prueba (`scripts/ui/lanzar-prueba.mjs`) a ~1040 y ~1670 px, a 860 px para la ventana angosta y con «reducir animaciones».
5. La tienda (`work/store.ts`), las conversaciones (`pi/store.ts`) y la ruta (`nav.ts`) no importan de `../ui` ni de `components/ui`. Así, editar el sistema en caliente no las vuelve a ejecutar; si un cambio las alcanza, recargan la ventana entera.

## El lienzo (v1): la conversación

- **Lienzo** (`.lienzo`, tokens `--lienzo-bg`): la superficie blanca con borde y sombra donde transcurre una vista (hoy la Tarea). Los paneles de orilla son vidrio; esto es papel. La cuadrícula queda solo en los caños.
- **Dos voces.** La tuya: bloque teñido (`--accent-soft`) a la derecha, `max-width: min(76%, 640px)`, radios `r-m r-m r-s r-m`, peso 600, con la etiqueta `TÚ` (`.who`). La de Pilas: su marca `π PILAS` (`.who.pilas`, quieta) sobre prosa plana. Columna `--prose: min(var(--col) - var(--rail), clamp(680px, 80cqi, 960px))`; lo ancho (tablas, código) se queda en su caja y se desplaza.
- **Riel con traza** (`.tp::before/::after`): una línea continua a 44 px con una marca por parte; la tuya lleva la marca azul. La hora (`.tp-t`) solo cuando cambia el minuto.
- **Turno** (`work/Turn.tsx`): línea quieta arriba — `Turno N · 18:37 → 18:55 · 18 min · 9 pasos · 4 archivos` — que pliega el turno entero (`.turn-body[hidden]` gana a cualquier `display`). Se numera solo con la conversación completa a la vista.
- **Entrega** (`.deliver`): cierra cada turno terminado; una línea plana — `✓ Entregó · N pasos · archivos · Ver cambios` — sin otra tarjeta.
- **Decisión** (`work/Decision.tsx`): el mismo esqueleto para la pregunta del modelo (`:::opciones`), el permiso y la pregunta de Pi. Papel ámbar (los valores de `.wcard.is-need`), la pregunta a 600/16 px, el comando en `.out`, y las opciones como **renglones** (`.dopt`: radio, etiqueta, razón en una línea, `Recomendada`, su número). Teclado: `1…n` elige, `Enter` manda; nada se manda sin elegir (un permiso no se concede por accidente). Un clic manda directo. Debajo, la nota y las teclas.
- **Barra de escribir flotante** (`.conv-dock` absoluto, desvanecido `linear-gradient(180deg, transparente, var(--lienzo-bg) 58%)`; `.conv-scroll` deja 190 px abajo): la **cápsula** 3D (tokens `--cap-bg`, `--sh-cap`, foco con anillo `--accent` al 18 %), dentro adjuntar y dictar planos y solo **Enviar** con relieve (`.cbtn--send`); Detener, plano. Debajo, la línea de estado a `--fs-status` (13 px) con modelo, razonamiento (compacto, solo si el modelo tiene algo que elegir), permisos y memoria como `Select` quiet; el modelo es lo único que se recorta.
- **Lo que te necesita** cuenta como visible solo si queda por encima de la barra flotante (`checkNeed` descuenta el alto de `.conv-dock`).
- **Cabecera de la Tarea en una línea**: `‹` volver · pulso · título (envuelve) · `vencida` · **Ficha** · `···`. La ficha (`.task-sheet`, un `pop-menu` que abre hacia adentro) guarda hecho cuando, fecha y para hoy (icono `sun`), proyecto, hito y notas; intento, modelo, carpeta y tokens siguen en la línea de pestañas y en Contexto.

Microinteracciones del lienzo: la decisión entra con `rise-in`; el radio del renglón se llena con `--ease-spring` en `--t-press`; la marca del riel no anima (es fija); la cápsula enciende su anillo con `--t-quick` al enfocar; el chevron del turno gira al plegar.

## Presencia (v1): qué corre, dónde, y llévame al punto justo

- **Un solo panel «Actividad»** en la orilla derecha de todas las vistas (`views/NowPanel.tsx`: `ActivityPanel` sin tarea abierta; `ActivityBody` como pestaña de la tarea junto a Contexto y Vista previa). Secciones, en este orden: **Te necesitan** (permisos, preguntas y fallas pendientes, sin repetir tarea — `useNeeds`), **Corriendo** (agrupado por proyecto; cada fila con su paso actual `runLine`, su reloj y la barra del plan; «Espera turno» para la cola), **Entregó mientras no estabas** (lo que terminó desde que te fuiste, según `presence.rs`), **Para hoy** y **Recientes**. El asa de la barra dice «Actividad» con el contador de lo que corre; ámbar si algo te necesita.
- **Al punto justo**: `navigate({ kind: "task", id, focus })` con `focus: "need"` (la decisión que espera: `[data-need]`, al centro y con `is-flash`), `"delivery"` (la última entrega `.deliver`) o `"proposals"`. Un clic en un aviso del sistema (`attentionRequested` con ítem) abre la tarea en su punto, no en Inicio.
- **El menú sabe qué pasa**: bajo el nombre de un proyecto, si algo corre ahí, «qué hace ahora» (`.nav-txt > .now-what`: la actividad de su única ejecución, «N trabajando», o «te necesita» en ámbar). Solo en el menú completo.
- **En silencio** (`work/presence.ts`): Rust manda `RunPulse { run_id, idle_ms }` — uno por registro o línea de error (máx. uno por segundo) y, cada 30 s, el de toda ejecución viva sin salida desde hace 15 s o más. `store.touch` guarda cuándo habló por última vez cada ejecución. A los **90 s** sin novedad la línea de estado lo dice («1:40 sin novedad», ámbar) y la fila de Actividad pone su reloj y su línea en ámbar (`.is-quiet`); a los **4 min** («¿se colgó?», rojo) aparecen Reintentar y Detener. El vigilante de Rust sigue fallando la ejecución a los 5 min (15 con modelo local). Un motor que deja de emitir no se ve como «sigue trabajando».
- **«En marcha»** (`work/Running.tsx`, `docs/UX-EN-MARCHA.md`): lo que corre de fondo se vigila y se detiene desde un lugar fijo, nunca solo desde el mensaje que lo lanzó. Bandeja sobre la caja de escribir (mide su alto en `--tray-h` y la conversación lo deja libre) y panel de todas las tareas desde el pie del menú. Ámbar = lleva 3 min sin novedad. Con el cursor encima, las filas no cambian de lugar.
- Microinteracciones: lo que te necesita llega con `is-flash` una vez; el reloj de lo que corre avanza cada segundo; la fila que calla no deja de latir, solo cambia de color.

## Lugares (v1): proyectos como lugares, cerrar sin ceremonia

- **Conmutador de proyecto en la barra** (`components/ProjectSwitcher.tsx`, `.pswitch*` en `shell.css`): el proyecto donde estás —nombre, punto de «algo corre aquí» y caret—; al abrirlo, un campo y la lista de proyectos con «qué hace» («2 trabajando», la actividad de su única ejecución, o «te necesita» en ámbar) y, bajo cada uno, sus conversaciones activas (punto azul late, ámbar quieto si te necesita; un clic va a la tarea, o a su decisión). Escribes un nombre que no existe → **«Proyecto nuevo «x»»** y Enter lleva a elegir la carpeta con el nombre puesto (`new-project` con `name`). **Cerrados** al final: un clic lo reabre. Teclas ↑/↓ · Enter · Esc.
- **Portada del proyecto = sus conversaciones** (`views/Project.tsx` › `ListView`): **Te necesitan** (permiso, pregunta o falla) · **En curso** (ejecución viva o recién entregada; la fila dice el paso actual o «entregó hace 10 min», y al final quién: modelo o agente) · **Siguiente** · **Backlog** · **Hechas** plegadas, sin tachado. Ya no hay sección «Revisión»: un turno terminado es una entrega. Filas con íconos del DS (`sun` para hoy, `play` para ejecutar, `flag` en el hito) y el menú `···` sobre `MoreMenu`.
- **Cerrar sin ceremonia**: en una conversación entregada, la marca `✓` aparece al pasar el ratón por la fila (o `E` con la fila enfocada) o por el título de la tarea (o **⌘⇧Enter**); nada de barras ni botones grandes. Un **proyecto** se cierra desde su fila en el menú (`✓` al pasar el ratón) o con «Cerrar proyecto» en su cabecera; vive en **Cerrados** y vuelve con un clic.
- **Inicio sin «Para revisar»**: Rust ya no crea un aviso `review` por turno terminado (solo la pregunta); los que quedaron abiertos de antes se dan por resueltos al arrancar.
- Microinteracciones: el caret del conmutador gira al abrir; la lista entra con `menu-in`; la marca `✓` crece un 12 % al pasar y se hunde al pulsar; los proyectos cerrados se ven al 72 %.

## El visor (v1): lo que creó la tarea, a lo grande

- **Un modal, no un panel** (`components/Viewer.tsx`, `Viewer.css`): la conversación no se encoge. Papel centrado (`min(1280px, 94vw) × min(880px, 92vh)`), sombra de papel sobre la app atenuada (velo al 34 % + desenfoque de 3 px), entra con `rise-in`. Barra: nombre del archivo · hoja `‹ n / N ›` · zoom `− Ajustar +` · cerrar. Pie: `Esc` · `←`/`→` hoja · `+`/`−` zoom · `0` ajustar · «arrastra para moverte» · `⌘ + rueda`.
- **Documentos** (Office por `preview_office`): miniaturas al costado (`.viewer-thumb`, la actual con anillo del acento), clic = ir a la hoja; la hoja a la vista se sigue con `IntersectionObserver`.
- **Imágenes y hojas con zoom**: `null` = ajustar · `0` = tamaño real · pasos 125/150/200/300/400 %. Con zoom el escenario se arrastra (`.is-pan`, `cursor: grab`) y ⌘/Ctrl + rueda acerca o aleja. PDF y páginas en vivo siguen siendo los del `Preview`.
- **Qué se ve** sigue siendo `views/Preview.tsx` (en modo `modal`: sin renglón propio ni pie; el selector de archivo pasa a su barra). Se abre desde la miniatura de una creación en la conversación, un enlace o adjunto (visor de menciones), una edición (`Ver`), o el aviso **«Creó informe.html · Ver»** cuando la tarea crea algo por primera vez (ya no se abre solo: un modal que salta interrumpe). La pestaña «Vista previa» de la orilla desaparece: quedan Actividad · Contexto.

## Barrido (fase 5): un solo sistema en toda la app

- **Cero `<select>` nativos** (eran 20 fuera de la Tarea): Ajustes › Permisos, Rutinas (día, cada cuánto, desde/hasta, y el formulario: proyecto, sin supervisión puede, resultado, si la PC estaba apagada), Ruta (hito de la tarea, columna y confianza del hito), Equipo (modelo, vale en, dónde, razonamiento, predeterminado del arranque) y General › «Mover todas a…» y Ruta › «Exportar…», que ahora son `Button` + `PopMenu`. Los nombres de clase heredados de los `<select>` (`perm-mode`, `team-select`, `milestone-move`) no se reutilizan: arrastraban su CSS (`proj-perm`, `team-model`, `ms-task`).
- **Cero glifos de texto en la UI**: ▶ ☐ ↻ # › “ de la paleta → `play` `tray` `loop` `folder` `chevr` `search`; ↻ de Rutinas, ◆ de hitos, ☀ de hoy, 🗺 de «Planifica conmigo», y los ⚠ de avisos (`SysLine` con `alert`, `notice-error`, `ErrorBoundary`, Resultados) → íconos del DS. El desenlace de una corrida de rutina devuelve `IconName` (`pulse` `fail` `alert` `stop` `check`).
- **Plataforma**: «Mostrar en Finder» en macOS, «Abrir en el Explorador» en Windows (`ProjectFolder`).
- **Responsividad de 900 a 1920** (`auditar.mjs`: Inicio · General · Tarea · conmutador abierto): las pestañas del proyecto se desplazan a lo ancho en vez de partirse; la fila de un agente ya no aplasta su nombre cuando el alcance es largo (`.ag-row` con `minmax(160px, 1fr)` y las etiquetas con «…»).
- **Lo que queda fuera de esta fase y se dice claro**: el CSS heredado de `App.css` (Inicio, Rutinas, Ajustes, Equipo: sus tarjetas, entradas y botones 3D con relieve) no se vació; esas vistas usan los componentes del DS donde tocan (Select, PopMenu, íconos, Actividad) pero su superficie sigue siendo la anterior. La paleta de Ctrl+K conserva su estructura (cmdk) y solo cambió sus íconos.

### Inicio = Actividad + lo que te necesitan (fin del barrido)

- **Inicio ya es Actividad** (`views/Home.tsx`, `NowPanel.tsx › ActivityBody flat skipNeeds`): arriba **«Te necesitan»** con sus tarjetas de siempre (permiso, pregunta, falla, rutina; con sus acciones y el detalle a un lado en pantallas anchas); debajo, en la misma columna, **Corriendo · Entregó mientras no estabas · Para hoy · Recientes**, las mismas filas que la orilla. Por eso Inicio **no lleva la orilla de Actividad** (ni su asa en la barra) y el contenido no pasa del ancho de la columna de conversación.
- **Sin tarjetas de revisión**: un aviso `review`, si llegara uno viejo, no se lista en Inicio ni cuenta en su contador ni en los del menú.
- La paleta (Ctrl+K) comparte el papel con el conmutador y el visor: mismo velo (34 % + desenfoque 3 px), borde, sombra y `rise-in`; los títulos de grupo se quedan fijos arriba al desplazarse; el proyecto donde se crea la tarea es el `Select quiet` del DS (ahora sin borde heredado del `button` global).
