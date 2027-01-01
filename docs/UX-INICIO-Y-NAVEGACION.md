# UX: Inicio, barra lateral y la base del sistema de diseño

Propuesta del 9 dic 2026, a partir de lo que el usuario señaló pantalla por pantalla. Es la primera de la fase de UI/UX: primero estructura e intención (un sistema de diseño real en el código), luego cada pantalla. F5.1 y F5.2 ya están construidas (9 dic: `be1fff3`, `56efbb0`, `c42b9dc`); F5.3 el 9 dic (`docs/UX-CONVERSACION.md`) y F5.4 el 21 dic (§12).

**Principio:** cada pantalla tiene un trabajo claro y todo lo que muestra usa el mismo vocabulario. Un estado se ve igual en toda la app (palabra, color e ícono), una acción dice lo que va a pasar y siempre se nota que pasó.

## 1. Lo que no funciona hoy

| Dónde | Qué se ve | Causa (en el código) |
|---|---|---|
| Inicio, columnas | Las columnas de la derecha suben y bajan con la del centro; al bajar por la lista larga, la corta se va y deja un hueco. | Toda la página tiene una sola barra de desplazamiento. |
| Inicio, tarjetas | Texto amontonado, botones de tamaños y lugares distintos, hueco a la derecha, datos como texto suelto. | No hay una anatomía de tarjeta: cada tipo de aviso arma sus botones a mano (`Home.tsx › InboxCard`). |
| «✓ Visto» y «Archivar» | No pasa nada visible. | `inbox_resolve` sí quita el aviso, pero no avisa a la ventana (`InboxChanged`); la tarjeta se queda hasta el siguiente cambio. |
| Después de «Aceptar» | «Cambiaron todos los botones». | El siguiente refresco quita de golpe las tarjetas ya resueltas, y los grupos se reordenan por el aviso más reciente, así que todo cambia de lugar. |
| «Revisar 2 propuestas» | Solo abre la conversación. | Las propuestas viven en la conversación de la revisión. Al aplicarlas se ve «Listo: …», pero no queda claro qué cambió. |
| Nombres de los botones | «Aceptar» marca la tarea como hecha; «Visto» y «Archivar» solo quitan el aviso. | Las etiquetas describen el gesto, no el resultado. |
| Columna derecha | Bien ordenada y con buenos íconos, pero se mezcla con el fondo; los «Nada…» son texto suelto; no se sabe qué pasa cuando crecen las listas. | No tiene una superficie propia ni límites por sección. |
| Barra lateral | Lista plana: Inicio, General, proyectos y Rutinas al mismo nivel; «+ Proyecto» al final; no se nota que los proyectos están dentro de su sección. | Una sola lista de `NavItem` con un rótulo «Proyectos» de texto. |

## 2. Cómo lo resuelven otros

| Producto | Idea que vale la pena tomar | Fuente |
|---|---|---|
| Linear (bandeja) | Cada aviso se resuelve desde la lista (marcar leído, posponer, borrar) y con teclado. | [1] |
| GitHub (notificaciones) | «Done» lo completa y lo saca de la bandeja; la bandeja se puede agrupar por repositorio. | [2] |
| Todoist (barra lateral) | Vistas del sistema arriba y luego los proyectos en su sección; los contadores se pueden mostrar u ocultar. | [3] |
| Things (listas) | Pocas listas del sistema fijas (Hoy, Próximas, Algún día, Registro) separadas de los proyectos y áreas. | [4] |
| Linear (favoritos y proyectos) | Lo que usas seguido queda a la mano en la barra; el detalle del proyecto se abre y cierra a un lado. | [5] [6] |

## 3. Opciones comparadas

**Barra lateral**

| Trabajo | A. Lista plana (hoy) | B. Secciones con encabezado | C. Riel de íconos + panel | D. Árbol con tareas |
|---|---|---|---|---|
| Saber qué me necesita | bien (contadores) | bien (contadores) | regular (solo en el riel) | bien |
| Entrar a un proyecto | bien | bien | dos clics | bien, pero larga |
| Crear un proyecto | «+» escondido al final | «+» en el encabezado | «+» en el panel | «+» en el encabezado |
| Ver la estructura de la app | no se ve | se ve: sistema · proyectos · ajustes | se ve | se pierde entre tareas |
| Ventana de ~1040 px | bien | bien | quita ~60 px | bien |
| Riesgo | sigue plana | ninguno nuevo | más clics para lo diario | duplica la vista del proyecto |

**Inicio**

| Trabajo | A. Un solo desplazamiento (hoy) | B. Paneles con desplazamiento propio | C. Lista + detalle (tipo correo) | D. Una columna de resumen |
|---|---|---|---|---|
| Atender varios avisos seguidos | regular | bien | muy bien | regular |
| Ver qué corre mientras atiendes | se pierde al bajar | siempre visible | no cabe | abajo, fuera de vista |
| Leer un resultado largo | se amontona | 2 renglones + «más» | completo en el detalle | se amontona |
| Ventana de ~1040 px | bien | bien | apretado (3 paneles + barra) | bien |

**Recomendación:** barra **B** y Inicio **B**; de **C** solo se toma el atender en línea, sin salir de la lista (como en Linear y GitHub).

## 4. Sistema de diseño v0 (la base de todo)

Vive en el código como `src/ui/` (tokens en CSS y componentes React pequeños, sin dependencias nuevas). La referencia para usarlo está en `docs/DESIGN.md`, y `App.css` se adelgaza pantalla por pantalla.

1. **Superficies por niveles:** escritorio → paneles (el menú, la hoja, la Ficha) → tarjetas (`.surface`) → controles. Nada importante flota directo sobre el escritorio.
2. **Un solo vocabulario de estados**, con palabra, color y marca, igual en Inicio, menú, proyecto y conversación:

   | Estado | Color | Uso |
   |---|---|---|
   | En cola | gris, gota vacía | espera su turno |
   | Trabajando | lila, gota que se llena | un intento corre |
   | Tu turno | durazno, punto | permiso o pregunta: en las tarjetas de Inicio, «Permiso» y «Pregunta» |
   | Entregó | verde, palomita | terminó y no lo has visto |
   | Cerrada | verde, palomita | la cerraste |
   | Falló | rojo, equis | con el motivo |

3. **Acciones:** dos tamaños fijos (28 y 32 px) y cuatro variantes (principal, secundaria, fantasma y peligro). Hay como máximo una principal por tarjeta, a la derecha, y su etiqueta dice el resultado («Cerrar», «Permitir», «Responder», «Revisar propuestas»). Quitar siempre es la × de la esquina, con un aviso abajo que ofrece «Deshacer».
4. **Etiquetas en vez de texto suelto:** el tipo de aviso, el tiempo y los datos que sirven para decidir (un comando, propuestas) tienen forma y lugar fijos. El modelo y el costo no van en las tarjetas (decisión del usuario, 9 dic): se ven en la tarea y en el detalle.
5. **Tipografía:** una letra y una sola escala de tamaños (`docs/DESIGN.md` › Tokens). La mono se usa solo para comandos, rutas y tiempos.
6. **Espaciado de 4 en 4** (4, 8, 12, 16, 24) y radios fijos: 8, 14 y 20 (etiqueta, tarjeta y panel).
7. **Movimiento y microinteracciones** (maquetas `Inicio v13.html` a `Inicio v15.html`, 9 dic). Sirven para que siempre sepas qué pasó, qué está corriendo y cuándo te toca.
   - **Tokens.** Duraciones: 80 ms al presionar, 140 ms en cambios chicos, 240 ms para abrir, 130 ms para irse, 280 ms para cambiar de lugar y 360 ms para un énfasis. Curvas: salida suave (`0.2, 0.8, 0.2, 1`) al entrar, aceleración al salir y un rebote leve solo en lo que tocas o acaba de cambiar. Un panel que sale encima usa 300 ms con la curva estándar (`0.2, 0, 0, 1`), que arranca y frena suave.
   - **Reglas:**
     1. Toda acción responde donde se hizo, en menos de 100 ms: el estado cambia en el primer cuadro y el movimiento lo sigue.
     2. El movimiento explica a dónde van las cosas.
     3. Nada más brinca. Solo se animan `transform` y `opacity`: el texto se acomoda una sola vez.
     4. Toda entrada tiene su salida, y nunca dura más. Lo que abres con el teclado (⌘K) no se anima.
     5. Lo que corre se ve vivo y tranquilo; lo que te necesita se resalta una vez al llegar, sin repetirse.
     6. Con «Movimiento: Reducido» o «reducir animaciones» del sistema solo hay cambios de estado, sin desplazamientos.
   - **Catálogo:**

     | Momento | Qué se ve |
     |---|---|
     | Resolver una tarjeta (Permitir, Reintentar, Responder, ×…) | La tarjeta confirma el resultado en su lugar, con un ícono que entra de un brinco y un texto («Permitido una vez», «Respuesta enviada»). Luego se apaga y las demás se deslizan a su lugar; los contadores dan un brinco. |
     | Deshacer (botón o Ctrl+Z, 5 s) | Una línea en el aviso muestra el tiempo que queda y se pausa con el ratón encima o el foco adentro. Si la tarjeta aún no se va, se cancela ahí mismo; si ya se fue, vuelve a su lugar, resaltada. |
     | Llega un aviso nuevo | Entra arriba de su grupo con un resaltado que se desvanece, y suben los contadores del menú, de «Tu turno» y del grupo. |
     | Algo trabaja | Su gota se llena con el avance del plan (sin plan, va y viene) y su reloj avanza. Si necesita tu permiso, sale de «Trabajando» y llega a «Tu turno»; al terminar, pasa a «Mientras no estabas». |
     | Menú «Permitir ▾» | Crece desde el botón; se maneja con flechas, Enter y Esc. |
     | Teclado | ↑ ↓ (o J/K) entre avisos con anillo de foco, Enter abre, Supr quita, Ctrl+Z deshace, Esc suelta el foco; al cerrar un aviso, el foco pasa al siguiente. Con la caja vacía, ↓ baja al primer aviso; ↑ en el primero regresa a ella. |
     | Responder | La caja crece con el texto. Enter con la caja vacía la hace temblar (sin aviso), «Enviando» muestra un círculo que gira y luego aparece «Respuesta enviada». Si la pregunta trae opciones, un clic en una la contesta. |
     | Ayudas | Aparecen a los 450 ms, con su atajo; las del menú salen de lado. |
     | Recoger o sacar el menú (asa, Ctrl+B) | Su mínimo son los íconos. El canto interior va hacia la orilla y la hoja ocupa el espacio al mismo ritmo. Los nombres, los contadores del final y «Nueva tarea» se apagan donde estaban mientras la orilla los tapa. Los íconos no se mueven: los proyectos cambian su carpeta por sus iniciales, y los contadores y el punto de lo que corre pasan a la esquina del ícono. El asa queda arriba de los íconos, con su flecha hacia donde iría el menú. En la barra de íconos, cada ícono muestra su nombre con el ratón encima. |
     | Guardar o sacar la Ficha (su botón, Ctrl+Alt+B) | El panel sale por su orilla y la conversación ocupa su lugar al mismo ritmo, sin perder el renglón que leías. |
     | Jalar el asa del menú | El menú sigue al puntero; al soltarlo se queda afuera o se recoge, según dónde quedó o hacia dónde lo aventaste. |
     | Ventana angosta | El menú se queda en sus íconos y, al abrirlo, sale encima de la hoja; la Ficha también sale de su orilla encima. Lo de atrás se oscurece al mismo ritmo, y elegir algo, un clic afuera o Esc los recogen. |
     | Sin pendientes | «Todo al día», con una palomita que entra de un brinco. |
   - **Al construirlo:**
     - Cada cierre lleva su propia ficha. Así, un Deshacer que llega antes de que termine la animación la cancela, en vez de que la tarjeta se borre igual.
     - Un panel cambia de lugar de golpe: se mide dónde se veía cada cosa y dónde quedó, y lo que se ve viaja hasta ahí (`motion.ts` › `glidePanels`). Animar el ancho volvía a acomodar el texto en cada cuadro y todo brincaba. Su variable (1 = afuera, 0 = recogido) decide el ancho de su columna, la posición de lo que lleva y cuánto se ve lo que solo vive completo o solo en la barra de íconos; al jalar el asa, la fija el puntero.
     - La sombra de fondo acompaña solo a un panel que tú sacaste. Al cambiar el tamaño de la ventana, los paneles se guardan sin oscurecer nada.
8. **Íconos:** un juego propio en SVG en línea (Inicio, General, proyecto, rutina, ajustes, estados), con trazo fino y sin emoji.

## 5. Pantallas

**Inicio con el menú**

```
┌─────────────────────────────┬────────────────────────────────────────────────────────────────────────────┐
│ ¡! Pilas              ☾  ‹  │  ┌───────────────────────────────────────────────────────────────────────┐ │
│ [+ Nueva tarea o buscar ⌘K] │  │ Escribe qué hacer, o busca una conversación                           │ │
│                             │  │ Proyecto ▾   Modelo ▾   Permisos ▾      adjuntar · dictar   [Empezar] │ │
│ Inicio                      │  └───────────────────────────────────────────────────────────────────────┘ │
│   2 en tu turno             │                                                                            │
│ General                   + │  Tu turno 2                                   Trabajando 1                 │
│   ✓ Subir la rama main      │                                                                            │
│ + Agregar proyecto          │  Viaje Oaxaca 1 ───────────────────────────   ◔ Ficha de Mitla      12 min │
│ Viaje Oaxaca              + │  ┌────────────────────────────────────────┐     Viaje Oaxaca               │
│   ● Comparar vuelos         │  │ ! Permiso                    23 min  × │     Escribe ficha.md           │
│   ◔ Ficha de Mitla          │  │ Comparar vuelos                        │                                │
│     paso 3 de 5             │  │ Quiere publicar cambios en un remoto.  │   Mientras no estabas 2        │
│   2 más                     │  │ git push    [No permitir] [Permitir ▾] │   En 2 h 10 min: 2 entregaron  │
│ Mudanza Puebla            + │  └────────────────────────────────────────┘   · $0.12                      │
│   ● Elegir mudanza          │  Mudanza Puebla 1 ─────────────────────────   ✓ Subir la rama main   5 min │
│ ▸ Cerrados 3                │  ┌────────────────────────────────────────┐     General · 3 archivos       │
│                             │  │ ! Pregunta                      1 h  × │   ✓ Comparar seguros       1 h │
│                             │  │ Elegir mudanza                         │     Mudanza Puebla             │
│ ▮ 12 min  ▯ libre  ▯ libre  │  │ ¿Con cuál mudanza seguimos?            │                                │
│ 1 de 3 tareas               │  │ ○ La de Puebla           ✓ Recomendada │   Para hoy 1                   │
│ Equipo · Memoria · Skills   │  │ ○ Pedir otra cotización                │   ○ Reservar taxi              │
│ Rutinas · Ajustes           │  │ [O escribe otra respuesta…] [Responder]│     General                    │
│                             │  └────────────────────────────────────────┘                                │
└─────────────────────────────┴────────────────────────────────────────────────────────────────────────────┘
```

**Anatomía de la tarjeta de atención**

```
┌────────────────────────────────────────────────────────────────┐
│ [Tipo]                                              23 min   × │
│ Título de la tarea, completo                                   │
│ Lo que dice el aviso, completo                                 │
│ 2 propuestas                  [Secundaria]  [Acción principal] │
└────────────────────────────────────────────────────────────────┘
```

## 6. Reglas de las tarjetas

| Aviso | Etiqueta | Acción principal | Otras | Qué pasa después |
|---|---|---|---|---|
| Permiso | Permiso | Permitir ▾ (una vez / en esta tarea) | No permitir · × | Se cierra; la herramienta sigue |
| El sí a algo en particular (una rutina nueva) | Permiso | Revisar: se confirma en la conversación, leyendo lo que hará | No · × | Se cierra al contestar |
| Pregunta | Pregunta | Responder, o elegir una de sus opciones (en la tarjeta) | Abrir · × | Se cierra; la conversación sigue |
| Falla | Falló | Reintentar (misma conversación) | Abrir · × | Se cierra; la tarea vuelve a trabajar |
| Revisión semanal | Rutina | Revisar propuestas (abre directo en las propuestas) | Abrir · × | Se cierra cuando no queda ninguna propuesta abierta |
| Rutina sin permiso | Rutina, en durazno | Permitir y repetir | Abrir · × | Se cierra; corre otra vez |
| Rutina que falló | Rutina, en rojo | Repetir | Abrir · × | Se cierra; corre otra vez |
| Otra rutina | Rutina | Abrir resultado | Crear tarea · × | Se cierra |

Lo que solo entregó no lleva tarjeta: va en «Mientras no estabas» y se cierra en su conversación.

Reglas fijas:

1. Toda acción tiene respuesta inmediata en la tarjeta: se cierra o cambia de estado. Nunca «no pasa nada».
2. La × está siempre en la misma esquina y su «Deshacer» dura 5 s.
3. Nada salta: los grupos llevan un orden fijo (General primero y luego los proyectos), y cerrar una tarjeta no reordena las demás. Lo nuevo entra arriba de su grupo con un resaltado breve.
4. La tarjeta dice el aviso completo; si es muy largo, se desplaza por dentro.
5. Inicio es una sola hoja y se desplaza entera. En una ventana angosta las dos columnas son una, y lo que pasó mientras no estabas se resume arriba, con «Ver» para ir ahí.

## 7. Flujos

1. Cerrar una entrega: Inicio → «Mientras no estabas» → «Cerrar» en su conversación (**2 pasos**). La que no se mueve se cierra sola a los 7 días.
2. Dar un permiso: Inicio o aviso de Windows → «Permitir» (**1 paso**).
3. Revisión semanal: Inicio → «Revisar propuestas» → desmarcar → «Aplicar» (**2–3 pasos**).
4. Nuevo proyecto: menú → «Agregar proyecto» → nombre → Enter (**2 pasos**).
5. Ver qué corre: siempre a la vista en el menú y en su pie (**0 pasos**).

## 8. Implicaciones (lo que hay que cambiar)

- `inbox_resolve` debe emitir `InboxChanged`. Es Rust, así que hay que recompilar y reabrir Pilas.
- Deshacer la × necesita un comando nuevo, `inbox_reopen`. Deshacer «Cerrar» necesita una transición nueva en `model.rs` (de cerrada a como estaba, del sistema, con su fila en la tabla de pruebas).
- «Revisar propuestas» debe abrir la tarea en sus propuestas, no al principio de la conversación (solo React).
- «Reintentar» una falla usa la misma conversación (`task_run` con `continueLast`).
- Orden estable de los grupos: cambio solo en React (`Home.tsx`).
- El sistema de diseño no agrega dependencias: CSS con variables y componentes propios.

## 9. Fases

| Fase | Qué | Qué ganas |
|---|---|---|
| F5.1 | Base del sistema de diseño (tokens, botones, etiquetas, paneles, tarjeta, íconos) y la barra lateral nueva | La estructura se ve en toda la app desde el primer día |
| F5.2 | Inicio: paneles con desplazamiento propio, tarjetas con anatomía, acciones con nombre de resultado, × con «Deshacer», orden estable, panel «Ahora» | Atender avisos sin sorpresas |
| F5.3 ✅ (9 dic) | Conversación con UI generativa: una tarjeta por tipo de trabajo (comando, archivos, subagente, plan, permiso, Claude Code) y una línea de estado que diga si va bien, si espera algo de ti o si falló. Propuesta e investigación en `docs/UX-CONVERSACION.md` (9 dic) | Saber cuándo intervenir sin leer bloques de texto |
| F5.4 ✅ (21 dic) | Proyecto, Tarea, Ruta, Rutinas y Ajustes con el mismo sistema (§12) | Todo con la misma intención |

## 10. Decisiones

Tomadas el 9 dic: botones abajo a la derecha · General arriba junto a Inicio · barra por secciones con íconos, adaptable al ancho (en una ventana angosta se queda en sus íconos y, al abrirla, sale completa encima de la hoja (v15)). Maqueta: `Inicio v1.html` (fuera de este repo).

Estilo visual, decidido con maquetas el 9 dic (v2 a v15; la base es `Inicio v15.html`). Sus colores y materiales son hoy los de Penumbra (`docs/DESIGN.md`):

- **Un solo fondo:** la luz del escritorio cubre toda la ventana, de borde a borde; no hay marco ni otro fondo detrás.
- **Volumen «Sutil»:** los paneles flotan como vidrio y las tarjetas tienen sombras en capas suaves.
- **Una sola luz, de arriba a la izquierda,** para todo el sistema. Las sombras caen hacia abajo y un poco a la derecha (x ≈ y/2). Los brillos van en los cantos de arriba y de la izquierda.
- **Solo lo que se presiona tiene relieve.** Los botones son perillas metidas en el panel por un carril sin borde, en gris suave. Al presionar, la cara se hunde.
- **Etiquetas planas:** los tipos de aviso, los contadores y los rótulos de grupo no llevan brillo ni sombra. El comando va con letra mono. El relleno de color queda solo para la acción principal.
- **Títulos de proyecto en Inicio:** texto en tinta con su ícono, un contador gris y una línea fina que separa los grupos. No llevan pastilla ni fondo, y no se quedan pegados arriba al desplazar.
- **Contadores:** el número solo, sin caja: durazno si algo te espera y gris para lo demás. Nada de círculos de color sólido.
- **Lo de al lado** («Trabajando», «Mientras no estabas», «Para hoy»): los títulos van sobre la hoja misma, sin franja propia.
- **Paneles de orilla (v14 y v15):**
  - El menú y la Ficha flotan a los lados de la hoja, con el mismo aire alrededor que ella.
  - El menú nunca se va del todo: su mínimo son los íconos (decisión del usuario, v15).
  - La Ficha sí sale de la pantalla: se abre y se guarda desde el encabezado de su conversación.
  - Pilas recuerda cómo los dejaste.
  - En ventanas angostas, el menú queda en sus íconos; al abrirlo, sale completo encima de la hoja y se recoge solo.
- **Descartado:** tecla mecánica con paredes («anticuada»), anillo plano alrededor del botón («sombra plana»), franja gris alrededor del botón, rótulos de proyecto en pastilla esmerilada («se pierden») y contadores ámbar sólidos («no armonizan»).
- **Al construirlo:**
  - La sombra de una tarjeta no debe recortarse. Si el envoltorio que anima el cierre recorta siempre, las esquinas se ven «encimadas». Solo debe recortar mientras la tarjeta se cierra.
  - Un encabezado fijo con `backdrop-filter` dentro de un panel que ya lo tiene pinta una franja más blanca que el panel. Por eso esos títulos no llevan fondo ni desenfoque.

Las que estaban abiertas:

1. **Acciones de la tarjeta:** abajo a la derecha (recomendado: ocupa el hueco y no tapa el texto) o en la fila del título (más compacto, pero apretado a 1040 px).
2. **General:** arriba junto a Inicio, como la bandeja de lo suelto (recomendado; así lo hacen Todoist y Things con su Inbox), o como primer proyecto dentro de Proyectos.
3. **Barra lateral:** secciones con íconos (recomendado) o riel de íconos con panel (más estructura, pero quita unos 60 px a tu ventana).

## 11. Proyectos: abrir una carpeta o empezar uno nuevo (9 dic)

Elegir la carpeta real de un proyecto ya se podía, pero nadie lo veía: era un campo opcional escondido tras «Carpeta u objetivo…». El usuario pidió una forma más intuitiva, sin modales que bloqueen la pantalla: «que el diseño hable». Maqueta `Proyecto nuevo v1.html` (fuera de este repo) con tres variantes (A: en el menú; B: su propia vista; C: un solo campo). **Elegida: B** (9 dic). Commits `d8d27a3` (Rust) y `5ec20b5` (interfaz).

- **Menú:** debajo de General, siempre a la vista, «Agregar proyecto». Sin proyectos, una línea dice que cada proyecto trabaja en una carpeta.
- **Vista «Nuevo proyecto»:** no es un diálogo; Esc (fuera de los campos) o la × regresan a donde estabas, y cambiar de tarjeta no suma pasos al historial. Una frase dice qué es un proyecto, y dos tarjetas lado a lado:
  - **Abrir una carpeta que ya tienes:** zona para soltarla del Explorador, sugeridas (donde trabajaste hace poco: repositorios, Documentos y Escritorio, sin las que ya son de un proyecto) y «Elegir otra carpeta…», un explorador en línea (Este equipo, migas, ↑/↓, Enter entra, Retroceso sube). Ya elegida: nombre (el de la carpeta) y objetivo opcional, y «Abrir como proyecto». Si ya es de un proyecto, «Abrir «X»» (o «Reabrir «X»», si estaba cerrado).
  - **Empezar desde cero:** nombre, la carpeta que Pilas le hará a la vista mientras escribes (con « 2» y un aviso si ya hay una con algo adentro), «otra ubicación» y objetivo opcional; «Crear proyecto».
- **Deshacer:** crear o abrir se deshace con el aviso: el proyecto se quita si aún no tiene nada, y la carpeta que hizo Pilas también, si sigue vacía.
- **Proyecto › «Trabaja en»:** la ruta, qué es (repositorio y rama, la hizo Pilas o es tuya), «Abrir en el Explorador» y «Cambiar carpeta…» (las mismas sugeridas, el explorador o soltar una). Las tareas que ya corren terminan donde empezaron, las notas del proyecto se van con él y lo que había en la carpeta de antes se queda ahí. Se deshace.
- **Soltar una carpeta** en cualquier parte de la ventana abre «Nuevo proyecto» con ella elegida; mientras arrastras, el menú dice qué pasará. Un archivo solo avisa que hace falta una carpeta.
- **Una carpeta, un proyecto** (los cerrados cuentan): nunca dos sobre la misma.
- **Descartado:** A (el menú es angosto: las rutas se cortan) y C (hay que saber que se puede escribir una ruta). Tampoco hizo falta el selector de carpetas de Windows: el explorador en línea no bloquea la ventana.

## 12. F5.4: cada sección en la misma pieza (21 dic)

**Problema.** Cada sección armaba su propio encabezado, sus pestañas y su panel (`team-head`, `mm-head`, `view-head`), había cuatro selectores segmentados distintos y dos tableros (proyecto y ruta) con estilos parecidos pero no iguales. Proyecto, Ruta y Rutinas seguían con los estilos de antes (bordes grises, botones nativos, «▶», «✓», «⏸» como texto).

**Decisión: una pieza para la sección, otra para los grupos y una para los tableros** (`docs/DESIGN.md` › Vistas). Se cambió la estructura, no los flujos: nada se movió de lugar ni se agregó un modal.

| Sección | Qué cambió |
|---|---|
| Proyecto | Panel de vidrio con el encabezado que se desplaza: su nombre, editable, y su objetivo; la carpeta, lo que usan sus tareas, el avance de Ahora, el gasto y «Cerrar proyecto», en la «Ficha del proyecto». Pestañas con Lista · Tablero a la derecha en el mismo renglón. «Nueva tarea» abre ahí la caja para empezar; filas que se iluminan al pasar con sus botones revelados; barra de selección con los botones del sistema. |
| Ruta | Los carriles del tablero (los mismos que Proyecto › Tablero): Ahora · Siguiente · Después; «Sin hito» y «Hechos» como carriles. Tarjeta del hito con barra tallada, etiquetas planas (la fecha vencida en ámbar), despliegue con el chevrón del sistema; «Cerrar hito» como botón y «Eliminar» con su confirmación en el mismo lugar. |
| Rutinas | Panel propio con «Pausar todas» arriba a la derecha; editor como tarjeta de papel con campos tallados, la frecuencia en el selector segmentado, estado con `StateBadge`; acciones: eliminar a la izquierda, guardar a la derecha. |
| Ajustes | Panel propio; secciones con el mismo rótulo que el resto; botones, enlaces, campos e interruptores del sistema. |
| Tarea | Los archivos se abren en lugar de la conversación con «Cambios», en su encabezado; «vencida» como etiqueta de advertencia. |
| Equipo y Memoria | Dejaron su encabezado propio y usan la misma pieza. |

**Un estado, una marca.** `Filo` en las listas y `StateIcon` donde se planea: la misma forma y el mismo color en toda la app, sin glifos de texto (●, ?, ✓).

**Interruptores, no casillas.** Lo que se prende o se apaga en Ajustes lleva `Switch` y surte efecto al tocarlo; las casillas quedan para marcar varios. Cambios e Historial todavía usan `App.css`.

## 13. Layout: la conversación primero (21 dic)

**Problema, medido en uso real** (221 turnos): 59 % termina en una decisión tuya, pero para llegar a una conversación había que pasar por su proyecto, el nombre del proyecto salía hasta 13 veces en una pantalla y la primera conversación del proyecto empezaba a 485 px.

**Decisión: el menú lleva las conversaciones, y todo lo demás se abre cuando lo pides.**

| Lugar | Antes | Ahora |
|---|---|---|
| Menú | Proyectos | Conversaciones por proyecto: lo último que usaste arriba, tres y «N más»; lo pendiente se ve siempre. Al pie, el banco |
| Barra de la ventana | Selector de proyecto y buscador | El encabezado de la conversación, en una línea |
| Orilla derecha | «Actividad», en todas las vistas | Solo en una conversación: Ficha o Artifacts, a pedido |
| Inicio | Tarjetas y luego la misma lista de Actividad | Arriba, la caja para empezar o buscar. Abajo, Tu turno · Trabajando · Mientras no estabas (qué pasó y cuánto costó, en una línea, y lo que entregó) |
| Conversación | Todos los turnos abiertos | Los dos últimos completos; los demás en un renglón, con la pila para saltar |
| Proyecto | Carpeta, modelo y permisos arriba | Sus conversaciones; lo demás en su Ficha. Ruta, Artifacts y Rutinas, si las usas |
| Ajustes | Una página larga | Ocho secciones con índice |

Lo que salió: `ProjectSwitcher.tsx`, `NowPanel.tsx` y `TaskSide.tsx`. Sus datos no se perdieron: «En marcha» (`docs/UX-EN-MARCHA.md`), Inicio y la Ficha los muestran.

Pruebas: `node scripts/ui/menu-test.ts` (orden, estados y ⌘J) y `node scripts/ui/turnos-test.ts`.

## Fuentes

1. Linear Docs, «Inbox»: https://linear.app/docs/inbox
2. GitHub Docs, «Managing notifications from your inbox»: https://docs.github.com/articles/marking-notifications-as-read
3. Todoist Help, «Customize the sidebar and navigation menu in Todoist»: https://www.todoist.com/help/todoist/features/customize-the-sidebar-and-navigation-menu-in-todoist-S9JLTYqZV
4. Things Support, «An In-Depth Look at Today, Upcoming, Anytime, and Someday»: https://culturedcode.com/things/support/articles/4001304/
5. Linear Docs, «Favorites»: https://linear.app/docs/favorites
6. Linear Docs, «Projects»: https://linear.app/docs/projects
