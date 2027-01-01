# Sistema de diseño (Penumbra)

Vive en `src/ui/` (CSS con variables y componentes React pequeños, sin dependencias nuevas). Las pantallas lo importan de `../ui`. `main.tsx` carga `ui/index.css` antes que todo, así que lo de cada pantalla se apoya en él.

El porqué de cada decisión (una sola luz, volumen «Sutil», etiquetas planas, paneles de orilla, movimiento) está en `docs/UX-INICIO-Y-NAVEGACION.md` §4 y §10. El estilo es **Penumbra** (25-dic-2026): vidrio líquido en una habitación a media luz, con un solo haz amplio que cruza la ventana; una versión clara del mismo vidrio, a un clic; y dos colores con un solo significado cada uno. Sustituye a «Celda»: donde aquellos documentos digan «azul», «naranja», «papel» o «filo», valen el lila, el durazno, el vidrio y la gota de aquí. La maqueta vive fuera del repo.

**Regla:** una pantalla nueva o rediseñada usa solo esto. `App.css` viste lo que aún no pasa al sistema (Markdown, Cambios, el índice de Ajustes, Historial, Ctrl+K y las propuestas de la ruta) y se adelgaza pantalla por pantalla (F5.4). Para no chocar con él, las clases del sistema tienen nombres propios (`.btn--primary`, `.state-badge`, `.tag`, `.nav-panel`, `.now-panel`…).

## Archivos

| Archivo | Qué tiene |
|---|---|
| `tokens.css` | Color, tipografía, radios, sombras, movimiento, `@keyframes` y las dos variables registradas (`--fade-top`, `--fade-bottom`: lo que se desvanece en las orillas) |
| `glass.ts` · `glass-shaders.ts` · `GlassCanvas.tsx` | El vidrio: qué piezas lo llevan (`PIECES`), sus materiales de noche y de día, y el lienzo WebGL2 que lo dibuja |
| `look.ts` · `ThemeButton.tsx` | Aspecto: tema, vidrio y movimiento (`startLook`, `setLook`, `toggleTheme`, `useLook`, `useNight`) y el botón de claro u oscuro |
| `Brand.tsx` | `BrandMark` (el logo, sin placa) y `BrandWord` |
| `components.css` | Tarjeta (`.surface`), estado, marcador, íconos, botones, etiquetas, resultado en su lugar, ayudas y avisos |
| `shell.css` | Estructura de la ventana: menú, vista y la orilla de la conversación (Ficha o Artifacts), el banco, asas y lo adaptable |
| `icons.tsx` | `Icon`, `EdgeIcon` |
| `Inline.tsx` | `Inline`: el código y las negritas de una frase suelta |
| `Button.tsx` | `Button`, `IconButton`, `SplitButton`, `PopMenu` |
| `Badge.tsx` | `Filo`, `StateBadge`, `StateIcon`, `Tag`, `Counter` |
| `Setting.tsx` | Un ajuste: `SettingRow`, `Switch`, `Choices` |
| `Empty.tsx` | Cuando no hay nada que enseñar: `Empty`, `cantRead`, `useRetry` |
| `AgentFigure.tsx` | La figura de un agente, con su estado en la esquina |
| `Over.tsx` | Lo que va encima de toda la ventana (visor, diálogos), fuera de la hoja |
| `Dialog.tsx` | `Dialog` y `useModal`: Tab se queda adentro, Esc cierra lo de encima y el foco vuelve a donde estaba |
| `focus.ts` | El foco no se pierde: `keepFocus` (una vez, en `App`), `usePanel` (un recuadro que se abre en la página), `useRows` (una lista con una sola parada de Tab) |
| `toast.tsx` | `notify`, `dismissToast`, `undoLast`, `ToastHost` |
| `tooltip.ts` | `installTooltips` |
| `panels.ts` · `EdgeHandle.tsx` | Estado de los paneles y su asa |
| `motion.ts` | `reducedMotion`, `replay`, `refuse`, `useBump`, `useFlip`, `installFolds`, `reflow`, `glidePanels`, `useSmoothHeight`, `growing`, `useMarker`, `useGrow`, `useLeave`/`leaves`, `launchFrom`/`landMessage` |
| `blocks/` | Bloques que escribe el modelo (F5.3b): `spec.ts` (catálogo), `Blocks.tsx` (`Block`) y `blocks.css` |
| `work/` | La conversación (F5.3a): `describe.ts` (qué hizo cada herramienta, en una línea), `group.ts` (los mensajes en partes), `pace.ts` (el texto a ritmo parejo), `Work.tsx` (`StepGroup`, `StepRow`, `EditCard`, `PermissionCard`, `StatusLine`, `PlanPeek`, `PlanDots`, `OutputViewer`, `MoreMenu`, `SysLine`), `Permit.tsx` (el permiso, pegado a la caja), `Waits.tsx` (lo que falta que lea), `tick.ts` (un solo reloj), `Running.tsx` + `running.css` («En marcha») y `work.css` |

## Tokens

**Todo color, tamaño de letra y radio sale de `tokens.css`** y `scripts/ui/tokens-test.ts` lo cuida: falla si otra hoja escribe uno a mano o usa una variable que nadie define. El día va en `:root`; la noche, con la que abre Pilas, redefine lo mismo en `[data-theme="night"]`. Los colores del vidrio van aparte, en `glass.ts` (`NIGHT` y `DAY`): los lee el lienzo, no el CSS.

| Papel | Variables |
|---|---|
| Superficies | `--desk` (escritorio) · `--lienzo-bg` (la hoja) · `--card` (tarjeta: deja ver) · `--pop` (lo que flota: sólido) · `--sunken`, `--code-bg`, `--well-bg` (hundido) · `--page` (contenido ajeno: blanco también de noche) |
| Líneas y texto | `--hairline`, `--border`, `--border-strong`, `--field-line` (la orilla de donde escribes: 3:1) · `--text`, `--text-2`, `--muted`, `--hint` (el ejemplo dentro de un campo), `--faint` |
| **Lila: es de Pilas** (corre, la acción principal, el foco) | `--accent`, `--accent-soft`, `--accent-line`, `--on-accent`, `--ring` |
| **Durazno: es tuyo** (te toca, te espera, lleva rato callado) | `--warn`, `--warn-soft`, `--warn-tint`, `--warn-line`, `--warn-ink` |
| Entregado y hecho: tinta | `--ok`, `--ok-soft`, `--ok-line` |
| Lo elegido y el cursor encima en una lista: gris | `--pick`, `--pick-ink`, `--hover` |
| Falló | `--err`, `--err-soft`, `--err-line`, `--err-ink` |
| Tu mensaje | `--me-bg`, `--me-ink` |
| Diferencias y código | `--add-*`, `--del-*`, `--syn-*` |
| Grupos (memoria, agentes) | `--cat-0` … `--cat-11`: no dicen nada más |

**Color y peso: poco, y siempre con motivo** (corrección de Fabian, 22 dic: «exagerado en el uso de colores de acento… lo mismo con las negritas»; en Inicio el 38 % del texto iba en semibold y había cinco botones azules a la vez).

- **Lila, tres usos**: lo que corre (la gota), la acción principal de la pantalla —una— y el foco del teclado. Nunca para «elegido», pestañas, enlaces, etiquetas ni el cursor encima: eso es tinta y `--pick`. En la caja de escribir el cursor está casi siempre: lo dice él, en lila, y la orilla es neutra (`--field-line`).
- **Durazno, en la marca**: el punto, el ícono o un número. Ni rellenos ni frases enteras; una vez por renglón.
- **Una acción encendida.** Con varias tarjetas (`.is-calm`), sus botones van en gris y se enciende el de la tarjeta donde estás. «Empezar» se enciende cuando ya escribiste algo; lo que aún no se puede hacer no lleva color.
- **Peso**: `--w-read` para todo; `--w-name` nombra algo (un botón, el título de una tarjeta); `--w-title`, un título por zona; `--w-strong`, solo dentro de la prosa. Los títulos de una lista van en normal: los separa el gris de lo de abajo.
- **Contraste**: el carril de las teclas y tu mensaje son grises suaves, no negros.
- **Dos tarjetas con color, nada más**: turquesa, la caja para empezar; durazno a violeta, lo que te espera para seguir (una pregunta o un permiso). El turquesa sólido es un solo botón: contestar desde Inicio.
- Si algo no se distingue, primero tamaño, aire o gris. `scripts/ui/tokens-test.ts` falla con un lila donde no toca o un peso a mano.

**Vidrio.** Un lienzo WebGL2 detrás de la interfaz (`GlassCanvas`) pinta la luz del fondo y cada pieza: refracta lo que tiene atrás, refleja el haz y proyecta su sombra. El texto y los controles son HTML normal, encima. Se eligió sobre `backdrop-filter` porque ese no refracta, y su variante con SVG solo existe en Chromium (macOS usa WebKit).

- **Qué es de vidrio lo dice una lista**: `PIECES` en `glass.ts` (material → selector; gana la primera). Una pieza nueva se agrega ahí; una tarjeta entra sola, por su clase `.surface`. A cada elemento se le pone `data-gl` y `tokens.css` le quita su fondo; la forma (tamaño, radio) sale de su CSS.
- **Materiales**: `slab` (paneles y hojas: tapan la mayor parte del fondo, para que se lea lo de encima) · `clear` (tarjetas y lo demás) · `matte` (botones, tu mensaje, lo elegido) · `campo` (donde se escribe: más claro que lo de alrededor) · `violet` (la acción principal, lo encendido) · `teal` (contestar) · `solid` (enviar) · `aqua` (la caja para empezar) · `aura` (te espera) · `gota` (lo que corre).
- **Relieve** (`RELIEF`): campo 10 %, botón 30 %, tarjeta 50 %, panel 75 %.
- **Lo que flota es sólido** (`--pop`): menús, listas, diálogos, avisos, el visor y los paneles que salen encima en una ventana angosta. El lienzo va detrás de todo; ahí el vidrio quedaría tapado.
- **Respaldo**: sin WebGL2, con «Vidrio: Sólido», con «Aumentar contraste» del sistema, con un tema de contraste de Windows o con sus efectos de transparencia apagados, nadie lleva `data-gl` y valen los fondos de `tokens.css`. Toda pieza nueva necesita los dos. En Mac, «Reducir transparencia» no llega a la página: WebKit no conoce `prefers-reduced-transparency`; ahí se elige «Sólido».
- **Grano**: uno solo, de un píxel y con la misma fuerza en toda la ventana; lo pone el último paso (`FINAL`). Ninguna pieza agrega el suyo: encimadas se sumaban y las tarjetas salían más granuladas que el panel. Sin motas ni destellos sueltos (corrección del 25 dic: «más uniforme y más chico»).
- **Lo que se desplaza se desvanece en las orillas** (`--fade-top`, `--fade-bottom`): la máscara del texto y el recorte del lienzo leen las mismas variables.
- **Batería**: a cuadro completo solo mientras se mueve una pieza o el vidrio mismo (la luz tras el cursor, una onda). Que cambie la página no basta: mientras llega texto se mira dónde está cada pieza y solo se dibuja si alguna se movió (`follow` en `glass.ts`; lo cuida `scripts/ui/vidrio-test.ts`), porque los modelos locales usan la misma gráfica (docs/MOTORES-LOCALES.md §9.0.2). En reposo, 12 a 25 cuadros por segundo; sin foco, 10 si algo corre y nada si no; oculta, nada. Con movimiento reducido solo se dibuja al cambiar algo. Si la máquina no alcanza, baja la resolución del vidrio, no la del texto.

**Tipografía:** **Nunito Sans** para todo y **Atkinson Hyperlegible Mono** (Braille Institute) solo en comandos, rutas y tiempos, donde confundir `1 l I` sí cuesta (las dos SIL OFL 1.1; `ui/fonts/`, variables). Embebidas, para que Pilas se vea igual en macOS y en Windows. No traen flechas ni ✓: esos los pone la letra del sistema. Los títulos son la misma letra a `--w-title` y `--ls-display`. Sin versalitas. Lo que manda en la pantalla va **grande y ligero**: `--fs-hero` (26–38, `--w-hero`), uno por vista —«Tu turno», el nombre de la sección o del proyecto—, y `--fs-lead` (21–26, `--w-lead`) para la segunda voz: la pregunta que te espera y la frase de una rutina. De ahí sale lo audaz: tamaño y aire, no color ni negrita. Lo demás, siete tamaños por lo que son: `--fs-micro` 11.5 (globo, tecla) · `--fs-meta` 12.5 (dato) · `--fs-ui` 13.5 · `--fs-body` 14.5 · `--fs-prose` 16 · `--fs-title` 17.5 · `--fs-big` 21.

**Forma:** radios `--r-xs` 5 (tecla), `--r-s` 8 (etiqueta), `--r-m` 14 (fila, campo, tarjeta), `--r-l` 20 (panel), `--r-cap` 26 (píldora de varios renglones), `--r-pill` (botón); el espacio va de 4 en 4 (4, 8, 12, 16, 24).

**Tarjeta:** una sola pieza, `.surface` (`components.css`): redondeo `--r-m`, fondo `--card` y sombra `--sh-card`; `.surface--line` lleva borde (`--border`) en vez de sombra. La clase propia (`.att-box`, `.team-card`, `.mm-card`…) pone solo lo suyo: relleno y rejilla. Con `.surface`, una tarjeta nueva ya es de vidrio y tiene filo en los temas de contraste de Windows (`forced-colors`, en `tokens.css`).

**Volumen** (de lo sólido y del respaldo; el del vidrio sale de `glass.ts`. Una sola luz, arriba a la izquierda: sombras abajo y un poco a la derecha, brillos en los cantos de arriba y de la izquierda):

| Variable | Para |
|---|---|
| `--sh-xs` · `--sh-sel` | controles chicos · lo elegido en el menú |
| `--sh-card` · `--sh-md` | tarjeta en reposo · al pasar el ratón, o una lista abierta |
| `--sh-lienzo` · `--sh-glass` · `--sh-float` | la hoja · el vidrio · lo que va encima de todo |
| `--groove` | carril donde se mete cada botón |
| `--sh-well` | campos tallados |

**Movimiento:** `--t-press` 80 ms, `--t-out` 130 (irse), `--t-quick` 140 (cambios chicos), `--t-move` 240 (abrir), `--t-travel` 280 (cambiar de lugar o de tamaño), `--t-panel` 300 (un panel que sale encima), `--t-emph` 360. Curvas: `--ease-out` al entrar, `--ease-in` al salir, `--ease-travel` en lo que viaja, `--ease-spring` solo en lo que tocas o acaba de cambiar, `--ease-panel` en los paneles que salen encima.

## Aspecto

**Claro u oscuro, a un clic**: `ThemeButton`, en la cabecera del menú (con el menú recogido, debajo del asa). Pilas abre en noche. Lo mismo y más en Ajustes › General › **Aspecto** (`look.ts`; se guarda en esta computadora, en `pilas-aspecto-2`: el tema elegido con el diseño anterior no cuenta, el vidrio y el movimiento sí): **Tema** Sistema · Día · Noche; **Vidrio** Esmerilado · Sólido; **Movimiento** Completo · Reducido. `startLook()` pone `data-theme`, `data-glass`, `data-motion` y `data-contrast` en la raíz antes de pintar (`main.tsx`), también en las ventanas aparte. El contraste lo pide el sistema («Aumentar contraste» de macOS, un tema de contraste de Windows): letra y bordes más marcados. Lo que se dibuja con los colores del tema (Mermaid) se vuelve a pintar con `useNight()`, y el lienzo con `onLook()`. La barra de la ventana en Windows sigue el tema: exige `core:window:allow-set-theme`. El tema se guarda también en el ajuste `look:theme`, al abrir y al cambiarlo: con él pinta Rust el fondo de la ventana mientras carga la página (`system.rs` › `desk`), también en las ventanas aparte (`preview.rs`).

## Logo e ícono

Son dos cosas. El **logo** es «¡Pilas!»: el ¡ y el ! dibujados como dos pilas en su compartimento, una hacia arriba y otra hacia abajo. Va **sin placa y del color del texto** dentro de la app (`BrandMark`: 20 px en el menú, 14 en la conversación); mientras algo trabaja, las dos se encienden por turnos. El **ícono** es la misma figura en blanco sobre una placa azul: solo Dock, barra de tareas, instalador, avisos y pestaña (`src-tauri/icons/`, `public/pilas.svg`). Ese azul no es un color de la interfaz.

## Acciones

- `Button`: variantes `primary`, `secondary` (por defecto), `ghost` y `danger`; tamaños `md` (32 px) y `sm` (28 px). `icon` pone un ícono antes del texto, `kbd` muestra el atajo en la ayuda y `sending` cambia el ícono por un círculo que gira mientras se envía.
- `IconButton`: botón de solo ícono, siempre con `label` (es su nombre y su ayuda).
- `SplitButton`: la acción principal y una flecha con más opciones (`PopMenu`).
- `PopMenu`: menú con teclado (↑/↓, Inicio, Fin o la primera letra; Enter elige; con Esc o Tab se cierra y el foco vuelve a su botón) que también se cierra al hacer clic afuera. Abierto con el ratón no trae opción marcada: Enter elige la que señalas. Con `listbox` es una lista de elección: `selected` marca la elegida con palomita (y el foco empieza en ella), `group` dibuja un encabezado y `icon` va antes de la etiqueta. **Nunca queda cortado**: `ui/place.ts` lo acomoda dentro de la hoja o el panel (crece hacia el otro lado, se abre arriba o se desplaza por dentro; `node scripts/ui/lugar-test.ts`).
- `DateField`: elegir un día. El valor en palabras («jue 24 dic»); al tocarlo, el mes con «Hoy», «Mañana», «El lunes» y «Quitar». En vez del `<input type="date">`, que vacío enseña una fecha que nadie puso.
- `Fold`: un renglón (qué es, cuánto) que se abre ahí mismo; `strip` dibuja el dato debajo sin abrirlo.
- `Select`: la lista de elección del sistema; **sustituye al `<select>` nativo** en toda la UI. `button` (por defecto) es la tecla 3D; `quiet` es texto plano con caret para lo que vive en una línea de estado (modelo, permisos, intento, proyecto de la tarea). La lista mide su contenido y, cerca de una orilla de la ventana, se corre para no salirse. En una línea estrecha el botón cerrado puede decir menos que la lista: `short` por opción («alto» en vez de «razonamiento alto») y `icon` del control, que dice qué se elige (el razonamiento de la caja de la tarea: ícono `think` + nivel).

Reglas: como máximo una principal por tarjeta, abajo a la derecha. La etiqueta dice el resultado («Cerrar», «Permitir», «Responder»), no el gesto. Quitar siempre es la × de la esquina, con un aviso que ofrece «Deshacer». Solo lo que se presiona tiene relieve. Un botón que abre algo en su lugar («Cambiar carpeta…») se queda hundido (`is-pressed`) mientras está abierto.

## Formularios

- `.well`: campo tallado de una línea (32 px, el mismo hundido que la caja de respuesta). Si falta algo, `refuse(el)` lo sacude; con movimiento reducido, le marca la orilla un momento.
- `.form-field`: etiqueta arriba y campo abajo; «(opcional)» va en `<span class="optional">`.
- `.linkbtn`: un enlace dentro de un texto que hace algo ahí mismo («otra ubicación»).
- `Select` (ver Acciones) para elegir entre varios; nunca un `<select>` nativo (se ve distinto en cada plataforma y no sigue los tokens).
- `SettingRow`: un ajuste. Su nombre y para qué sirve, juntos a la izquierda; su control, a la derecha.
- `Switch`: encendido o apagado. Las casillas quedan para marcar varios.
- `Choices`: una entre varias con lo que hace cada una a la vista, cuando conviene compararlas antes de elegir (Ajustes › Permisos).

## Etiquetas

Planas: sin brillo ni sombra.

- **`Filo`: de quién es el turno, en una casilla de 18 px.** El estado de lo que corre o te espera, igual en el menú, Inicio, el proyecto, los pasos, los subagentes y la línea de estado, con Claude Code y con GLM. `work`, una gota de vidrio con líquido lila (con `k`, avance **conocido** del plan, el líquido llega hasta ahí; sin él va y viene: un nivel inventado se leería como dato; con `at`, la hora de su última señal, se agita al llegar una y se va calmando: quieta es que no hay novedades) · `queue`, la gota vacía · `turn`, un punto durazno · `fail`, una equis roja (el color solo no basta) · `done`, una palomita (entregó) · `seen` no se ve y guarda el lugar. **La batería solo existe en el logo y en el banco**; en ningún otro lugar.

- **`AgentFigure`: quién es un agente.** Silueta de color (`--cat-*`) con los ojos del logo; relleno mezclado para dar 3:1 contra el papel y contra los ojos, de día y de noche. En la conversación lleva su estado en la esquina (`corner`: la gota, la palomita…); en cola, los ojos cerrados. La esquina se recorta con una máscara, no con un aro de color: la gota se dibuja en el lienzo, detrás de la interfaz. Lo que no es un agente (Claude Code, un comando de fondo) lleva un ícono en el mismo lugar.

- `StateBadge`: el tipo de aviso, sin caja: el color va en el ícono y la palabra en tinta. Tonos: `need` (ícono durazno: «Permiso», «Pregunta»), `fail` (rojo: «Falló»), `ok`, `review` y `routine` (gris), `run` (con su gota) y `queued` (gris).
- `Tag`: un dato que sirve para decidir («1 archivo», «2 propuestas»); con `code`, en mono (un comando). Si no cabe, se corta con «…»; con `title`, la ayuda muestra el texto completo. `icon` pone un ícono chico antes, `small` es para filas densas (listas de carpetas) y con `onClick` es un botón. Tonos sin caja: `accent`, a qué pertenece («ya es «Pilas»»), y `warn`, una advertencia que puedes aceptar. Con caja: `on`, lo vigente; `ok` y `err`, cómo salió; `attn`, revísalo antes de seguir.
- `Counter`: un número, sin caja. Durazno si algo te necesita, gris (`run`, `calm`) para lo demás; da un brinco breve cuando cambia.

El modelo y el costo no van en las tarjetas: se ven en la tarea.

## Íconos

SVG en línea con trazo fino (1.8) y sin emoji. `Icon` mide 16 px (`small`: 14 px); con `drawn`, entra de un brinco. Nombres: `home`, `tray`, `folder`, `loop`, `gear`, `plus`, `chev`, `x`, `check`, `alert`, `eye`, `fail`, `open`, `play`, `clock`, `circle`, `half`, `file`, `send`, `stop`, `folderOpen` (abrir una carpeta que ya tienes), `folderPlus` (proyecto nuevo), `drive`, `branch` (git), `chevr` (entrar), `search` (buscar), `clip` (adjuntar), `lock` (permiso seguro), `shield` (permiso estricto), `agent` (un agente; también el modo de permisos «auto») y `think`, `mem`, `code`, `desk`, `term` para los bloques. `EdgeIcon` es el ícono de las asas.

## Avisos y ayudas

- `notify(texto, { tone, action, undo, ms })` muestra un aviso abajo; en una conversación, arriba, para no tapar la caja. Duración: 5 s con `undo` (también Ctrl+Z, fuera de los campos de texto o con la caja vacía), 9 s con `action`, 7 s si es error y 3.5 s en otro caso. Una línea abajo muestra cuánto queda y se pausa con el ratón encima o el foco adentro. `toast()` y `toastError()` de `components/ui.tsx` pasan por aquí. `ToastHost` se monta una vez, en `App`.
- `installTooltips()` (una vez, en `App`) cambia el `title` del sistema por una ayuda propia a los 450 ms, con el atajo de `data-kbd`. En el menú y en las asas sale de lado. No aparece si el texto ya se ve completo.
- **Lo que escribes no se pierde**: toda caja o campo largo usa `useDraft(clave, inicio)` (`work/drafts.ts`): sobrevive a un Esc, a cambiar de pantalla y a que la ventana se recargue, y se borra al guardar. Un título que no se pudo guardar (`EditableText`) ofrece «Reintentar» y, al abrirlo, ahí sigue. Las llaves no: solo viven en su campo.
- **Vacíos, carga y errores**: `Empty`, una pieza para los tres. Vacío dice qué va a quedar ahí y cómo empezar; `loading` tarda un momento en verse, para que nada parpadee si llega pronto; `error` dice qué falló y ofrece «Reintentar» ahí mismo (`useRetry`), no en un aviso que se va solo. Si no llegó el archivo de una vista, «Reintentar» recarga la ventana con lo escrito a salvo; lo que flota (⌘K, «En marcha») se cierra y lo dice un aviso. Al centro de la vista o, con `line`, en un renglón.

## Estructura de la ventana

Sobre el escritorio (`--desk`) flotan, con `--gap` (12 px) alrededor, el **menú** (`.nav-panel`), la **hoja** (`.main`: `.lienzo` en Inicio y la conversación, `.panel` en las demás vistas) y, **solo en una conversación** (clase `has-now`), la orilla derecha (`.now-panel`): la **Ficha** o **Artifacts**. Todo son placas del mismo vidrio.

- **No hay barra de títulos.** La ventana se arrastra desde la cabecera del menú, el encabezado de la vista y la orilla de arriba (`.drag-edge`), con `data-tauri-drag-region` (`deep`: también sus hijos que no son controles); **exige `core:window:allow-start-dragging` y `core:window:allow-internal-toggle-maximize` en `capabilities/default.json`** — `core:default` no los trae y sin ellos el arrastre falla en silencio. `-webkit-app-region` no sirve: WKWebView lo ignora.
- **macOS**: la ventana no tiene barra nativa (`src-tauri/tauri.macos.conf.json`: `titleBarStyle: Overlay`, `hiddenTitle`); los semáforos viven en la cabecera del menú (`22, 32`: la `y` es su centro) y `.app.is-mac` fija `--lights-inset`, un riel de 80 px donde caben y `--head-drop`, lo que baja el asa con el menú recogido. En **Windows** la barra nativa se queda.
- **El encabezado de una conversación** (`.cab-bar` en `App.tsx` › `ConvPane`, `#tb-slot-main` y `#tb-slot-beside`; lo llena `Task.tsx` con un portal) flota sobre la hoja: lo que lees se desvanece antes de llegar a él (sin lienzo, pasa por debajo y se empaña). Lo que se desplaza deja libre `--cab-pad`, y saltar a un punto lo descuenta (`padTop` en `chat.tsx`).
- **Detrás del menú se enciende lo que corre** (`.glow`): una luz lila por tarea que trabaja y una tibia si algo te espera.
- Cada panel tiene una variable, `--side-k` y `--now-k` (1 = afuera, 0 = recogido; en medio, solo mientras jalas el asa). De ella salen el ancho de su columna, la posición de lo que lleva, el velo y qué tanto se ve cada cosa (`--full`: lo que solo vive en el menú completo; `--mini`: lo que solo vive en la barra de íconos). Al abrir o recoger cambia de golpe: todo se mide una vez, ya en su lugar final, y lo que se ve viaja hasta ahí (`glidePanels`). Animar el ancho volvía a acomodar el texto en cada cuadro y se llevaba el renglón que leías.
- El menú va de `--side-w` (276 px) a `--rail` (62 px; 80 en macOS) y nunca desaparece. La orilla mide `--now-w` (312 px), empieza guardada y se abre desde los botones del encabezado. Con Artifacts se ensancha a la mitad de lo que queda junto al menú (`panels.nowW`; se arrastra y se recuerda).
- `usePanels()` da el estado, `setPanel` y `togglePanel` lo cambian, `panelClasses()` da las clases de `.app` y `closeOverlay()` recoge el que salió encima. Se guarda en `localStorage` (`pilas-paneles`). `setArt()` muestra Artifacts sin tocar esa preferencia: al cerrarlo la orilla queda como estaba. Si la ventana mide menos de 1240 px, el menú se recoge a sus íconos mientras Artifacts está al lado y vuelve solo (`yielded`).
- Con menos de 900 px de ancho, los paneles salen encima con velo (`overlay`); Esc, un clic afuera o elegir otra vista los recoge.
- `EdgeHandle`: el asa del menú, en su cabecera. Responde a un clic o a un jalón (al soltar decide por dónde quedó o hacia dónde lo aventaste).
- Atajos: Ctrl+B (menú), Ctrl+Alt+B (la orilla), Ctrl+J (la siguiente conversación que te espera), Ctrl+1 (la caja de escribir) y atrás y adelante (⌥⌘← y ⌥⌘→ en macOS, Alt+← y Alt+→ en Windows). El primer Tab de la ventana es «Saltar al contenido». Todos, en `shortcuts.ts`.
- Mientras arrastras algo del Explorador sobre la ventana, `.app` lleva `is-dropping` (`work/drop.ts`): el menú dice qué pasa si lo sueltas y las zonas para soltar se encienden.

Trampas conocidas:

- Una columna de la rejilla con `minmax(0, 1fr)` evita que el contenido largo empuje los paneles. Su mínimo de contenido sí cuenta.
- Lo que anima un cierre solo debe recortar mientras se cierra: si recorta siempre, corta la sombra de la tarjeta.
- Un panel que sale encima (menos de 900 px) no puede conservar su casilla de la rejilla: con `position: absolute`, `top` se mide desde ella. Lleva `grid-area: auto`.
- **Un nombre de clase, un solo dueño.** `.ag-row` vivía en la Ficha y en Equipo, y `.viewer` en el visor y en la salida de un paso: ganaba la hoja que cargara al final (el visor salía pegado a la esquina). Antes de nombrar, buscar el nombre en `src/**/*.css`.
- No anidar `backdrop-filter`: dentro de algo que ya lo tiene, el de adentro solo ve a su contenedor.
- Lo que va encima de toda la ventana se pinta con `Over`: la hoja de la conversación recorta y apila lo suyo, y el encabezado de vidrio quedaría por delante.
- Un elemento de vidrio no puede llevar fondo, borde ni sombra propios: `tokens.css` se los quita con `!important`. Si una pieza «no toma» su color, está en `PIECES`.
- Un archivo y su componente no pueden diferir solo en mayúsculas (`glass.ts` y `Glass.tsx`): macOS y Windows los confunden. Por eso `GlassCanvas.tsx`.
- WebKit congela las animaciones con la ventana oculta: una captura así muestra sin texto lo que entra desde `opacity: 0`. No es un fallo de la vista.
- `useMarker` busca lo elegido dentro del contenedor: el propio marcador lleva `is-set`, no `is-on`, para no encontrarse a sí mismo.

## Movimiento

Cinco gestos: entrar, irse, cambiar de lugar, cambiar de tamaño y responder al toque. **Solo se animan `transform` y `opacity`.** El ancho, el color y la sombra cambian en el primer cuadro, también al pasar el cursor: el texto se acomoda una sola vez y lo que se ve viaja hasta su lugar.

- `reducedMotion()` lee al momento Ajustes («Movimiento: Reducido») y la preferencia del sistema. Con ella activa, `data-motion="reduced"` apaga transiciones y animaciones en un solo lugar (el final de `tokens.css`) y el código salta directo al final. Quedan la línea de lo que le falta a un aviso y el resaltado de lo que llega: son señales, no viajes.
- `useMarker(caja, selector)`: **un solo marcador que viaja** a lo elegido (menú, pestañas, `Segmented`, índice de Ajustes, archivos de Artifacts). La caja va con `position: relative` y un `<i class="ind">` como hijo. Si eliges con el teclado, cambia en el momento: una tecla se repite.
- `useGrow(ref)`: lo que se abre **nace en lo que tocaste** (`data-grow` en la miniatura o el botón) y crece hasta su lugar. Hoy, el visor.
- `useLeave(ref)` (o `ref={leaves}`): lo que flotaba **se apaga** (130 ms) en vez de desaparecer: visor, paleta, diálogos, menús y «En marcha». Queda una copia que no recibe clics; lo de verdad ya no está.
- `launchFrom(caja)` y `landMessage()`: tu mensaje **sale de la caja de escribir** y llega a su lugar.
- El tema se funde: lo de antes se apaga sobre lo nuevo (`setLook`, View Transitions; sin soporte, cambia de golpe).
- `replay(el, clase)` vuelve a lanzar una animación de CSS (resaltar, asomarse); `refuse(el)` sacude lo que no se puede mandar así.
- `useBump(valor)` hace brincar un número cuando cambia.
- `useFlip(contenedor, deps)` desliza las filas con `data-flip` a su nuevo lugar cuando cambia el orden; lo nuevo entra y se resalta, lo que se va se apaga donde estaba. Una que cambia de grupo o brinca por encima de otras hace las dos cosas: cruzar los demás renglones revuelve los textos.
- `installFolds()` (una vez, en `App`): **todo lo que lleva `aria-expanded` se abre y se cierra igual** sin que su pantalla haga nada. Lo que tocas se queda quieto, lo de alrededor se desliza, y si te arrepientes a medio camino regresa desde donde iba. `reflow(el, cambio)` hace lo mismo con lo que no lleva `aria-expanded`.
- `useSmoothHeight(ref, clave, enter?)`: una tarjeta que cambia de alto porque cambió `clave` (un agente entregó) crece hasta su lugar. Avisa con `growing(el, ms)`, y la conversación, si seguía el final, lo sigue mientras crece.

Reglas (UX §4.7): toda acción responde donde se hizo en menos de 100 ms; el estado cambia en el primer cuadro y el movimiento lo sigue; toda entrada tiene su salida, y nunca dura más; lo que abres con el teclado no se anima (⌘K); el movimiento explica a dónde van las cosas y nada más brinca; lo que corre se ve vivo y tranquilo; lo que te necesita se resalta una vez al llegar.

Lo que se probó y no se usa: View Transitions fuera del tema (mientras corren se pierden los clics), `popover` fuera del plan (WebKit lo cierra de golpe), resortes con `linear()` (se traban si la página está ocupada) y `content-visibility` en listas (brincan).

**Microinteracciones (v1): cada pieza dice qué es con cómo responde.** Presionar hunde la tecla 3D en 80 ms y la suelta con resorte, o encoge la quieta (`scale(.95)`); el «+» gira; la lista que se abre gira su caret 180°; un valor que cambia da un brinco corto (`pop-in` en la etiqueta de un `Select`, `bump` en un contador) para que se note sin leer; la palomita de la opción elegida entra deslizándose (`rise-in`, `--t-quick`); una equis o una palomita que confirma entra de un brinco; las listas y menús crecen desde su esquina (`menu-in`); lo que corre lleva su filo y lo que llega se resalta una vez (`is-flash`). Nada anima por decoración: si un movimiento no explica causa, destino o cambio, no va. Con «reducir animaciones» todo salta al final.

## Componentes con datos

Piezas que usan dos pantallas o más pero hablan con Rust, así que viven en `src/components/` y no en `src/ui/` (el sistema no importa `work/api`):

- `ProviderConnect` (`components/ProviderConnect.tsx` y `.css`): «Conectar» un proveedor en su misma fila. `useProviderConnect()` guarda la fila abierta y hace el inicio de sesión (OAuth de Pi; el navegador lo abre la UI) y la llave (se prueba con una respuesta de una palabra); `ProviderRow` pinta la fila con sus botones, el código o la llave abajo y, con `connected`, «Conectado». La lista de proveedores es una sola, `work/providers.ts`. Lo usan Equipo › Modelos y la primera vez (`views/Welcome.tsx`).
- `FolderChooser` (`components/FolderChooser.tsx` y `.css`): elegir una carpeta sin salir de Pilas. Las sugeridas y un explorador en línea (`exploreOnly` va directo al explorador; `here` marca la carpeta del proyecto como «la de ahora»). Avisa la ruta con `onPick` y no decide nada. Con él: `FolderFacts` (las etiquetas «ya es «X»» y «git»), `FolderDropZone` (soltar una del Explorador), `folderLeaf` y `sameFolder`. Lo usan «Nuevo proyecto» y Proyecto › «Trabaja en».

## La conversación

La Tarea pinta su conversación con `src/ui/work/` (docs/UX-CONVERSACION.md §8). Ningún mensaje se pinta como texto crudo de una herramienta:

| Pieza | Qué muestra | Reglas |
|---|---|---|
| `StepRow` | Un paso: chevron (si tiene detalle), ícono o filo mientras corre, qué hizo en pasado (`title`) o qué hace (`act`), sus datos como `Tag` y cuánto tardó | Al abrirlo: el comando y las últimas 12 líneas (6 mientras corre); «Ver toda la salida» abre `OutputViewer` encima de la conversación (nunca una barra dentro de otra). Esperando permiso: candado y «espera tu permiso» en durazno |
| `StepGroup` | Los pasos entre dos cosas que dice el modelo | Uno solo es su renglón; varios se pliegan en «N pasos» con qué tocaron («Leyó api.ts, menu.ts y 3 más · corrió npm test») y cuánto tardaron. Lo que corre va en un solo renglón, abajo: cambia lo que dice, no su lugar. Lo que falló, siempre a la vista. «Razonamiento» y el plan son pasos tenues que no cuentan |
| `EditCard` | Un archivo que cambió, con su diff corto | Nunca se pliega; «Ver en Cambios». Si le tomó varios intentos es una sola tarjeta, que lo dice («al 2.º intento») |
| `Permit` | Un permiso, pegado a la caja de escribir: se ve aunque subas a leer | «No permitir» (Esc) y `SplitButton` «Permitir ▾» (⌘Enter; una vez o en esta tarea). Las teclas valen con la caja vacía: lo que escribes no lo contesta, y Enter a secas tampoco. Si hay varios, «1 de N». Al contestarlo queda una `SysLine` donde ocurrió, antes del paso |
| `Waits` | Lo que mandaste mientras trabaja y todavía no lee, sobre la caja | Dice cuándo lo lee; se corrige, se quita (con «Deshacer») o se adelanta («Que lo lea ya») |
| `PermissionCard` | El sí a algo en particular (una rutina nueva, borrar una tarea), en la conversación | «¿Crear la rutina «X»?», lo que hará completo y en texto normal (hasta 420 px sin desplazar), «Sí, hazlo» y «No». Queda «Confirmaste» o «Dijiste que no» |
| `StatusLine` | Una sola línea bajo la caja, con su filo: Trabajando · Tu turno · Entregó · Falló · En cola · Cerrada · Lista | El encabezado no repite el estado. «paso 3 de 5» abre ahí el plan completo (`PlanPeek`). Lleva la acción que toca (Ver la pregunta, Revisar cambios, Cerrar, Reintentar) y `MoreMenu` para lo demás |
| `describeTool` | El registro de herramientas (y, en `bash`, de programas: git, pruebas, compilar, buscar…) | Lo desconocido cae en «Corrió `comando`». Para una herramienta nueva: una entrada en `describe.ts` y su caso en `scripts/ui/conversacion-test.ts` |

**Bloques que escribe el modelo** (`src/ui/blocks/`, F5.3b): `spec.ts` es el catálogo y la única fuente (lo que lee el modelo, ejemplo, mal escrito y `parse`); `Blocks.tsx` decide cómo se ve cada uno (`resultado`, `opciones`, `comparar`, `aviso`, `pasos`, `datos`) y `blocks.css` lo viste. El modelo nunca elige colores, tamaños ni íconos. Para agregar un bloque: su entrada en `spec.ts`, su pieza en `Blocks.tsx`, su caso en `scripts/ui/conversacion-test.ts`, medir el prompt con smoke y revisarlo en Ajustes › «Bloques de la conversación».

## Vistas (F5.4): una sola estructura para cada sección

`src/ui/View.tsx` + `ui/view.css`. Proyecto, Equipo, Memoria, Rutinas y Ajustes viven en la misma pieza; Inicio y la Tarea (lienzo) tienen la suya. Cada vista guarda lo propio en su CSS (`views/Project.css`, `Routines.css`, `Roadmap.css`…) con tokens.

- `ViewPanel`: la hoja que llena la columna central, con su encabezado: título (`--fs-hero`; `--fs-lead` si el nombre es largo o la hoja angosta), una frase (`sub`), acciones chicas a la derecha (`actions`) y lo que la sección necesite debajo (`meta`). Sin `title`, sin encabezado (una página interna pone el suyo). `scrollAll` hace que el encabezado se desplace con el contenido (el del proyecto, alto por su carpeta); sin él se quedan el encabezado y las pestañas.
- `ViewTabs`: pestañas con un subrayado que viaja, su número (`Counter` calm) y `end` a la derecha en el mismo renglón; con poco ancho se desplazan a lo ancho. ←/→ eligen.
- `ViewBody`: el cuerpo que se desplaza, en una columna centrada de hasta 1120 px. El título, las pestañas y el contenido de cualquier sección empiezan en el mismo punto; lo que pide ancho (`wide`: el tablero, la Ruta) crece desde ahí hacia la derecha.
- `ViewSection`: un grupo con rótulo, su número plano y una acción chica a la derecha. Sin caja: la pone lo que va dentro.
- **Ajustes** va por secciones: el índice (`.set-index`) a la izquierda y una sección a la vez; con menos de 720 px, el índice pasa arriba. Cambiar de sección es navegar (`{ kind: "settings", section }`).
- `Segmented`: elegir uno entre pocos (Lista · Tablero; Cada día · Ciertos días): carril tallado y una sola tecla que viaja a la elegida. `role="tablist"` si cambia qué se ve, `radiogroup` si es un dato. Una opción sin `label` es solo ícono (con `ariaLabel`); `block` reparte el ancho (un campo de formulario); `disabled` apaga todo. Es el único: Memoria, Mapa, Llevar, agentes, vista previa y la región de z.ai lo usan (antes había cuatro copias: `.seg`, `.mm-seg`, `.ag-seg`, `.pv-seg`).
- `Section` (`components/ui.tsx`) es `ViewSection` con el nombre de siempre: un solo rótulo de grupo en toda la app.
- Carriles (`.lanes`, `.lane`, `.lane-head`, `.lane-card`, `.lane-add`, `.lane-empty`): el tablero del proyecto y la Ruta. Columna hundida, tarjetas de vidrio; estados `.can-drop`, `.is-over`, `.is-dragging`, `.drop-before`. El número de columnas y su mínimo van en `--lanes` y `--lane-min`. Lo que se arrastra también se mueve sin arrastrar: con `···` en el tablero, y con «Subirlo» y «Bajarlo» en el hito abierto.
- `Glyph` (`components/ui.tsx` → `taskState()`): el `Filo` de una tarea en las listas. Donde se planea (la Ruta, «Para hoy») va `StateIcon`: el filo para lo que corre o te espera y un ícono para lo demás (siguiente, cerrada, detenida).
- `Tag tone="warn"`: una advertencia que se puede aceptar (vencida).
- El panel es contenedor `vp` (`@container vp (…)`); una vista que necesita su propio nombre lo agrega (`container: vp team / inline-size`).

## Cómo agregar algo

1. Si ya existe en `src/ui/`, se usa tal cual.
2. Si es nuevo y lo van a usar dos pantallas o más, va en `src/ui/` con nombre propio y se documenta aquí.
3. Lo de una sola pantalla va en el CSS de esa vista (p. ej. `views/Home.css`), solo con tokens.
4. Se revisa en la instancia de prueba (`scripts/ui/lanzar-prueba.mjs`) a ~1040 y ~1670 px, a 860 px para la ventana angosta y con «reducir animaciones».
5. Se mide: `node bench/ui/medir.mjs peso|contraste|desbordes|teclas|movimiento` (docs/DESARROLLO.md).
6. La tienda (`work/store.ts`), las conversaciones (`pi/store.ts`) y la ruta (`nav.ts`) no importan `../ui` ni `components/ui`; si necesitan algo de ahí, solo lo que no pinta una pieza y directo de su módulo (hoy, `ui/toast.tsx` y `ui/work/time.ts`). Así, editar el sistema en caliente no las vuelve a ejecutar; si un cambio las alcanza, recargan la ventana entera.

## El lienzo (v1): la conversación

- **Hoja** (`.lienzo`, `--lienzo-bg`): la placa donde transcurre la conversación.
- **Dos voces.** La tuya: una pieza mate (`--me-bg`) a la derecha, `max-width: min(76%, 640px)`, radio `r-m`, con la etiqueta «Tú» (`.who`) y tus renglones como los escribiste; si pasa de 14 o de 1,200 letras sale recortada a 10, con un botón para verla completa. Lo que Pilas le agrega a tu primer mensaje (el objetivo del proyecto, los datos de la tarea) va aparte y plegado: no lo dijiste tú (`src/work/said.ts`). La de Pilas: su símbolo y su nombre (`.who.pilas`, quietos) sobre prosa plana. Columna `--prose: min(var(--col) - var(--rail), clamp(680px, 80cqi, 960px))`; lo ancho (tablas, código) se queda en su caja y se desplaza.
- **Riel con traza** (`.tp::before/::after`): una línea continua a 49 px (45 con la ventana angosta) con una marca por parte; la tuya, más grande. La hora (`.tp-t`) solo cuando cambia el minuto, y se queda a la vista mientras recorres lo que pasó en él.
- **Turno** (`work/Turn.tsx`): los **dos últimos** se ven completos, con una línea quieta arriba (`Turno N · 18:37–18:55 · 18 min · 9 pasos · 4 archivos`). Los de antes son **un renglón** (`TurnLine`, `.acta`): número, lo que pediste, cuándo y cuánto tardó. Un clic pasa de uno a otro y lo que tocas no cambia de lugar. Los turnos salen de los mensajes (`work/turns.ts`), así que se listan todos sin montar su contenido.
- **Pila de turnos** (`work/TurnPile.tsx`, `.pile`): a la derecha, una barra por turno, tan alta como lo que duró; la que lees va en tinta, las vecinas del cursor crecen como bajo una lupa y un clic lleva a ese turno. Es un atajo del ratón (`aria-hidden`): con teclado se llega por los renglones. Se esconde si la conversación mide menos de 860 px.
- **Saltar a algo plegado** (`work/reveal.ts`): `revealItem(id)` despliega su turno antes de buscarlo. Toda liga a un punto de la conversación pasa por ahí.
- **Buscar aquí y el índice** (`work/ConvFind.tsx`, `.find`; lógica pura en `work/find.ts`, `node scripts/ui/buscar-test.ts`): ⌘F o la lupa del encabezado. Sin escribir, el índice: todos los turnos con lo que pediste, cuándo y cuánto tardó. Al escribir, cada lugar donde aparece, bajo su turno: en lo tuyo, en lo de Pilas y en qué hizo cada paso (no en su salida). Busca en los mensajes, no en lo pintado: encuentra lo plegado. Escribir no mueve la conversación; Enter te lleva, abre el turno y el paso, y el panel **se recoge a una línea** para no tapar lo que fuiste a ver (Enter y Mayús Enter siguen; las flechas o la cuenta devuelven la lista). Las marcas son grises y la actual va en tinta (`work/mark.ts`, `::highlight`): nada de amarillo ni azul.
- **Carga** (`work/LoadMeter.tsx`; lógica en `src/work/load.ts`, `node scripts/ui/carga-test.ts`): al final del renglón de controles, un arco y su porcentaje, en gris; el arco pasa a durazno desde el 80 % (65 % con un modelo local, que resume antes: `fullAt`). Es lo que se vuelve a leer en cada mensaje, según la última respuesta: igual con GLM que con Claude Code (que dice cuánto le cabe al cerrar cada turno). Con Codex no sale: solo informa el total del hilo. Un clic ofrece **Seguir en una nueva**: pide aquí el resumen, a la vista, y con él escrito la tarjeta `.handoff` abre otro intento de la misma tarea que lo recibe y te espera. Si el motor se llenó y resumió por su cuenta, la conversación lo dice con el antes y el después.
- **Conectores** (`views/Connectors.tsx`, `src/work/connectors.ts`; `node scripts/ui/conectores-ui-test.ts`): en Ajustes, un renglón por servidor MCP con su estado en palabras (n herramientas, pide iniciar sesión, no se conectó y por qué, apagado) y lo que sigue. Abrirlo enseña qué trae y qué solo lee. A su derecha, dónde vale (`SelectMany`, la lista del sistema con varias palomitas, que no se cierra al marcar): «En todos», «Solo en Tienda», «En 2 proyectos» o «En ninguno»; un nombre largo no se corta, se cuenta. Los que ya tienes en Claude Code, Claude Desktop o Cursor se traen con un clic; los que allá son de un solo proyecto quedan solo en ese, o en ninguno si no está en Pilas. En la conversación, un paso se lee «Linear: create issue», igual con cualquier modelo. Las llaves nunca se enseñan.
- **Hoja de atajos** (`src/ui/ShortcutSheet.tsx`, lista en `shortcuts.ts`; `node scripts/ui/hoja-atajos-test.ts`): ⌘/ la abre y la cierra desde donde estés, y Ajustes › General › «Ver todos». Agrupada por dónde sirve cada tecla. Un botón nuevo con tecla se agrega a la lista: la prueba falla si no está.
- **Cerrar solas** (`src/work/autoclose.ts`, `useAutoClose.ts`; `node scripts/ui/autoclose-test.ts`): una conversación entregada o detenida que ya viste, sin nada pendiente ni de fondo, se cierra a los 7 días sin moverse (Ajustes › General: 3, 7, 14, 30 o nunca). Abrirla cuenta como moverla. Solo con Pilas al frente, con un aviso de 15 s y «Deshacer»: nunca en silencio.
- **Git** (`views/GitSection.tsx`, `src/work/git.ts`, `git.rs`; `node scripts/ui/git-test.ts`): arriba de los archivos de Cambios, un renglón por repo con su rama, cómo está y lo que sigue en orden (Commit → Subir → Abrir PR); el primero es la tecla, los demás van quietos. El commit lleva solo lo de la tarea («Todo» es aparte) y no toca lo que otro dejó preparado; en main, master o develop, subir se confirma. Debajo, el PR y su CI, y si falla, «Pedir que lo arregle» lo pone en tu mensaje. Sin avisos flotantes: el renglón mismo cambia. No mergea ni fuerza nada.
- **Cambios** (`views/Results.tsx`; el orden, en `src/work/reading.ts`): primero el código, luego las pruebas y al final lo que casi nadie lee (candados, compilados), cerrado. «Visto», o `V` en el archivo que tocaste, lo cierra y abre el que falta; si el agente lo vuelve a tocar, deja de estar visto.
- **Comentar una línea** (`views/Results.tsx` › `HunkView`): en Cambios, el «+» sale sobre el número al pasar el cursor; escribes debajo de la línea y «Agregar al mensaje» lo suma a tu caja, con archivo, número y la línea citada, sin sacarte de los cambios. Queda anotado bajo su línea («En tu mensaje») mientras siga en la caja, con «Quitar». Puedes comentar varias y mandarlas juntas.
- **Archivos con @** (`work/AtFiles.tsx`, `src/work/at.ts`, `files.rs`; `node scripts/ui/arroba-test.ts`): al escribir `@` en la caja de la conversación o en la de empezar, la lista de la carpeta; sin escribir más, primero lo que cambió la tarea. El foco no sale de la caja: ↑ ↓ eligen, Enter o Tab ponen `@ruta` (entre comillas si lleva espacios), Esc cierra solo la lista. El agente lee el archivo con sus herramientas: igual con Claude y con GLM.
- **Otro camino** (`.me-fork`, `.fork-note`; `sessions.rs` › `fork_before`): junto a un mensaje tuyo, al pasar el cursor, la rama. Su texto vuelve a la caja, una nota dice de qué turno sale (Esc lo deja y devuelve tu borrador) y al mandarlo sigue un intento nuevo con una copia de la conversación hasta ese punto. La anterior queda entera en la Ficha; los archivos no se deshacen. No se ofrece en tu primer mensaje (eso es «Otro intento») ni mientras trabaja.
- **Dos al lado** (`App.tsx` › `ConvPane`, estado en `nav.ts`, `node scripts/ui/al-lado-test.ts`): el botón de columnas del encabezado o ⌘ y clic en el menú ponen otra conversación a la derecha, a mitades. La ruta es la de la izquierda; **la que usas** es la última que tocaste (`.pane.is-on`): suyos son los atajos, las teclas de un permiso, la Ficha y Artifacts, y el marcador del menú viaja a ella. La otra baja la voz (título y Enviar en gris). ⌘1 y ⌘2 pasan a la caja de cada una. Hacen falta 840 px: si no caben, el menú cede a sus íconos; si aun así no, se ve solo la que usas. Nada de una conversación se busca en `document`: siempre dentro de su `root`.
- **Entrega** (`.deliver`): cierra cada turno terminado; una línea plana — `✓ Entregó · N pasos · archivos · Ver cambios` — sin otra tarjeta. Debajo, si se probó después del último cambio y cómo salió: sale de los pasos, nunca de lo que dice el modelo. Si terminó preguntando, falló o lo detuviste, no entregó: dice «Hizo N pasos», sin palomita.
- **Un subagente, una tarjeta** (`work/Agents.tsx`), lo haya lanzado quien sea: Claude Code llamado desde GLM (herramienta `claude_code`, leída en `work/claudeCall.ts`) se ve igual que un `Agent`. Su avance solo existe mientras corre, y se detiene con la tarea: no tiene «Detener» propio. Un reporte que no cabe en tres renglones lleva «Ver completo».
- **Decisión** (`work/Decision.tsx`): el mismo esqueleto para la pregunta del modelo (`:::opciones`), la de Pi y el sí a algo en particular. Es la única tarjeta con color de la conversación (`aura`), más arriba que lo demás (`--sh-md`) y con el durazno solo en su ícono; la pregunta a `--fs-lead`, lo que hará en `.out`, y las opciones como **renglones** (`.dopt`: radio, etiqueta, razón en una línea, `Recomendada`, su número). Teclado: escribes su número en la caja, se marca y `Enter` la manda; en los renglones, ↑ ↓ y `Enter`. Fuera de la caja los números no hacen nada, y a un permiso o a un sí no los contesta ninguno: nada se concede por accidente. Un clic manda directo. Debajo, la nota y las teclas.
- **El permiso va aparte** (`work/Permit.tsx`), pegado a la caja: lo que lo detiene se ve aunque estés leyendo arriba. En la conversación queda su renglón al contestarlo.
- **Barra de escribir flotante** (`.conv-dock` absoluto; lo que pasa detrás se desvanece antes de llegar; la conversación deja libre lo que mide la caja, `--dock-h`): la **cápsula** (tokens `--cap-bg`, `--sh-cap`; con el cursor adentro, orilla `--field-line`). Tres clases de botón, distintas a la vista: lo que agrega (adjuntar, dictar), en trazo; Detener, lleno y en su hueco; **Enviar**, el único con relieve (`.cbtn--send`). Debajo, a `--fs-status`, los controles (modelo, razonamiento, solo si el modelo tiene algo que elegir, permisos y memoria, como `Select` quiet, y la carga) y la línea de estado; el modelo es lo único que se recorta.
- **Lo que te necesita** cuenta como visible solo si queda por encima de la barra flotante (`checkNeed` descuenta el alto de `.conv-dock`).
- **Encabezado en una línea, de vidrio** (`.cab`, portal al `#tb-slot-…` de su lado): proyecto / título · `vencida` · **Cambios N** · **Artifacts N** · la lupa · al lado · **Ficha** · Cerrar · `···`. La Ficha va en la orilla derecha (abajo). Las propuestas para la ruta se deciden al final de la conversación que las hizo, no en la orilla.
- **La Ficha** (`views/Ficha.tsx`): se lee de arriba abajo. **Corriendo ahora** y **Plan**, solo si algo corre o falta; **La tarea** (proyecto, hito, para cuándo, hecho cuando, notas), en dos columnas fijas y editable en su lugar: lo vacío dice «Agregar»; **Lo que hizo**, un renglón (`Fold`) por cosa con su dibujo —archivos, la barra de agregado y quitado; subagentes, una raya por cada uno, tan alta como lo que tardó y en rojo si falló— que se abre ahí mismo; al pie, **el intento** (de cuándo a cuándo con fecha, tokens, carpeta, registro). Lo que no hay no se anuncia: nada de «aquí verás…».

Microinteracciones del lienzo: la decisión entra con `rise-in`; el radio del renglón se llena con `--ease-spring` en `--t-press`; la marca del riel no anima (es fija); el turno que se abre entra con `rise-in` y al que saltas desde la pila se le da `is-flash`.

## Presencia (v1): qué corre, dónde, y llévame al punto justo

- **El menú es la lista de conversaciones** (`components/Sidebar.tsx`; lógica pura en `work/menu.ts`, `node scripts/ui/menu-test.ts`): arriba General y «Agregar proyecto»; luego los proyectos con tareas abiertas, **por uso reciente** (y dentro, sus tareas igual: le escribiste, la cambiaste o el agente entregó); al final los que no tienen ninguna y los cerrados (decisión de Fabian, 22 dic; antes iba primero lo pendiente). De cada proyecto, tres y «N más»; lo que te espera, corre o entregó se ve siempre. Las cerradas no salen. Las que no piden nada van en un renglón y en gris; el título de las demás envuelve, y debajo va solo lo que la marca no dice («paso 3 de 5 · 1 sin novedad»). Con el cursor encima, nadie cambia de lugar.
- **El banco** (`components/Bank.tsx`), al pie del menú: los lugares para **tareas** a la vez, cuáles están ocupados y cuánto llevan. Cada lugar es una pila que se llena con el avance del plan; sin plan, la carga va y viene. Los subagentes no ocupan lugar. Un clic abre «En marcha» de todas las tareas.
- **Inicio contesta tres preguntas** (`views/Home.tsx`): **Tu turno** (se responde ahí mismo, también eligiendo una de sus opciones), **Trabajando** y **Mientras no estabas** (lo que entregó y no has abierto, `work/seen.ts`; al volver de un buen rato, en una línea, qué pasó y cuánto costó, `work/away.ts`). Arriba, la caja para empezar o buscar (`components/StartBox.tsx`); recién instalada, cuatro formas de empezar. El panel «Actividad» ya no existe: repetía estas tres.
- **Al punto justo**: `navigate({ kind: "task", id, focus })` con `focus: "need"` (la decisión que espera: `[data-need]`, al centro y con `is-flash`), `"delivery"` (la última entrega `.deliver`) o `"proposals"`. Un clic en un aviso del sistema (`attentionRequested` con ítem) abre la tarea en su punto, no en Inicio.
- **En silencio** (`work/presence.ts`): Rust manda `RunPulse { run_id, idle_ms }` — uno por registro o línea de error (máx. uno por segundo) y, cada 30 s, el de toda ejecución viva sin salida desde hace 15 s o más. `store.touch` guarda cuándo habló por última vez cada ejecución. A los **90 s** sin novedad la línea de estado lo dice («1:40 sin novedad», en durazno) y su renglón del menú también; a los **4 min** («¿se colgó?», rojo) aparecen Reintentar y Detener. El vigilante de Rust sigue fallando la ejecución a los 5 min (15 con modelo local). Un motor que deja de emitir no se ve como «sigue trabajando».
- **«En marcha»** (`work/Running.tsx`, `docs/UX-EN-MARCHA.md`): lo que corre de fondo se vigila y se detiene desde un lugar fijo, nunca solo desde el mensaje que lo lanzó. Bandeja sobre la caja de escribir (mide su alto en `--tray-h` y la conversación lo deja libre) y panel de todas las tareas desde el pie del menú. En durazno, lo que lleva 3 min sin novedad. Con el cursor encima, las filas no cambian de lugar.
- Microinteracciones: lo que te necesita llega con `is-flash` una vez; el reloj de lo que corre avanza cada segundo; la fila que calla no deja de latir, solo cambia de color.

## Lugares (v1): proyectos como lugares, cerrar sin ceremonia

- **Proyecto = sus conversaciones** (`views/Project.tsx`): **Ahora** (te espera o trabaja) · **Entregadas** · **Siguiente** · **Backlog** · **Cerradas**. Quién y cuándo van en su columna; al pasar el ratón, ahí mismo aparecen las acciones. **Ficha del proyecto** abre objetivo, carpeta, modelo, permisos y gasto. **Ruta**, **Artifacts** y **Rutinas** son pestañas que aparecen cuando las usas.
- **Proyecto › Artifacts** (`views/ProjectArtifacts.tsx`): las páginas, imágenes y documentos que dejaron sus conversaciones, desde el diario de cambios (`changes.rs › project_artifacts`): uno por archivo, solo lo que está en su carpeta y sigue en disco.
- **Cerrar sin ceremonia**: en una conversación que entregó, falló o detuviste, la marca `✓` aparece al pasar el ratón por la fila (o `E` con la fila enfocada); en la conversación, «Cerrar» va en su encabezado (o **⌘⇧Enter**); nada de barras ni botones grandes. Cerrada, recuerda si falló o la detuviste: «Deshacer» la regresa a como estaba. **El «+» de un proyecto abre ahí una conversación nueva** (`views/NewTask.tsx`, ruta `new-task`): la misma hoja y la misma caja, vacías, con su renglón en el menú; no la ventana de ⌘K (decisión del 25 dic). Se crea al mandar el primer mensaje, así que irte sin escribir no deja una tarea vacía. Un **proyecto** se cierra solo en su pantalla (Ficha del proyecto › «Cerrar proyecto»), no desde el menú (decisión del 25 dic); vive en **Cerrados** y vuelve con un clic.
- **Inicio sin «Para revisar»**: Rust ya no crea un aviso `review` por turno terminado (solo la pregunta); los que quedaron abiertos de antes se dan por resueltos al arrancar.
- Microinteracciones: la marca `✓` crece un 12 % al pasar y se hunde al pulsar; los proyectos cerrados van en gris.

## Rutinas: el horario se dibuja

El horario explica solo cómo funciona (22 dic; antes eran cuatro listas y textos de ayuda). `views/RoutineWhen.tsx`:

- **Una frase y un dibujo que dicen lo mismo.** Se escribe «jueves a las 16:30» y el dibujo la sigue; se mueve el dibujo y la frase se escribe sola, también mientras arrastras. Lo que se guarda es siempre la frase, y la interpreta Rust (`schedule.rs`).
- **Semana**: un renglón por día, de 0 a 24 h. La tecla es la hora: se arrastra en pasos de 15 min (flechas; con Mayús, 5); clic en el renglón agrega otra; clic en el día lo pone o lo quita. La tecla llena es la próxima vez y la raya durazno, ahora. **Cada rato**: la franja y sus marcas. **Mes**: sus días y «último día».
- **Las horas de una rutina comparten minutos** (así las corre el motor): mover una lleva a las demás.
- **Lo que no se dibuja se dice en palabras** («el primer lunes de cada mes»); nunca se aproxima. Si la frase no se entiende, el dibujo de antes se apaga.
- En la lista, `MiniWhen`: los siete días y a qué hora.
- Las dos mitades se cuidan con la misma lista (`scripts/ui/horarios.json`): `node scripts/ui/horario-test.ts` y `schedule::tests::lo_que_escribe_el_dibujo`.

## El visor y Artifacts: lo que creó la tarea

- **Dos lugares, el mismo contenido** (`views/Preview.tsx`). Lo que se usa mientras conversas (una página, una app en `localhost`) abre **al lado**, en la orilla; una imagen o un documento, **en grande**, en el visor. «En grande» y «Al lado» pasan de uno a otro, y al cerrar el visor se vuelve a donde estaba. Con menos de 900 px no hay lugar al lado: todo va en el visor.
- **Al lado**: título y acciones · una pestaña por archivo (las que caben en un renglón; las demás en «N más») · Vista o Código, tamaños, versiones · el lienzo · «Señalar» en el pie. Cada conversación recuerda si lo dejaste abierto.
- **El visor es un modal** (`components/Viewer.tsx`, `Viewer.css`): una hoja sólida centrada (`min(1280px, 94vw) × min(880px, 92vh)`) sobre la app esmerilada (`--scrim` + `--blur-scrim`); nace en lo que tocaste (`useGrow`) y al cerrarlo se apaga. Barra: nombre del archivo · hoja `‹ n / N ›` · zoom `− Ajustar +` · cerrar. Pie: `Esc` · `←`/`→` hoja · `+`/`−` zoom · `0` ajustar · «arrastra para moverte» · `⌘ + rueda`.
- **Documentos** (Office por `preview_office`): miniaturas al costado (`.viewer-thumb`, la actual con anillo de tinta), clic = ir a la hoja; la hoja a la vista se sigue con `IntersectionObserver`.
- **Imágenes y hojas con zoom**: salen ajustadas y crecen por pasos (125/150/200/300/400 %) sin mover el punto que miras; `0` las vuelve a ajustar. Con zoom el escenario se arrastra (`.is-pan`, `cursor: grab`) y ⌘/Ctrl + rueda acerca o aleja. PDF y páginas en vivo siguen siendo los del `Preview`.
- **Qué se ve** sigue siendo `views/Preview.tsx` (en modo `modal`: sin renglón propio ni pie; el selector de archivo pasa a su barra). Se abre desde la miniatura de una creación en la conversación, un enlace o adjunto (visor de menciones), la tarjeta de un archivo que cambió («Abrir en la vista previa»), o el aviso **«Creó informe.html · Ver»** cuando la tarea crea algo por primera vez (nada se abre solo encima de lo que haces).

## Barrido (fase 5): un solo sistema en toda la app

- **Cero `<select>` nativos**: elegir un valor es un `Select`; una acción con varias salidas («Mover a…», «Exportar…»), un `Button` + `PopMenu`. Los nombres de clase heredados de los `<select>` (`perm-mode`, `team-select`, `milestone-move`) no se reutilizan: arrastraban su CSS (`proj-perm`, `team-model`, `ms-task`).
- **Cero glifos de texto en la UI**: ▶ ☐ ↻ # › “ de la paleta → `play` `tray` `loop` `folder` `chevr` `search`; ↻ de Rutinas, ◆ de hitos, ☀ de hoy, 🗺 de «Planifica conmigo», y los ⚠ de avisos (`SysLine` con `alert`, `notice-error`, `ErrorBoundary`, Cambios) → íconos del DS. El desenlace de una corrida de rutina devuelve `IconName` (`pulse` `fail` `alert` `stop` `check`).
- **Plataforma**: «Mostrar en Finder» en macOS, «Abrir en el Explorador» en Windows (`ProjectFolder`).
- **Responsividad de 900 a 1920** (`scripts/ui/responsivo/auditar.mjs`): las pestañas del proyecto se desplazan a lo ancho en vez de partirse; el nombre de un agente no se aplasta (las columnas de `.ag-row` miden lo mismo en todas las filas y lo que no cabe se corta con «…»).
- La paleta (Ctrl+K) conserva su estructura (cmdk) y comparte la hoja y el velo esmerilado con el visor.
