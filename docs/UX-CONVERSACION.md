

## 16. La caja: dos botones y el estado debajo (12 dic)

Pedido del usuario: los botones junto a la caja sobraban («solo necesito un botón con un ícono de enviar
que permita enviar y encolar… y uno con un ícono de detener que permita parar o continuar con lo
encolado… no hacen falta tantas instrucciones»).

- **Para contestar, solo dos íconos con ayuda.** Enviar (▶ si aún no corre): libre = envía; trabajando
  = encola (`follow_up`). Detener, solo mientras trabaja: corta y, si algo quedó sin leer, sigue de
  inmediato con eso (corregir el rumbo = escribir, enviar, detener). No hay botones aparte de «Corregir»,
  «Después», «Pedir cambios» o «Responder», ni ayudas de teclado (Enter envía, Shift Enter otra línea,
  como cualquier chat).
- **Lo que falta que lea va sobre la caja** (`Waits.tsx`), un renglón por mensaje: «lo lee en su
  siguiente pausa». Con Claude Code la pausa es el fin del paso; con Codex, GLM y los locales, el del
  turno. Ahí mismo se corrige, se quita o se adelanta («Que lo lea ya»: deja lo que hace, lo lee y
  sigue). Detenerla desde aquí corta y sigue con eso; otro Detener mientras corta la deja detenida. Si la
  detienes desde «En marcha» o Telegram, si falla o si Pilas se cierra (entonces, al abrir esa conversación),
  lo que no leyó regresa a su caja (evento `unread`): lo que escribiste no se pierde. Tampoco el primero de
  una tarea nueva, si la detienes en la fila o no logra arrancar; ahí «Reintentar» lo manda otra vez, con los
  datos de la tarea.
- **El estado baja**, bajo el selector de modelo y permisos: una línea discreta (el filo de su estado,
  etiqueta, qué hace, reloj del turno) sin fondo ni pastilla. Sus acciones son íconos con ayuda a la
  derecha: ✓ Cerrar (en tinta), Revisar cambios, Reintentar o Seguir donde se quedó, Reabrir, Ver la
  pregunta, ···.

## 14. Lo que el modelo escribe, en vivo (11 dic)

**Por qué.** Con Inkling (local) pasaban minutos sin nada visible aunque la memoria subía: el modelo
escribía los argumentos de `write` (el archivo entero) y Pilas solo los veía al final. Pi los manda por
partes (`message_update` › `toolcall_start / toolcall_delta / toolcall_end`); no los usábamos.

**Qué hace.**
- La conversación (`store.ts › composing`) crea el paso con `toolcall_start` (`pending`, `draft`, `draftAt`),
  lo hace crecer con cada `toolcall_delta` y, con `tool_execution_start`, el mismo paso pasa a correr (no
  hay uno nuevo). Si el mensaje termina sin correrla (límite de salida, se detuvo), queda como fallida
  con el porqué.
- Si lo que se corta es la respuesta, y no una herramienta, la conversación lo dice y propone escribir
  «continúa»; la tarea no se da por terminada.
- El paso dice qué prepara y cuánto lleva («Escribe `reloj.html` · 4.1 KB · 120 líneas»; si el modelo
  manda el contenido antes que la ruta, «Escribe un archivo») y deja ver sus últimas líneas con un
  cursor, sin abrirlo (`describe.ts › partialArgs / draftText`, `Work.tsx › DraftTail`). Al terminar es
  la tarjeta de siempre («Escribió …»).
- «Pensando…» deja su renglón en cuanto el modelo pasa a una herramienta.
- Línea de estado (`runs.rs`): antes del primer token, «Leyendo la conversación» con un modelo local
  (procesa el contexto aquí) y «Esperando al modelo» con uno remoto; luego «Pensando», «Escribiendo la
  respuesta», «Escribiendo un archivo», «Preparando un cambio / un comando», y lo de siempre al correr.

**Medido** (`SMOKE_AME=1 npm run smoke`, cuenta y pesa cada pedazo): glm-5-turbo e Inkling mandan la
herramienta por partes (1100–1600 pedazos de ~260 B; el modo RPC no repite el mensaje entero); glm-5.4 la
manda casi de golpe al final (121 pedazos en 8 ms), así que con él no hay nada que mostrar antes.
| Conversación v3 ✅ (11 dic) | Orden, ancho y tipografía: el texto a una medida cómoda y lo ancho (código, cambios, tablas) extendido; visor sin marco; sin «Pensó» ni «Miró» (§15) | Se veía amontonada y corta en pantallas anchas |

## 15. Conversación v3: orden, ancho y tipografía (11 dic)

Maqueta aprobada: `pilas-diseno/Conversación v3.html`, versión **B · Lectura + desborde** (se
compararon A · columna fluida y C · documento con la hora al margen).

**Ancho.** La columna se mide contra el área de la conversación (`container: conv` en `.conv`), no
contra la ventana: crece al cerrar el menú o la Ficha y nunca llega a las orillas.
`--col = min(100cqi − clamp(32px, 8cqi, 112px), 1000px)`; el texto (mensajes, pasos, razonamiento)
va a `--prose = clamp(680px, 80cqi, 960px)`, sin pasar de la columna; lo ancho (cambios, código, tablas,
bloques, subagentes) usa toda la columna. La línea de estado y la caja se alinean con el texto
(`padding-left` del riel).

**Tipografía.** `--fs` fluida de 14.5 a 16 px; interlineado 1.65; títulos con escala (h2 1.25em,
h3 1.1em, 600); listas con aire y viñetas tenues; tablas a lo ancho, sin rejilla y sin partir palabras
(`overflow-wrap: break-word`; `anywhere` daba «Densi/dad»).

**Ritmo.** Cada parte lleva su clase (`k-user`, `k-say`, `k-steps`, `k-edit`…, `after-<anterior>`):
tu mensaje abre con aire, lo que dice el modelo respira y los pasos se compactan.

**Horas.** El riel muestra la hora de lo que lees y **se queda fija mientras recorres su tramo** (lo que
pasó en ese minuto); la releva la del siguiente. Si no es de hoy, lleva la fecha («21 dic»; el año, solo si está a
más de medio año): en el riel, en la línea del turno, en los turnos plegados, en la Ficha y en la línea de estado
(`time.ts`: `whenAt`, `whenRange`, `atTime`). El detalle con segundos sale al pasar el cursor (22 dic).

**Visor sin marco** (`Work.tsx › EditCard`, clase `.wview`): el encabezado es un renglón
(«Cambió docs/**candidatos-patente.html** +10 −9 · Ver en Cambios», la carpeta tenue y el nombre
marcado; si el archivo se puede ver, «Abrir en la vista previa») y el código va directo sobre un fondo
tenue: diff con columna de +/−, archivos nuevos con números de línea y desvanecido; «N líneas más» / «Ver
las N líneas en Cambios». Los bloques del modelo (`.blk`) van en papel de tarjeta, sin orilla.

**Reintentos.** Un `edit`/`write` que falló y que el modelo rehízo sobre el mismo archivo ya no es un
renglón rojo «Cambió … ✗»: la tarjeta que sí se aplicó dice «al 2.º intento» (`group.ts ›
foldRetries`). Los que nunca se lograron siguen a la vista como fallas.

**Resúmenes de grupo** por clase y con nombres (`describe.ts › groupSummary`): «Leyó api.ts, menu.ts y 3
más · corrió npm test». Hasta tres por clase; si hay más, dos y cuántos faltan. Ver qué leyó es lo que
avisa si va por mal camino.

**Sin «Pensó» ni «Miró».** El razonamiento de un mensaje con texto va discreto debajo de ese mensaje
(«› Razonamiento», se abre ahí; `ThoughtFoot`); si el modelo solo razonó y pasó a herramientas, es
un paso tenue «Razonamiento» que no cuenta. Listar una carpeta dice cuál y cuántas cosas hay
(«Revisó qué hay en la carpeta del proyecto · 12 elementos»); en el escritorio, «Revisó la ventana».

## 17. Turnos pasados en un renglón (21 dic)

Una conversación real llegó a 48 turnos: para releer lo que pediste había que desplazarse por todo lo que Pilas contestó. Ahora los
dos últimos turnos se ven completos y los de antes son un renglón (número, lo que pediste, cuándo y cuánto tardó). A la derecha, la
pila: una barra por turno, tan alta como lo que duró. Lo que pasó mientras no estabas sigue abierto. Detalle en `docs/DESIGN.md` › El lienzo.

## 18. El trabajo en vivo y los agentes (28 dic)

La conversación brincaba con cada paso: el renglón del paso aparecía y se quitaba, y entre uno y otro se alcanzaba a pintar
«Entregó». Medido en la app simulada con el mismo turno (5 pasos y 3 agentes, a 1280 × 820): 12 saltos de 8 px o más y
5 parpadeos; ahora, ninguno.

- **Un solo renglón vivo.** Los pasos que son lo último de un turno que sigue (`tip`) llevan su encabezado desde el primero y,
  abajo, un renglón que cambia lo que dice y no su lugar: el paso que corre o «Pensando…». Cada uno se queda al menos 600 ms;
  de varios seguidos gana el último. Al terminar se pliega (`Work.tsx › StepGroup`).
- **«Entregó» solo al entregar.** Que nada corra un instante no cierra el turno: lo dice el estado de la tarea. Si terminó
  preguntando, falló o la detuviste, dice «Hizo».
- **La tarjeta de un agente**: su figura con el estado en la esquina · nombre visible (no `general-purpose`), encargo y cuánto
  lleva · un renglón con lo que hace, que al terminar se vuelve lo que entregó (tres renglones, y «Ver completo» si no cabe).
  «hace 8 s» sale a los 5 s sin pasos nuevos; a los 150 s, «sin novedades». El modelo, al pasar el cursor por el nombre y al
  abrir sus pasos.
- **Los pasos de un agente se leen cuando da señal** (`lastAt` de `pilas-bridge.ts`), a lo más cada 600 ms, con el sondeo de
  2 s de respaldo (`subagentSteps.ts`).
- **Por el ancho de la conversación** (contenedor `conv`), también con dos al lado: a 620 px el encargo baja a su renglón; a
  460, las acciones van abajo.
- Los relojes comparten un latido (`useTick`): cambian juntos.
- **El texto llega a ritmo parejo** (`pace.ts`). El modelo lo manda a golpes; sale por palabras completas, a lo más 280 ms
  detrás de lo que ya llegó, y la vista se desliza con él. Con subirla un poco deja de seguirlo. Con «Reducido» sale como llega.
