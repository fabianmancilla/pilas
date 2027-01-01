# UX: Memoria — evaluación, técnicas y una sección propia

Propuesta del 20 dic 2026. Tres partes: cómo está la memoria hoy (medido sobre una copia de la memoria real, sin leer el texto de las notas), qué técnicas vale la pena tomar, y cómo sacarla de Ajustes a una sección propia. Nada de la sección está construido todavía: este documento es la decisión; se construye por fases (§10).

**Principio:** la memoria es un sistema con un solo dueño. Un solo modelo de datos con estados e historial, un solo camino para escribir, un solo lugar para verla y manejarla; lo demás (la tarea, el proyecto, Ctrl+K) son entradas a ese lugar, no copias.

## 1. Cómo está hoy

Radiografía del 19–20 dic: 90 notas (64 lecciones, 8 datos, 18 episodios), la más vieja de hace 12 días; 59 conversaciones guardadas.

### Lo que funciona

- Presupuesto fijo: núcleo ≤ 150 tokens (usa ~50), recuerdo ≤ 800 tokens y 6 notas por turno. El recuerdo es efímero: no engorda la conversación.
- Búsqueda local y rápida: EmbeddingGemma en CPU, ~15 ms por consulta. En el banco de pruebas (`engine/scripts/memory-test.ts`, 70 notas): R@1 88 %, R@5 100 %.
- El ciclo de aprendizaje existe completo: la tarea deja rastro de qué recordó (`pilas-recall`), la retrospectiva califica esas notas, escribe lecciones nuevas y corrige las viejas. 70 de 72 lecciones y datos tienen conversación de origen.
- Aguanta varias tareas a la vez (una base, varios procesos) y los trabajadores de Claude Code y Codex leen del mismo almacén.

### Lo que no funciona

| # | Qué pasa | Evidencia | Causa (en el código) |
|---|---|---|---|
| 1 | El recuerdo mete ruido. | De 32 calificaciones que dieron las retrospectivas, 15 fueron «no venía al caso» (17 «ayudó», 0 «incorrecta»). | El corte no separa: es 0.32 absoluto más una ventana de 0.12 bajo la mejor, y en el banco la mejor nota **equivocada** saca 0.37 de mediana (p90 0.47) contra 0.48 de la correcta. `memory.ts › pickWithinBudget`. |
| 2 | La calificación casi no cuenta. | La nota más usada (43 veces) va en 0 y la segunda (34) en −1; la tercera (20) va en +21. 51 de 72 no tienen calificación. | Cada punto mueve el puntaje ±0.01, con tope de ±0.03 (`memory-store.ts › search`), frente a una ventana de 0.12. Es un contador neto: no distingue «ayudó 2 de 40» de «ayudó 2 de 2». |
| 3 | Dos tercios de lo aprendido no se usa. | 48 de 72 lecciones y datos con 0 usos; 3 notas concentran 97 de 153 usos. | No hay ciclo de vida: nada caduca, nada se revisa, nada se consolida. |
| 4 | Los episodios se escriben y nadie los lee. | 18 episodios, 0 usos. El modelo llamó `memory_search` 0 veces en 59 conversaciones (`memory_save` 34, `memory_forget` 0). Las tres herramientas cuestan ~360 tokens fijos en cada llamada. | Los episodios solo salen con `memory_search`; el recuerdo automático pide `lesson` y `fact`. |
| 5 | Borra sola y sin regreso. | 2 notas están en −2: una calificación más y desaparecen. | `rate` borra al llegar a −3; «Olvidar» borra en el acto; `replaces` sobrescribe. No hay papelera ni historial. |
| 6 | No une lo parecido. | 4 pares de notas con coseno ≥ 0.80. | Solo detecta duplicados al guardar y con 0.90, dentro del mismo tipo. |
| 7 | Falla en silencio. | En la Pilas instalada el 19 dic no cargaba el modelo de embeddings: 5 notas quedaron sin vector y la búsqueda cayó a palabras (R@5 73 % en vez de 100 %). | La ventana no avisa: el estado del motor se publica (`engine` en `pilas:memory`) y ningún componente lo muestra. En modo palabras no hay corte: entra todo lo que coincida, hasta 6 notas. |
| 8 | No se sabe dónde se usó una nota. | La base guarda un contador; el detalle vive dentro de los archivos de sesión (38.5 MB). | `markUsed` solo suma; no hay tabla de eventos. |
| 9 | Lo que el modelo lee puede acabar en memoria. | `memory_save` lo decide el modelo. | No se guarda el origen (¿lo dijiste tú, lo dedujo Pilas, venía de una página web?). Solo el modo estricto pide permiso. |
| 10 | Dos dueños del mismo dato. | — | Node escribe (`MemoryStore`); Rust lee y borra con SQL propio (`knowledge.rs`). Dos copias del esquema. |
| 11 | En la ventana está repartida y casi no se puede tocar. | Cuatro lugares: Ajustes (global, núcleo, retrospectivas), Proyecto › Notas y skills, Proyecto › Historial, panel Memoria de la tarea. | Única acción: «Olvidar», con `window.confirm`. Sin búsqueda, sin corregir, sin enseñar a mano; el núcleo se edita en otro programa. |

Arreglado durante la evaluación (fila 7): el empaquetado del motor quitaba `@img/colour`, que `sharp` necesita y transformers.js carga. `scripts/empaquetar-motor.mjs` ahora poda solo binarios de otra plataforma por nombre y comprueba que el motor empaquetado carga antes de seguir (`4d99ab7`).

No medido: el recuerdo efímero cambia el último mensaje del usuario solo durante su turno; en el turno siguiente ese mensaje va sin el bloque, así que el prefijo deja de coincidir con la caché del proveedor a partir de ahí. Falta medir cuánto cuesta.

## 2. Cómo lo resuelven otros

| Producto o trabajo | Idea que vale la pena tomar | Fuente |
|---|---|---|
| GitHub Copilot Memory | Cada recuerdo guarda citas (lugares del código que lo sostienen) y se verifican justo antes de usarlo. En su prueba A/B: 90 % de PR fusionados con memoria contra 83 % sin ella. | [1] |
| GitHub Copilot Memory | Caduca sin refuerzo: 90 días por omisión (7–180). El plazo se renueva solo con un voto a favor; que lo recuperen no lo renueva. | [2] |
| Claude Code | Un índice corto que siempre se carga (`MEMORY.md`, primeras 200 líneas o 25 KB) y archivos por tema que se leen cuando hacen falta; `/memory` para revisar y editar. | [3] |
| ChatGPT | Chat temporal: no crea memoria y puede no usarla. «No vuelvas a mencionar esto» desde el propio resumen. Los controles incluyen búsqueda, orden, prioridad automática e historial de versiones. | [4] |
| Letta | La memoria es versionada: se ve su historial y los cambios de cada edición. «Dreaming»: subagentes repasan las conversaciones recientes en segundo plano y consolidan lecciones. | [5] |
| Anthropic, Contextual Retrieval | Indexar cada trozo con su contexto y combinar significado + palabras baja las recuperaciones fallidas 49 %; con reordenamiento, 67 %. Y si la base cabe (< 200 mil tokens), va entera en el prompt con caché. | [6] |
| VS Code | Tres alcances con nombre: usuario, repositorio y sesión. | [7] |
| ACE | El contexto es un cuaderno de viñetas con contadores de «ayudó» y «estorbó»; se actualiza por incrementos, nunca reescribiéndolo entero (reescribir lo va borrando). +10.6 % en agentes. | [8] |
| ReasoningBank | Destilar estrategias también de los fracasos, no solo de lo que salió bien. | [9] |
| Mem0 | Al escribir, comparar con lo parecido y elegir: agregar, actualizar, borrar o nada. | [10] |
| A-MEM | Notas con palabras clave, contexto y enlaces entre sí; una nota nueva puede actualizar las viejas. | [11] |
| LongMemEval | Clave enriquecida con los hechos al indexar y consulta que entiende fechas. Los asistentes comerciales pierden 30 % de exactitud al recordar en uso sostenido. | [12] |
| Zep | Modelo bitemporal: cuándo pasó y cuándo se supo. Lo que deja de valer se invalida, no se borra. | [13] |
| Sleep-time compute | Pensar entre consultas, no durante: hasta 5× menos cómputo al responder. | [14] |
| Generative Agents | Recuperar por relevancia + recencia + importancia; reflexionar para subir de nivel lo anotado. | [15] |
| «Lessons Outlive Their Failures» | Al repetir 5 fallas pasadas, en 3 de las 4 tareas que el agente terminó la falla ya no ocurrió, con o sin su regla. Las lecciones caducan. | [16] |
| «When Instruction Files Go Stale» | El agente sigue una instrucción vieja aunque lo correcto esté a la vista, y le cuesta pasos de más. | [17] |
| Envenenamiento de memoria | Una sola escritura maliciosa influye a largo plazo; entre más escribe y recupera el agente, más expuesto. Las defensas de inyección no lo cubren. | [18] |

## 3. Técnicas para Pilas, por valor

| # | Técnica | Qué arregla (§1) | De dónde | Costo |
|---|---|---|---|---|
| 1 | Dos contadores (ayudó / no ayudó) que sí mandan en el orden. Una nota muy usada que nunca ayuda pasa a «en duda» y deja de entrar sola. | 1, 2 | [8] [2] | Bajo |
| 2 | Corte recalibrado y relativo al conjunto de notas, medido con el banco y con las 32 calificaciones reales. | 1 | propio | Bajo |
| 3 | Búsqueda híbrida: palabras y significado a la vez, fusionadas (hoy las palabras son solo respaldo). | 1, 7 | [6] | Bajo |
| 4 | Clave enriquecida: indexar la nota con su proyecto, tipo y de qué tarea salió. | 1, 3 | [6] [12] [11] | Medio (reindexar) |
| 5 | Invalidar en vez de borrar: estados, papelera e historial por nota. | 5, 8 | [13] [5] [4] | Medio (esquema) |
| 6 | Reconciliar al escribir desde 0.80: agregar, actualizar, unir o nada. | 6 | [10] | Bajo |
| 7 | Caducidad sin refuerzo: solo un «ayudó» o tu confirmación renueva. | 3 | [2] [16] [17] | Bajo, tras 5 |
| 8 | Evidencia verificada: el dato de proyecto guarda el archivo o comando que lo sostiene y se comprueba que siga ahí. | 3 | [1] | Medio |
| 9 | Consolidar en ratos libres: unir parecidas, subir a «para todo» lo que se repite en varios proyectos, destilar episodios en lecciones. | 3, 4, 6 | [5] [14] [15] | Medio (usa modelo) |
| 10 | Cuaderno por proyecto: lo más probado, corto, fijo y en caché; el resto por búsqueda. Lo visible desde un proyecto hoy son unos 4 mil tokens. | 1, 4 | [3] [8] [6] | Medio |
| 11 | Origen y confianza: quién escribió la nota; lo aprendido sin ti espera tu visto bueno. | 9 | [18] | Medio |
| 12 | Tarea sin memoria: ni usa ni crea notas. | 9 | [4] | Bajo |
| 13 | Aprender de las fallas: la fricción que ya se registra (`pilas-friction`) como materia de lecciones. | 3 | [9] | Bajo |

Qué se hizo y qué se midió de 1–4 y 6: §19; de 7–10: §20; de 11–13: §21.

Lo que no recomiendo: grafo de conocimiento (Zep, Mem0 con grafo). Con 90 notas y un solo usuario cuesta más de lo que da; de ahí solo tomo la vigencia.

## 4. Conceptos

| Concepto | Qué es | Ejemplo | Estados y quién los cambia |
|---|---|---|---|
| Núcleo | Lo que Pilas lleva siempre, en toda tarea. Tope 150 tokens. | «Escribe en español de México.» | Lo editas tú. Pilas puede proponer subir una nota. |
| Lección | Regla aprendida de la experiencia. | «Las propuestas a clientes van en Word con la plantilla azul.» | nueva → activa → en duda → archivada; fijada (§7) |
| Dato | Algo estable de ti, tu equipo o el proyecto. | «La contadora pide los CFDI antes del día 5.» | igual que la lección |
| Alcance | Dónde vale: **para todo** o un proyecto. | «taller» | Lo pone quien la crea; tú la mueves. |
| Recuerdo | Las notas que entraron a un turno. | «Este turno recordó 2 notas.» | Lo arma Pilas; lo califican la retrospectiva o tú. |
| Retrospectiva | La revisión al cerrar una conversación: de ahí salen notas, correcciones y calificaciones. | «Aprendió 1 lección, 2 notas ayudaron.» | hecha · omitida · con error (Pilas) |
| Resumen de conversación | Qué pasó en una conversación (hoy «episodio»). | — | Lo escribe la retrospectiva. Vive en el Historial del proyecto; no se maneja como nota. |
| Skill | Un procedimiento completo. | «propuesta-word» | Fuera de Memoria: es lo que Pilas sabe hacer, no lo que sabe. |

## 5. Opciones de navegación

- **A · Lugar propio.** «Memoria» en el menú; adentro, todo junto por alcance. (ChatGPT › Administrar memorias, la vista Memory de Letta.)
- **B · Cada cosa en su lugar.** Lo general en una sección, lo del proyecto dentro del proyecto. (Copilot: ajustes del repositorio y ajustes personales. Es lo de hoy, menos Ajustes.)
- **C · Bandeja primero.** La memoria es una cola de revisión: «aprendió 3 cosas»; el archivo queda detrás.
- **D · Donde se usa.** Sin sección: la memoria aparece en la tarea y se maneja ahí. (`/memory` de Claude Code.)

| Lo que quieres hacer | A | B | C | D |
|---|---|---|---|---|
| Ver qué sabe de ti y de cada proyecto | ●●● | ●●○ | ●○○ | ●○○ |
| Corregir lo que recordó mal en una tarea | ●●○ | ●●○ | ●○○ | ●●● |
| Revisar lo nuevo en un minuto | ●●○ | ●○○ | ●●● | ●●○ |
| Enseñarle algo a mano | ●●● | ●●○ | ●○○ | ●●○ |
| Limpiar: parecidas, viejas, sin uso | ●●● | ●●○ | ●●○ | ●○○ |
| Pasar algo de un proyecto a todos | ●●● | ●○○ | ●○○ | ●○○ |
| Saber si la memoria funciona | ●●● | ●○○ | ●○○ | ●●○ |
| Riesgo | Si abre en una tabla de 90 filas, nadie la revisa. | Sigue repartida. | Sin pendientes queda vacía; lo ya aprendido no se ve. | No hay dónde ver todo. |

**Recomendación: A como lugar, C como su parte de arriba, D como entradas.** Ningún modelo gana solo:

- **El lugar (A):** «Memoria» en el menú, entre Equipo y Rutinas. Alcances a la izquierda con su conteo.
- **Arriba (C):** «Por revisar», solo cuando hay algo. Así la sección abre en lo que te necesita, no en el archivo.
- **Las entradas (D):** el panel de la tarea, la tarjeta de la conversación cuando Pilas guarda algo, y Ctrl+K llevan a la nota exacta.
- **B se queda sin navegación:** el proyecto ya no maneja notas; muestra una línea («Pilas sabe 21 cosas de este proyecto ›») que abre Memoria en ese alcance.

## 6. Pantallas

**Memoria › Lo que sabe.** De arriba abajo: estado del motor · Por revisar · Siempre presente (núcleo) · Lo que sabe.

```
┌──────────────────────────────────────────────────────────────────────────────────────────────────────┐
│ Pilas                                         Memoria                                          ─ □ × │
├───────────────┬───────────────────┬──────────────────────────────────────────────────────────────────┤
│ Inicio      2 │ ▸ Todas        72 │ [Lo que sabe]  Cómo lo aprendió      [ Buscar…     ] [+ Enseñar] │
│ General       │   Para todo    16 │ ● Recuerda por significado                                       │
│               │   tablero-web  21 │                                                                  │
│ PROYECTOS     │   taller       20 │ POR REVISAR · 4                                                  │
│  tablero-web  │   General       7 │ ┌──────────────────────────────────────────────────────────────┐ │
│  taller       │   dev           6 │ │ NUEVA · lección · tablero-web                    hace 2 h  × │ │
│  Propuestas   │   pilas         2 │ │ El build de producción falla si falta VITE_API_URL:          │ │
│               │                   │ │ revisar .env.production antes de publicar.                   │ │
│ Equipo        │   Papelera      3 │ │ de «Arreglar el deploy» ›             [Corregir] [Está bien] │ │
│ ▸ Memoria   4 │                   │ └──────────────────────────────────────────────────────────────┘ │
│ Rutinas       │                   │ ┌──────────────────────────────────────────────────────────────┐ │
│ Ajustes       │                   │ │ EN DUDA · lección · para todo        34 usos, nunca ayudó  × │ │
│               │                   │ │ Usa siempre rutas absolutas en los comandos.                 │ │
│               │                   │ │                             [Archivar] [Corregir] [Sí sirve] │ │
│               │                   │ └──────────────────────────────────────────────────────────────┘ │
│               │                   │ ▸ Se parecen · 2 notas dicen casi lo mismo                [Unir] │
│               │                   │ ▸ Sin usar en 30 días · 1 nota                        [Archivar] │
│               │                   │                                                                  │
│               │                   │ SIEMPRE PRESENTE · 50 de 150 tokens                     [Editar] │
│               │                   │   Escribe en español de México; directo, sin relleno.            │
│               │                   │   Windows 11; en proyectos del usuario se usa npm.               │
│               │                   │                                                                  │
│               │                   │ LO QUE SABE · 68           Lecciones 60 · Datos 8 · Más útiles ▾ │
│               │                   │   Las propuestas a clientes van en Word, plantilla azul.         │
│               │                   │     Propuestas · ayudó 6 de 7 veces · hace 3 d                   │
│               │                   │   La contadora pide los CFDI antes del día 5.                    │
│               │                   │     Para todo · dato · fijada · ayudó 4 de 4 veces               │
│               │                   │   En este repo las pruebas corren con npm test, no pnpm.         │
│               │                   │     taller · ayudó 2 de 9 veces · hace 11 d                      │
└───────────────┴───────────────────┴──────────────────────────────────────────────────────────────────┘
```

**Una nota abierta.** Se abre en su lugar, sin modal. El texto se edita ahí mismo.

```
┌──────────────────────────────────────────────────────────────────────┐
│ LECCIÓN · taller                 [Vale para todo] [Fijar] [Archivar] │
│                                                                      │
│ En este repo las pruebas corren con npm test, no pnpm.▏              │
│                                           Enter guarda · Esc cancela │
│                                                                      │
│ Viene de «Arreglar la CI» · 9 dic ›                                  │
│ Ayudó 2 veces · no venía al caso 1 · usada 9 · última hace 2 d       │
│                                                                      │
│ HISTORIA                                                             │
│   9 dic  Pilas la aprendió en «Arreglar la CI»                     › │
│  12 dic  La corrigió tras «Migrar a vitest»          ver el cambio › │
│  18 dic  Usada en «Subir cobertura» · ayudó                        › │
│  19 dic  Usada en «Logo nuevo» · no venía al caso                  › │
└──────────────────────────────────────────────────────────────────────┘
```

**En la tarea.** El panel deja de ser de solo lectura: calificas con un clic y saltas a la nota.

```
┌──────────────────────────────────────────────┐
│ MEMORIA                           Ver todo › │
│ Este turno recordó 2 notas · 96 tokens       │
│                                              │
│ Las pruebas corren con npm test, no pnpm.    │
│ taller ›                  [No venía al caso] │
│                                              │
│ El usuario prefiere commits pequeños.        │
│ Para todo ›               [No venía al caso] │
└──────────────────────────────────────────────┘
```

**Memoria › Cómo lo aprendió.** Las retrospectivas, leídas como bitácora.

```
┌──────────────────────────────────────────────────────────────────────────────────────────────────────┐
│ Pilas                                         Memoria                                          ─ □ × │
├───────────────┬───────────────────┬──────────────────────────────────────────────────────────────────┤
│ Inicio      2 │ ▸ Todas        72 │ Lo que sabe  [Cómo lo aprendió]        Semana: +6 · 2 corregidas │
│ General       │   Para todo    16 │                                                                  │
│               │   tablero-web  21 │ HOY                                                              │
│ PROYECTOS     │   taller       20 │  14:05  «Arreglar el deploy» · tablero-web                     › │
│  tablero-web  │   General       7 │         Aprendió 1 lección · 2 notas ayudaron · 1 no venía       │
│  taller       │   dev           6 │  11:40  «Propuesta para Acme» · Propuestas                     › │
│  Propuestas   │   pilas         2 │         Corrigió 1 lección · propone un skill: propuesta-word    │
│               │                   │                                                                  │
│ Equipo        │   Papelera      3 │ AYER                                                             │
│ ▸ Memoria   4 │                   │  18:22  «Subir cobertura» · taller                             › │
│ Rutinas       │                   │         Nada nuevo · 1 nota ayudó                                │
│ Ajustes       │                   │                                                                  │
│               │                   │ ▸ Sin revisar · 15 conversaciones cortas                         │
└───────────────┴───────────────────┴──────────────────────────────────────────────────────────────────┘
```

En todas partes: el menú muestra el número de pendientes en gris (nunca ámbar: revisar la memoria no es urgente) y un punto si la búsqueda por significado no funciona. Ctrl+K lleva a «Memoria»; enseñar y buscar notas se hace ahí. Con menos de 860 px los alcances pasan a un selector.

## 7. Reglas

| Elemento | Estados | Quién lo cambia | Dónde se ve |
|---|---|---|---|
| Nota | **nueva** → **activa** → **en duda** → **archivada**; aparte, **fijada** | Pilas la crea (nueva). Tú la confirmas, o se confirma sola la primera vez que ayuda (activa). Pilas la pone en duda: 2 «no venía al caso» sin ningún «ayudó», 5 usos sin ayudar, plazo vencido o evidencia que ya no existe. Tú archivas; Pilas archiva lo que lleva 30 días en duda. Tú fijas. | Por revisar (nueva, en duda) · Lo que sabe (activa, fijada) · Papelera (archivada) |
| Recuerdo | sin calificar · ayudó · no venía al caso · incorrecta | La retrospectiva; tú desde la tarea (tu voto manda) | Panel de la tarea · Historia de la nota |
| Motor | por significado · por palabras · apagado | Pilas | Arriba en Memoria · punto en el menú |
| Retrospectiva | hecha · omitida · con error | Pilas | Cómo lo aprendió |

1. Nada se borra de golpe. Archivar manda a la Papelera 30 días; toda acción ofrece Deshacer; no hay diálogos de confirmación.
2. Una nota en duda o archivada no entra sola a ninguna tarea. Sí se puede buscar.
3. Que una nota se recupere no la renueva. Solo un «ayudó» o tu confirmación.
4. Toda nota dice de dónde vino y dónde se usó, con enlace a la conversación.
5. Los presupuestos están a la vista: núcleo ≤ 150 tokens; recuerdo ≤ 800 tokens y 6 notas por turno.
6. Un solo camino para escribir: lo que cambien Pilas, la retrospectiva o tú pasa por el mismo almacén y deja un evento.
7. Si la búsqueda por significado no funciona, Memoria lo dice arriba.
8. Lo que Pilas aprende sin ti (rutinas, sin supervisión) espera tu «Está bien» antes de usarse.

## 8. Flujos

1. Revisar lo nuevo: Menú › Memoria → Por revisar → «Está bien». Dos clics.
2. Calificar desde la tarea: panel Memoria → «No venía al caso». Un clic.
3. Corregir desde la tarea: panel Memoria › la nota → se abre en Memoria lista para editar → Enter.
4. Enseñar: Memoria › «Enseñar» → escribir → Enter. Vale para el proyecto donde estás; un interruptor la hace para todo.
5. ¿Por qué hizo eso?: la nota › Historia › la conversación, en el turno donde se usó.
6. Unir parecidas: Por revisar › «Se parecen» › Unir → texto propuesto, editable → Enter.
7. Regresar algo: Deshacer en el momento, o Papelera › Restaurar.
8. De un proyecto a todos: la nota › «Vale para todo».

## 9. Implicaciones

| Para | Hace falta | Hoy |
|---|---|---|
| Ver todo junto | Una sola lectura de toda la memoria, con conteos por alcance. | `knowledge_global` y `knowledge_project`, por separado. |
| Estados, papelera, historia, «dónde se usó» | Esquema v2: `state`, `origin`, `pinned`, `confirmed_at`, contadores separados `useful` y `not_useful`, y una tabla `note_events` (creada, corregida, usada, calificada, archivada, restaurada; con su conversación). | Fila mutable, borrado duro, un contador neto. El uso por conversación solo existe dentro de los archivos de sesión. |
| Corregir, enseñar y unir desde la ventana | Recalcular el vector, que vive en Node: un ayudante (`engine/helpers/memory-admin.ts`) sobre `MemoryStore`, invocado por Rust. Rust deja de escribir por su cuenta. | Rust borra con SQL directo. |
| Que una nota editada se encuentre de inmediato | Índice que se repara solo: la nota sin vector se calcula en la siguiente búsqueda. | Solo al arrancar un proceso de Pi (`backfill`). |
| Estado del motor en Memoria | Que el servicio de embeddings informe su estado a la app. | Se publica por tarea y nadie lo muestra. |
| Calificar desde la tarea | Un comando nuevo; la retrospectiva respeta lo que ya calificaste. | Solo califica la retrospectiva. |
| Evidencia verificada (técnica 8) | Guardar la evidencia de cada lección. La retrospectiva ya la pide (`evidence`), pero no se conserva. | No se guarda. |

Sin cambios en Pi ni en los trabajadores: Claude Code y Codex siguen leyendo del mismo almacén (`lessonsFor`). Nada depende del sistema operativo.

## 10. Fases (primera ronda)

Reemplazadas por el plan de §17, que suma el mapa y llevar y traer. Cada una se entrega sola.

| Fase | Qué trae | Valor |
|---|---|---|
| **F1 · La memoria tiene su lugar** | «Memoria» en el menú: todo junto por alcance, buscar, núcleo editable ahí mismo, estado del motor, Papelera y Deshacer en vez de borrar. Las retrospectivas se mudan a «Cómo lo aprendió». Ajustes deja de mostrar memoria. Base: esquema v2 y un solo camino de escritura. | Ves y limpias todo en un lugar, sin miedo a perder nada. |
| **F2 · Se puede corregir y enseñar** | Editar, enseñar, mover, unir, fijar. «Por revisar». Historia de cada nota. Entradas desde la tarea (calificar, saltar a la nota), el proyecto y Ctrl+K. | La memoria deja de ser solo de Pilas: también es tuya. |
| **F3 · Recuerda mejor** | Técnicas 1–4 y 6: contadores que mandan, «en duda» fuera del recuerdo, híbrida, clave enriquecida, corte recalibrado. Medido antes y después. | Menos ruido en cada tarea. |
| **F4 · Se cuida sola** | Técnicas 7–10 y 13: caducidad, evidencia, consolidación en ratos libres, cuaderno por proyecto. | No crece sin control ni se queda vieja. |
| **F5 · Confianza** | Técnicas 11 y 12: origen, visto bueno para lo aprendido sin ti, tarea sin memoria. | Lo que entra a la memoria es de fiar. |

## 11. Decisiones

1. **Las retrospectivas se mudan con la memoria; los skills tienen su propia sección** (UX-SKILLS.md). Las retrospectivas son cómo se formó la memoria. Los skills son capacidades.
2. **La pestaña «Notas y skills» del proyecto deja de manejar notas.** Queda como «Skills»; la línea que abre Memoria en ese alcance está en «Historial». Un solo lugar para manejar notas.
3. **Lo que Pilas aprende contigo se usa de inmediato** y aparece en «Por revisar». Solo lo aprendido sin ti espera tu visto bueno.
4. **El alcance global se llama «para todo»**, no «general»: General ya es un proyecto.

## 12. Segunda ronda (20 dic): mapa, llevar y traer

Pedido: «aparte de las vistas que sugieres la idea es poder visualizar grafos de memoria, exportar memorias específicas, ya sea por tema puntual o por proyecto, para poder importarla en otras instancias de pilas o de otros entornos. Obviamente también la importación, más otros casos de uso que pienses importantes para rubros tecnológicos y de marketing.»

Cómo lo entendí:

- **Grafo** = un mapa interactivo de lo que Pilas sabe: las notas, sus proyectos, sus temas y qué notas se parecen o se corrigieron entre sí. No es una base de datos de grafos: con cientos de notas y un usuario no la justifica (§3).
- **Otros entornos** = otros asistentes y herramientas: Claude, ChatGPT, Claude Code, Codex, Cursor y cualquiera que hable el servidor de memoria de MCP.
- Las vistas de la primera ronda (§6) siguen: el mapa es una pestaña más de Memoria, y llevar y traer son acciones sobre lo que estás viendo.

## 13. Investigación (segunda ronda)

| Producto o trabajo | Idea que vale la pena tomar | Fuente |
|---|---|---|
| Servidor de memoria de MCP (oficial) | Un grafo en un archivo JSONL: entidades (nombre, tipo, observaciones) y relaciones en voz activa. Lo usan Claude Desktop, Cursor y otros clientes de MCP: es el formato más portable para «otros entornos». | [19] |
| Claude, importar y exportar memoria | Traer memoria es pegar texto: Claude da una indicación para pedirle a otro asistente «todo lo que sabes de mí» en un bloque, y la convierte en entradas que luego revisas. | [20] |
| Letta Agent File (.af) | Un archivo abierto para llevar un agente entero (memoria, herramientas, instrucciones). Lección: hoy Letta ya no lo admite en su nube; atarse a un agente es frágil, a las notas no. | [21] |
| Mem0 | Importar es una lista JSON donde cada elemento trae `memory` (o `text` o `content`) y metadatos opcionales. | [22] |
| AGENTS.md | El formato abierto de instrucciones para agentes de código (más de 60 mil proyectos; Codex, Jules, Aider, VS Code…). El más cercano a la gente que no usa Pilas. | [23] |
| Cline Memory Bank | Memoria de proyecto como archivos Markdown en el repositorio, versionados con el código. | [24] |
| Obsidian, vista de grafo | Pasar el ratón resalta vecinos; clic abre la nota; filtros, grupos por color y «grafo local» de una nota. | [25] |
| «Knowledge Graphs in Practice» | Entrevistas a 19 personas que usan grafos: piden tarjetas de conocimiento (fáciles de leer y que invitan a explorar), vistas en el tiempo y explicaciones de por qué el sistema eligió algo. | [26] |
| InfraNodus | Temas como grupos del grafo y «huecos» entre grupos: qué falta cubrir. Uso típico en marketing (contenido y SEO). | [27] |
| Jasper IQ | Lo que un equipo de marketing necesita que la IA recuerde: voz de marca, audiencias, guía de estilo, conocimiento de producto, y de qué fuente salió cada cosa. | [28] |
| OWASP, Agentic Top 10 2026 (ASI06) | Envenenamiento de memoria y contexto: revisar lo que se escribe, separar por contexto, exigir procedencia, que caduque lo no verificado, poder ponerlo en cuarentena y revertir. | [29] |
| gitleaks | Reglas establecidas para detectar llaves y contraseñas por patrón. Para no sacar secretos en un paquete. | [30] |

## 14. Casos de uso: tecnología y marketing

| # | Caso | Rubro | Cómo lo resuelve Pilas | Fase |
|---|---|---|---|---|
| 1 | Llevarte tu memoria a la Mac (o de vuelta) | Los dos | Llevar «Todas» como paquete de Pilas e importarlo en la otra. | M2 |
| 2 | Respaldo antes de un cambio grande | Los dos | El mismo paquete, con el núcleo. Y la base respalda sola antes de migrar. | M1, M2 |
| 3 | Integrar a alguien al proyecto | Tecnología | Llevar el proyecto como Markdown y pegarlo en su `AGENTS.md`. Le sirve aunque use Codex o Claude Code. | M2 |
| 4 | Compartir lo aprendido de una tecnología («Tauri en Windows») | Tecnología | Llevar un tema del mapa como paquete; el otro lo importa a su proyecto. | M2, M3 |
| 5 | Una memoria por cliente | Marketing | Cada cliente es un proyecto: su voz, audiencias y reglas no se cruzan con las de otro. Llevar avisa si mezclas clientes. | M1, M2 |
| 6 | Ficha de marca (voz, audiencias, palabras prohibidas, claims) | Marketing | Notas con etiquetas `voz`, `audiencia`, `estilo`, `claims`; se enseñan a mano y viajan como paquete. | M2, M4 |
| 7 | Datos con fecha (promoción, precio, campaña) | Marketing | «Vale hasta»: al vencer deja de usarse sola y aparece en Por revisar. | M4 |
| 8 | Traer lo que ya sabe otro asistente | Los dos | Pegar lo que exporta ChatGPT, Claude o Gemini; Pilas lo separa en notas para revisar. | M2 |
| 9 | Usar la memoria de Pilas en Claude Desktop o Cursor | Los dos | Llevar como JSONL del servidor de memoria de MCP. | M2 |
| 10 | ¿Por qué hizo eso? | Los dos | La historia de la nota con la conversación donde se usó. | M1 |
| 11 | Ver qué temas domina y dónde está flojo | Los dos | El mapa: temas grandes, temas sueltos, proyectos casi vacíos. Los huecos al estilo InfraNodus quedan para después. | M3 |
| 12 | Que un paquete ajeno no meta instrucciones peligrosas | Los dos | Lo que trae comandos, «ignora las instrucciones» o llaves espera tu visto bueno antes de usarse. | M2 |

## 15. Diseño

### 15.1 Mapa

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ Pilas                                 Memoria                                  ─ □ × │
├───────────────────┬──────────────────────────────────────────────────────────────────┤
│ ▸ Todas        72 │ Lo que sabe  [Mapa]  Cómo lo aprendió                   [Traer…] │
│   Para todo    16 │ Color: [Tema ▾]   Ver: notas · proyectos · parecidas   [Ajustar] │
│   tablero-web  21 │                                                                  │
│   taller       20 │         ( deploy · vercel )                ( voz · marca )       │
│   General       7 │       ○──○   ○                          ●  ●                     │
│                   │        ╲ │  ╱                          ╱ ╲  ╲                    │
│   Papelera      3 │   [tablero-web]──○      ○╌╌╌○       ●───[Acme]                   │
│                   │        ╱   ╲              ╲         │                            │
│                   │       ○     ◎              ○       ●   ( claims )                │
│                   │                                                                  │
│                   │              ( pruebas · npm )    [Para todo]──○ ○               │
│                   │                ○──○──○                 │                         │
│                   │                                        ○                         │
│                   │                                                                  │
│                   │ ○ lección  ● dato  ◎ nueva  ╌ se parecen  [ ] proyecto           │
│                   │ Tema «voz · marca» · 9 notas          [Ver en lista] [Exportar…] │
└───────────────────┴──────────────────────────────────────────────────────────────────┘
```

- **Qué hay:** las notas (círculos; lección hueca, dato lleno), sus proyectos y «para todo» (pastillas), y los temas como nombres sobre su grupo. Líneas: a qué proyecto pertenece una nota, qué notas se parecen (punteada) y cuál corrigió o absorbió a cuál.
- **Temas automáticos:** se agrupan las notas por significado con los vectores que ya existen (k-medias esféricas; el número de grupos se elige por silueta). Cada tema se nombra con sus dos o tres palabras más distintivas. No llama a ningún modelo. «Guardar como etiqueta» vuelve fijo un tema.
- **Color** por tema (por omisión), tipo, proyecto o estado. El tamaño crece con lo que ayudó. «En duda» va con borde punteado y «nueva» con anillo azul.
- **Gestos** (como Obsidian [25]): pasar el ratón resalta vecinos; clic abre la nota a la derecha, sin modal; doble clic en una nota deja solo sus vecinos («grafo local»); rueda acerca; arrastrar mueve. Clic en un tema lo selecciona: «Ver en lista» o «Exportar…».
- Sin dependencias nuevas: la simulación de fuerzas es propia (unos cientos de nodos) y se dibuja en SVG con los tokens del sistema.

### 15.2 Llevar (exportar)

```
┌──────────────────────────────────────────────────────────────────┐
│ LLEVAR · 9 notas del tema «voz · marca»                        × │
│                                                                  │
│ Formato   (•) Paquete de Pilas   ( ) Markdown   ( ) MCP          │
│ Nombre    [Voz de marca Acme                 ]                   │
│           [✓] Quitar rutas de tu usuario   [ ] Con núcleo        │
│                                                                  │
│ ! 1 nota parece tener una llave (sk-…): se queda fuera   incluir │
│                                                                  │
│ Se guarda en Descargas                     [Cancelar] [Exportar] │
└──────────────────────────────────────────────────────────────────┘
```

- **Qué se lleva = lo que estás viendo.** La lista de Memoria ya se filtra por alcance, tipo, etiqueta, tema y búsqueda, y se puede marcar a mano. «Exportar…» toma eso. Así sirven «por proyecto», «por tema puntual» y «estas tres», sin un diálogo de filtros aparte.
- **Formatos:**

| Formato | Para | Qué lleva |
|---|---|---|
| Paquete de Pilas (`.pilas-memoria.json`) | Otra Pilas | Todo lo de cada nota: texto, tipo, etiquetas, alcance por nombre de proyecto, fijada, «vale hasta», contadores y de dónde viene. Sin vectores: se recalculan al importar. |
| Markdown (`.md`) | `AGENTS.md`, `CLAUDE.md`, reglas de otros asistentes, leerlo | Secciones por alcance y tipo, una viñeta por nota. |
| Memoria MCP (`.jsonl`) | Claude Desktop, Cursor y otros con el servidor de memoria de MCP | Una entidad por alcance con sus notas como observaciones [19]. |

- **Antes de guardar:** las notas que parecen tener una llave o contraseña (patrones al estilo de gitleaks [30]) se quedan fuera, salvo que digas «incluir». Correos y teléfonos se señalan. Las rutas de tu usuario (`C:\Users\…`) se vuelven `~`.
- Se guarda en Descargas con el nombre que pusiste. El aviso dice dónde quedó y ofrece abrir la carpeta.

### 15.3 Traer (importar)

```
┌──────────────────────────────────────────────────────────────────┐
│ TRAER MEMORIA                                                  × │
│ Suelta un archivo aquí, [elige uno] o pega texto:                │
│ Paquete de Pilas · Markdown (AGENTS.md, CLAUDE.md)               │
│ MCP memory (.jsonl) · Mem0 (.json) · lo que exporta ChatGPT      │
│                                                                  │
│ «Voz de marca Acme» · 12 notas · Pilas               a: [Acme ▾] │
│   ✓ 9 nuevas                                                     │
│   ═ 2 ya las sabe (no se repiten)                            ver │
│   ! 1 espera tu visto bueno: pide correr un comando          ver │
│                                                                  │
│                                      [Cancelar] [Traer 10 notas] │
└──────────────────────────────────────────────────────────────────┘
```

- **Entradas:** soltar un archivo sobre Memoria, elegirlo o pegar texto. Se reconoce solo: paquete de Pilas, JSONL de MCP, lista JSON (Mem0 y parecidos), Markdown (viñetas bajo títulos; «Lecciones» y «Datos» dan el tipo) o texto suelto (una nota por renglón, como lo que exporta ChatGPT [20]). Ahí mismo está la indicación para pedirle a otro asistente su memoria, con «Copiar».
- **Vista previa antes de tocar nada:** cuántas son nuevas, cuántas ya las sabe (mismo texto o parecido ≥ 0.90: no se duplican) y cuáles esperan tu visto bueno. Cada alcance del archivo se asigna a un proyecto tuyo o a «para todo».
- **Confianza** (OWASP [29]): lo que trae comandos que se encadenan a un intérprete, «ignora las instrucciones», desactivar permisos o llaves entra **en espera**: no se usa hasta tu «Está bien». Lo demás entra como **nueva**: se usa y aparece en Por revisar con el nombre del paquete.
- **Deshacer una importación:** cada una queda en «Cómo lo aprendió» y se puede mandar entera a la Papelera.

### 15.4 Etiquetas y vigencia

- **Etiquetas:** palabras cortas sin espacios (`voz`, `deploy`, `cliente-acme`), en la nota abierta y en lote desde la barra de selección. Se filtran en la lista, colorean el mapa y viajan en el paquete.
- **Vale hasta:** una fecha opcional. Al pasar, la nota deja de usarse sola y aparece en Por revisar («venció»).

## 16. Arquitectura: un solo dueño

- **Esquema v2** (`engine/lib/memory-store.ts`, migración aditiva con respaldo `memory.db.antes-v2.bak`): `notes` suma `state` (pending · new · active · doubt · archived), `origin` (tool · retro · user · import), `useful`, `not_useful`, `pinned`, `tags`, `expires_at`, `archived_at`. Tablas nuevas: `note_events` (qué pasó, cuándo y en qué conversación) e `imports`. La columna `helpful` sigue al día (`useful − not_useful`) para que una Pilas anterior que abra la misma base no se confunda.
- **Reglas de estado en un solo lugar** (`engine/lib/memory-rules.ts`): qué entra solo a una tarea (new y active, sin vencer), cuándo pasa a «en duda» y qué hace cada calificación. Las usan el recuerdo de cada turno, `lessonsFor` (subagentes, Claude Code y Codex) y la ventana.
- **Nada se borra de golpe:** `memory_forget` del modelo, «incorrecta» sin corrección y −3 archivan. La Papelera se vacía sola a los 30 días.
- **Un solo camino para escribir:** las extensiones y el ayudante `engine/helpers/memory.ts` usan `MemoryStore`. La ventana llega por un solo comando de Rust (`memory`, con una lista cerrada de operaciones) que lanza ese ayudante con el servicio de embeddings y anota proyectos y tareas. Rust deja de escribir en la base por su cuenta.
- La ventana se entera de cambios hechos por las tareas con una marca barata (fecha de la base y su WAL) que consulta mientras Memoria está a la vista.

## 17. Plan de implementación (reemplaza §10)

| Fase | Qué trae | Estado |
|---|---|---|
| **M1 · Su lugar y su base** | Esquema v2, reglas, eventos y el camino único. Memoria en el menú: alcances con conteo, lista con filtros y búsqueda, nota abierta en su lugar (editar, tipo, alcance, etiquetas, fijar, vale hasta, historia), Enseñar, Papelera y Deshacer, núcleo editable ahí mismo, estado del motor y «Cómo lo aprendió». Fuera de Ajustes; el proyecto enlaza a su alcance. | hecha (20 dic) |
| **M2 · Llevar y traer** | Exportar lo que estás viendo en los tres formatos, con revisión de secretos y rutas. Importar archivo o texto con vista previa, sin duplicados, asignación de alcances, confianza y deshacer. | hecha (20 dic) |
| **M3 · Mapa** | Temas automáticos, notas parecidas y linaje; vista de grafo con filtros, color, grafo local y acciones sobre un tema. | hecha (20 dic; los filtros y «Líneas», el 21: §18) |
| **M4 · Revisar** | Por revisar (nuevas, en espera, en duda, vencidas, parecidas), calificar desde la tarea, unir notas. | hecha (20 dic) |
| **M5 · Recuerda mejor** | Técnicas 1–4 y 6 de §3, medidas antes y después. | hecha (20 dic, §19): 1, 2, 3 y 6; la 4 medida y descartada |
| **M6 · Se cuida sola** | Caducidad sin refuerzo, evidencia, consolidación en ratos libres. | hecha (20 dic, §20): 7, 8, 9 y 10 |
| **M7 · Confianza** | Origen de lo que se guarda, tarea sin memoria, aprender de la fricción. | hecha (20 dic, §21): 11, 12 y 13 |

## 18. Lo construido (20 dic) y lo que falta

Probado en una Pilas de prueba con una memoria sintética de 28 notas (tienda en línea y una marca: tecnología y marketing), sin tocar la tuya. Pruebas sin modelo: `memory-v2-test.ts` (31) y `memory-io-test.ts` (49), dentro de `npm test`.

| Pieza | Dónde | Cómo quedó |
|---|---|---|
| Menú | `Sidebar.tsx` | «Memoria» entre Equipo y Skills, con el número de lo que espera que decidas (en espera, en duda, vencidas y lo que Pilas propone). Ajustes ya no tiene memoria; Proyecto › «Historial» enlaza a lo que aprendió en ese proyecto. |
| Lo que sabe | `views/Memory.tsx` | Línea del motor (recuerda por significado o solo por palabras, y notas sin vector con «calcular ya»), Por revisar (cuenta lo mismo que el menú: lo nuevo y lo parecido es para mirar), Siempre presente (con los tokens que gasta en cada conversación), Enseñar (avisa si ya sabe algo parecido, desde 0.80), lista con búsqueda por palabras y por significado, tipo, etiqueta y orden; nota abierta en su lugar con historia y «ver cómo decía»; selección con Archivar, Mover a…, Etiquetar, Unir y Llevar. Todo con Deshacer. |
| Mapa | `views/MemoryMap.tsx`, `engine/lib/memory-map.ts` | Grafo SVG propio (fuerzas + tirón al centro de su tema), color por tema o por proyecto, tamaño por uso, lecciones más claras, en duda con borde punteado, líneas entre parecidas y punteadas para lo que se unió. Temas a la derecha: elegir uno lo resalta y deja Llevar o volverlo etiqueta. Pasar el ratón resalta las vecinas; doble clic (o «Solo sus vecinas») deja el grafo local: la nota y lo que está a dos pasos. El umbral de las líneas se adapta (percentil 85, entre 0.45 y 0.8) y el número de temas se busca entre √n/2 y n/3: con la memoria real salen 6 temas (26, 17, 9, 8, 4 y 4 notas) en vez de 2. |
| Cómo lo aprendió | `views/MemoryLearned.tsx` | Lo que corregiste, y por día: retrospectivas (resumen, lo que aprendió, lo que calificó y skills propuestos, que se deciden en Skills) e importaciones con Deshacer. En un proyecto, solo lo que lo toca. |
| Llevar | `views/MemoryCarry.tsx`, `engine/lib/memory-io.ts` | Tres formatos; revisión previa sin escribir; «llevarla igual» para una nota con posible llave; Copiar (Markdown) o Guardar en Descargas y «Mostrar» (solo archivos que Memoria guardó). Los alcances van por el nombre del proyecto, nunca por su carpeta. |
| Traer | igual | Soltar, elegir o pegar; la indicación para pedirle su memoria a otro asistente, con Copiar. Cada grupo del archivo (alcance de un paquete o «##» de otro asistente) elige su destino; si se llama como un proyecto tuyo, va ahí solo. |
| Tarea | `views/FichaMemory.tsx` | En la Ficha, lo que recordó el último turno se califica ahí («ayudó» / «no venía al caso»); esas notas y las que aprendió abren su lugar en Memoria. |
| Ctrl+K | `CommandPalette.tsx` | «En la memoria»: hasta 4 notas por palabras (no espera al modelo). |

Falta, en orden:

1. ~~Filtros del mapa y «Unir» desde las vecinas~~: hecho (21 dic). En la barra del mapa, «Todas · Nuevas N · En duda N» (las demás se esconden sin que el mapa se vuelva a acomodar: cada nota se queda donde estaba) y «Líneas» para ver u ocultar los pares parecidos. En «Se parece a» de una nota elegida, las vecinas desde el umbral de «Se parecen» (`SIMILAR_AT`) llevan «Unir…», que abre la misma tarjeta de unir de Lo que sabe, encima del mapa.
2. ~~Probar Traer con un archivo de verdad~~: probado (21 dic) en la copia de prueba con archivos del disco, eligiéndolo (un `AGENTS.md`: 4 notas, una «se parece a» una que ya estaba) y soltándolo (una memoria MCP `.jsonl`: 3 notas repartidas entre «Para todo» y su proyecto); traer subió las notas de 35 a 38 y «Deshacer» las regresó a 35. `scripts/ui/cdp.mjs` ganó `file` (elegir) y `drop` (soltar) con archivos de verdad. Se corrigió el aviso final cuando nada espera visto bueno («Ya se usan y aparecen como nuevas»).
3. ~~M6 · Se cuida sola~~: hecha (§20).

## 19. M5 · Recuerda mejor (20 dic): lo medido y lo decidido

Cómo se midió (`node engine/scripts/memory-test.ts --real`, modelo real, sin Pi):

- **Banco sintético** (`bench/embeddings/dataset.json`): 70 notas con distractores, 48 consultas con respuesta y, desde hoy, 14 consultas sin respuesta («receta de chilaquiles», «calendario de Instagram para diciembre»): lo que no debería traer nada.
- **Tus calificaciones**: las 32 que dieron las retrospectivas (10 conversaciones). Para cada nota calificada se toma la consulta de cada turno en que entró (de la sesión, solo lectura) y se pregunta si hoy volvería a entrar. Sobre una copia temporal, sin la propia calificación del caso y solo con números: 43 pares (nota, turno) de notas que siguen en la memoria.

| | antes | ahora |
|---|---|---|
| La correcta, primera (R@1) | 88 % | 90 % |
| La correcta, entre las 5 primeras (R@5) | 100 % | 100 % |
| La correcta entra al turno | 100 % | 100 % |
| Notas de más por turno (ruido) | 1.13 | 0.50 |
| Consultas sin respuesta: notas que entran | 0 | 0 |
| **Sin modelo de embeddings** (solo palabras): la correcta entra | 81 % | 63 % |
| Sin modelo: notas de más por turno | 4.88 | 0.90 |
| Sin modelo: consultas sin respuesta, notas que entran | 4.21 | 0.21 |
| **Tus calificaciones**: «ayudó», sigue entrando | 61 % | 58 % |
| «No venía al caso», sigue entrando | 92 % | 75 % |
| Notas por turno con tu memoria | 2.50 | 2.06 |
| Consulta (mediana) | ~15 ms | 15 ms |

Qué quedó (`engine/lib/memory-recall.ts`, un solo lugar para el turno, los subagentes y trabajadores, la retrospectiva y la ventana):

| # (§3) | Técnica | Cómo quedó |
|---|---|---|
| 3 | Híbrida | Puntaje = coseno + 0.2 × cobertura de palabras: la parte de lo informativo de la consulta (pesada por qué tan rara es cada palabra) que la nota trae. Términos sin acentos ni palabras vacías, recortados a 5 letras; un término corto vale como inicio de uno largo («verc» → vercel). Sube R@1 y nombres, comandos y versiones pesan aunque el significado los mezcle. |
| 2 | Corte recalibrado | Piso 0.32 (igual) y ventana de 0.06 bajo la mejor (antes 0.12): lo que más baja el ruido. Sin modelo, antes no había corte (entraba todo lo que compartiera una palabra, hasta 6 notas); ahora piso 0.2 de cobertura, ventana 0.25 y como mucho 4. Pierde algunas correctas parafraseadas, pero deja de meter cinco notas en casi cualquier pregunta. A subagentes y trabajadores: piso 0.35 y como mucho 3, igual que antes, ahora con el mismo puntaje. |
| 1 | Dos contadores que mandan | Las calificaciones mueven ±0.05 como mucho con (ayudó+1)/(ayudó+no+2): una sola cuenta poco, varias sí; mitad y mitad es neutra (antes contaba el neto: 2 sí y 2 no = 0 igual que nunca calificada, y 20 sí topaba en +0.03). Junto con las reglas de M1 (dos «no» sin ningún «sí» → en duda). No se pudo medir con tus datos: cada nota calificada lo fue en una sola conversación. Se prueba en `memory-recall-test.ts`. |
| 6 | Reconciliar al escribir | Desde 0.80 de parecido (antes 0.90) `memory_save` no guarda solo: le devuelve al modelo la nota que ya está y le pide decidir (nada, `replaces` con la versión completa o `force` si es otra cosa). La retrospectiva ya ve las parecidas antes de escribir: solo la misma con otras palabras (≥ 0.90) cuenta como «reforzada»; una parecida entra y aparece en Por revisar › Se parecen (ahora desde 0.80, antes 0.86) para unirlas. Importar y Enseñar usan las mismas dos constantes (`memory-rules.ts › SIMILAR_AT`, `SAME_AT`). En tu memoria hay 4 pares entre 0.80 y 0.90 y ninguno arriba. |
| 4 | Clave enriquecida | **Medida y no adoptada.** Indexar cada nota como «título: lección · proyecto X» (el formato de documento de EmbeddingGemma) no mejoró nada: con tus calificaciones, «ayudó» bajó de 51 % a 46 % con lo demás igual. Tus notas ya traen su contexto escrito; además habría obligado a recalcular todos los vectores. |
| — | Corte relativo a toda la memoria | **Medido y no adoptado.** Exigir que la nota sobresalga del resto (z ≥ 1.5 sobre los puntajes de todas) bajó «ayudó» de 51 % a 43 % sin bajar «no venía al caso» (45 %). |

Lo que dicen tus calificaciones (y por qué el corte no se afina más): las notas que «no venían al caso» se parecían a la consulta **tanto o más** que las que ayudaron. Sobre 21 pares (conversación, nota): AUC 0.34 del coseno y 0.30 de las palabras (0.5 = no distingue; con 21 casos, no hay señal). Tres razones probables:

1. La retrospectiva califica por conversación, no por turno: una nota que ayudó en un turno queda «ayudó» en todos.
2. Las lecciones son preventivas: «no aportó» en una conversación donde la trampa no apareció no quiere decir que estorbara.
3. Lo que más ayudó fueron **datos** (6 de 6 calificados ayudaron, contra 7 de 15 lecciones), largos y de contexto general (el stack del proyecto, cómo trabajas), que se parecen poco a cualquier consulta. Eso es el «cuaderno por proyecto» (técnica 10): lo más probado, fijo y en caché, en vez de competir por parecido.

Por eso el cambio de corte es moderado (menos notas, sobre todo las de relleno) y el peso de lo que aprende pasa a las calificaciones, que ahora también das tú desde la tarea, por turno. Con más calificaciones, el mismo `memory-test.ts --real` dirá si conviene apretar.

Sin cambio de tokens fijos: las herramientas y su texto son los mismos; el bloque de recuerdo baja de 2.5 a 2.1 notas por turno en promedio. Probado con Pi (`smoke`) sobre la memoria sintética de la Pilas de prueba: «Voy a instalar una herramienta que bajé de GitHub…» trajo solo la nota de verificar al publicador (0.52).

## 20. M6 · Se cuida sola (20 dic): cuaderno por proyecto, vigencia, evidencia y ratos libres

Lo que cambió, en una frase: lo más probado de cada proyecto va fijo en cada tarea de ahí; lo que dejó de ayudar o se apoya en algo que ya no existe deja de usarse solo y te lo dice; y una vez al día, en un rato libre, Pilas revisa la memoria y **propone** (unir, volver «para todo», pasar a Siempre presente, una lección nueva). Nada que cambie texto, alcance o Siempre presente se aplica sin ti.

| # (§3) | Técnica | Cómo quedó |
|---|---|---|
| 10 | Cuaderno por proyecto | En cada tarea de un proyecto va, como sección fija del prompt (`cuaderno_proyecto`, junto al núcleo; Pi solo lo vuelve a mandar si cambia, así el proveedor lo guarda en caché), lo que enseñaste de ese proyecto, lo fijado y lo que ya ayudó más de lo que estorbó (`memory-rules.ts › notebookEligible`), en ese orden y con tope de 600 tokens (`PILAS_NOTEBOOK_CAP`). Lo que va ahí no compite en el recuerdo de cada turno. Lo «para todo» no entra: eso es Siempre presente. La retrospectiva ve qué estuvo en el cuaderno (`pilas-notebook` en la sesión) y de ahí solo cuenta «incorrecta»: que una nota fija «no viniera al caso» en una conversación no la desgasta. |
| 7 | Vigencia sin refuerzo | Cada nota lleva su último refuerzo (`reinforced_at`): un «ayudó», tu «Está bien» o «Sigue vigente», corregirla o fijarla. Usarla no cuenta (como Copilot [2]). A los 90 días sin refuerzo deja de entrar sola y pasa a «en duda» con el motivo. No vence lo que enseñaste ni lo fijado. |
| 8 | Evidencia | Al guardar, la nota recuerda los archivos y carpetas que cita **y que existían** (rutas absolutas, `~/…`, relativas al proyecto, entre comillas invertidas o nombres como `vercel.json` en su raíz; nunca `node_modules`, `target`, `dist` ni lo generado). Justo antes de usarla (cuaderno, recuerdo de cada turno y lo que se pasa a subagentes) se comprueba que sigan ahí; si falta uno, no se usa y pasa a «en duda»: «ya no existe src/checkout.ts». Aunque esté fijada: es un hecho, como «incorrecta». |
| 9 | Ratos libres | `src-tauri/src/tend.rs` lanza `engine/helpers/memory-tend.ts` una vez al día (la primera a los 10 min de abrir), solo cuando no hay tareas trabajando, en cola ni retrospectivas. Sin modelo: evidencia de las notas de antes, vigencia, lo que lleva 30 días en duda a la Papelera, y lo «para todo» que ayudó 5 veces o más (y el triple de las que no) → propone Siempre presente. Con el modelo barato (y **solo uno remoto**: esto corre sin nadie mirando y no debe cargar un modelo local pesado; si no hay, solo lo de sin modelo): unir notas desde 0.80 de parecido, volver «para todo» lo mismo en dos proyectos y una lección de lo que se repite en 3 o más resúmenes nuevos de un proyecto. Como mucho 6 llamadas por pasada y nunca la misma propuesta dos veces (aplicada o descartada). |

**En la ventana** (Memoria › Lo que sabe):

- **Línea del motor:** «revisada hace 2 h · revisar ahora». La pasada a mano hace lo mismo que la del día; al terminar dice qué hizo («1 sin refuerzo en 90 días · 3 propuestas»).
- **Por revisar › Pilas propone:** una tarjeta por propuesta con el porqué («dicen casi lo mismo (90 %)», «lo mismo en «Tienda web» y «Acme»», «ayudó 6 veces en tus tareas», «se repite en 3 conversaciones»), las notas de origen (se abren) y cómo quedaría, marcado con el acento. Descartar · Corregir (el texto se vuelve editable) · la acción con su nombre: Unir, Una sola para todo, Pasar a Siempre presente, Guardar la lección. Lo que ya propone unir no se repite en «Se parecen». El número del menú las cuenta.
- **En duda, con su motivo:** «Su archivo ya no está» (ya no existe src/checkout.ts) y «Sin refuerzo» (con «Sigue vigente», que la renueva otros 90 días), además de lo de antes.
- **Cuaderno del proyecto** (en el alcance de un proyecto, donde «para todo» tiene Siempre presente): cuántos tokens usa de 600, qué va y por qué (la enseñaste, fijada, ayudó 3 de 4), sacar una nota (no vuelve a entrar sola), las que califican pero no caben (fijarla la pone primero) y las que sacaste (regresarla).
- **Nota abierta:** si va en el cuaderno y cómo cambiarlo, en qué archivos se apoya (tachado y en ámbar el que ya no existe), y «sin refuerzo desde…» con «Sigue vigente». La lista marca con un ícono lo que va en el cuaderno y dice «sin refuerzo». La historia cuenta por qué cambió: «Pasó a en duda: ya no existe checkout.ts», «A la Papelera: llevaba un mes en duda».

**Esquema v3** (migración aditiva con respaldo `memory.db.antes-v3.bak`): `notes` suma `reinforced_at` (al migrar, su último «ayudó» o su última edición), `notebook_off` y `evidence`; tablas `suggestions` (qué propuso, sobre qué notas y si la aplicaste o descartaste; una clave evita repetirla) y `meta` (la última pasada y hasta qué resumen se destiló cada proyecto).

**Medido con una copia de tu memoria** (`scratch`, solo números; 72 notas vivas, 4 proyectos):

| | |
|---|---|
| Cuaderno del proyecto con más notas | 3 notas, 584 de 600 tokens; otras 3 califican y no caben. Lo visible desde ese proyecto: 41 notas, ~5 mil tokens. |
| Los otros tres | 1 nota (96 tokens), ninguna, 1 nota (59 tokens). |
| Notas con evidencia | 27 de 72 (38 rutas); ninguna apunta a algo que ya no exista. |
| Sin refuerzo en 90 días | 0 (la nota más vieja tiene 13 días). |
| Lo que propondría una pasada | 2 uniones y 3 a Siempre presente; 5 llamadas al modelo, 0.1 s sin contar el modelo. |

En la Pilas de prueba (memoria sintética): la pasada sin modelo puso «en duda» la nota del archivo borrado y la de 120 días sin refuerzo, y propuso Siempre presente; con GLM-5 Turbo, 4 llamadas en 9.7 s: 2 uniones, 1 «para todo» y 1 lección de los tres resúmenes del deploy («verificar que VITE_API_URL esté en .env.production»). Aplicadas desde la ventana: la otra nota a la Papelera, la de dos proyectos quedó una sola «para todo», la línea entró a Siempre presente (51 de 150 tokens) y su nota se archivó, la lección entró activa en su proyecto.

Pruebas sin modelo: `engine/scripts/memory-m6-test.ts` (migración v2 → v3, cuaderno, vigencia, evidencia, la pasada con un modelo falso, aplicar cada propuesta, el tope de Siempre presente y la retrospectiva con el cuaderno), en `npm test`; `tend::tests::una_vez_al_dia` en Rust.

Decisiones:

- **El cuaderno es por proyecto, no uno global:** lo que más ayudó fueron datos de contexto general de un proyecto (§19), que no se parecen a ninguna consulta. Lo global ya tiene su capa (Siempre presente, que solo escribes tú).
- **El tope de 600 tokens** deja entrar 3 notas largas del proyecto más grande. Subirlo es una variable; antes conviene que unir y corregir las acorte.
- **Proponer, no aplicar:** unir o mover cambia lo que Pilas sabe; el envenenamiento de memoria [18] entra justo por escrituras sin revisión. Lo único que Pilas cambia sola es el estado (en duda, Papelera), con motivo y reversible.
- **Solo un modelo remoto en ratos libres:** dos modelos locales pesados a la vez ya congelaron Windows (memoria unificada).

Falta:

1. ~~Técnica 13~~: hecha en M7 (§21).
2. ~~Que la evidencia sostenga también comandos~~: hecha (21 dic). Los scripts de `package.json` que la nota manda correr (`npm run build`, `npm test`, `pnpm db:generate`, `yarn lint`, `bun run dev`) cuentan como evidencia si existían al guardarla; si el script desaparece del `package.json`, la nota pasa a «en duda»: «ya no existe package.json › build». `npm install`, `pnpm add` y lo que no sea un script del archivo no cuentan. Las notas de antes los suman una vez, en la pasada diaria, sin recalcular sus archivos. Solo el `package.json` de la raíz del proyecto (no los de un monorepo).
3. ~~Filtros del mapa y probar Traer con un archivo de verdad~~: hechos (§18).

## 21. M7 · Confianza (20 dic): de dónde viene lo que guarda, tarea sin memoria y la fricción

Lo que cambió, en una frase: lo que Pilas guarda después de leer algo de fuera espera tu visto bueno (y te dice qué leyó); puedes confiar en un sitio para que deje de esperar; una tarea puede ir sin memoria; y el mismo error en varias conversaciones se vuelve una propuesta de lección.

| # (§3) | Técnica | Cómo quedó |
|---|---|---|
| 11 | Origen y confianza | `engine/lib/memory-taint.ts`. Cuenta como «de fuera»: un comando con una URL que no es de esta máquina (el sitio), un programa de red (`curl`, `Invoke-WebRequest`…), `gh` (issues, PR: texto de terceros), leer un archivo con la Marca de la Web de Windows (`Zone.Identifier` ≥ 3: lo bajó un navegador) [33], la pantalla (escritorio), otro servidor MCP y lo que Claude Code leyó (`WebFetch`, `WebSearch`). Se anota **al pedir la herramienta** (Pi revisa una por una las de un mensaje antes de correrlas juntas, así un `memory_save` en paralelo con un `curl` ya lo ve) y al terminar; lo anotan la extensión de memoria y el guardián (también en subagentes) y queda en la sesión (`pilas-external`). Como en el control de flujo de información (FIDES [31], CaMeL [32]): la conversación queda marcada y no se desmarca. Desde ahí, lo que guarde Pilas o la retrospectiva —nuevo o una corrección— entra **en espera** con el porqué; lo que parece veneno (`memory-scan.ts`) espera venga de donde venga. No esperan: lo que enseñas, lo que apruebas desde una propuesta y los resúmenes (no se usan como instrucción). |
| 11b | Confiar en una fuente | «Confiar en api.github.com» en la tarjeta: lo que se aprenda de ahí ya no espera (cubre sus subdominios) y lo que esperaba **solo** por eso se usa desde ya, con Deshacer. Lo que además parece veneno sigue esperando. La lista vive en la memoria (`meta › trusted.sources`) y se quita desde la línea del motor («confías en 2 fuentes»). |
| 12 | Tarea sin memoria | Junto al modelo y los permisos de la tarea: «con memoria · sin memoria» (`tasks.memory_off`, migración 9). Pilas lo pasa al proceso (`PILAS_MEMORY=0`) y, si ya corre, lo cambia en vivo (`/pilas-memory off`); en Claude Code con algo de fondo, se apaga cuando eso acaba, y lo dice. Sin memoria: sin cuaderno, sin recuerdo, sin las herramientas de memoria (el modelo ni las ve), sin lecciones para subagentes ni Claude Code, y la retrospectiva no deja nada de esa conversación (ni resumen, ni lecciones, ni calificaciones, ni fricción), sea cual sea el motor. Siempre presente sí aplica: son tus indicaciones, como las instrucciones personalizadas en el chat temporal de ChatGPT [34]. Con Codex, que no recibe ni eso ni las notas, el selector dice «aprende de esta · sin memoria». |
| 13 | Aprender de la fricción | La retrospectiva guarda la fricción de cada conversación (tabla `frictions`, esquema v4) y la pasada diaria lee la de las conversaciones que cambiaron (también las de antes de M7). Cada error de herramienta lleva una firma sin rutas, números ni opciones; el que sale en **3 o más conversaciones** en 30 días va al modelo barato, que propone una lección o nada. Tus correcciones a media tarea (3 o más en un proyecto, en 2 o más conversaciones) también. Son propuestas («el mismo error en 3 conversaciones», con un ejemplo del error) y nunca se repite la misma pregunta. Ahora la fricción guarda qué comando falló (antes solo el error). |

**Medido con tus conversaciones reales** (los últimos 30 días, solo lectura, solo números; la memoria, de una copia):

| | |
|---|---|
| Conversaciones | 24 (sin subagentes) |
| Leyeron algo de fuera | 7: 345 comandos con URL (84 sitios distintos), 6 con `gh`, 8 de la pantalla, 5 de otro MCP |
| `memory_save` | 34, **los 34** después de leer algo de fuera: habrían esperado tu visto bueno; 1 además con un patrón riesgoso |
| Lecciones de la retrospectiva | 18; 10 de conversaciones marcadas |
| Fricción | 76 errores de herramienta y 7 turnos detenidos; 57 firmas distintas, 1 en 3 conversaciones y 1 en 2; 0 correcciones a media tarea |

En vivo (Pi real, GLM-5 Turbo, sobre una copia): `curl https://example.org` y `memory_save` **en el mismo mensaje** → la nota quedó en espera con «leyó example.org» (en el primer intento, sin anotar al pedir la herramienta, entró sin esperar: por eso se anota en `tool_call`). Con `PILAS_MEMORY=0` el modelo contesta que no tiene `memory_save` y el contexto baja de ~5.3 mil a 4.5 mil tokens; con memoria, el prompt no crece (0 tokens). En la Pilas de prueba: las tarjetas dicen qué leyó y «Confiar en…», confiar aprobó la nota que esperaba solo por eso, el menú de la línea del motor la quita, la tarea pasó a «sin memoria» desde el selector y la lección propuesta de la fricción muestra el error.

Decisiones:

- **Por conversación, no por turno.** Lo que entró sigue en el contexto los turnos siguientes; desmarcar al cambiar de turno dejaría pasar justo lo que se quiere frenar.
- **En espera, no prohibido.** Lo que Pilas aprende de la web casi siempre es útil (34 de 34 guardados venían de ahí); que espere un clic es el costo. Para que no se vuelva rutina está «Confiar en…»: tras confiar en tus sitios de siempre, solo esperará lo nuevo.
- **La pantalla y otros MCP cuentan como fuera.** Una página abierta en el navegador se lee igual que con `curl`.
- **Siempre presente no se apaga sin memoria.** No son notas aprendidas: son tus reglas.
- **Fricción desde 3 conversaciones.** Con tus datos, 1 error se repite así; menos que eso es ruido (57 firmas para 76 errores).

Límites (también en AUDITORÍA): es una detección por señales, no una garantía. Un script que baja algo sin que la URL aparezca en el comando, o un repositorio clonado que se lee después, no marcan la conversación (salvo que el archivo traiga la Marca de la Web). Un `curl` que el guardián negó también la marca (de más, no de menos).

Pruebas sin modelo: `engine/scripts/memory-m7-test.ts` (37 comprobaciones, en `npm test`); `guard-test.ts` ahora encadena varios manejadores del mismo evento, como Pi; `db::tests::tarea_sin_memoria` en Rust.

## 22. La misma memoria con cualquier motor (22 dic): Claude Code la recibe, y con mejor puntería

Lo que cambió, en una frase: Claude Code ya recibe la memoria de Pilas igual que GLM (las mismas notas, el mismo cuaderno, las mismas herramientas), y para los dos se busca también con lo último que se contestó.

**Por qué.** Medido el 22 dic: Claude había dejado 119 de las 171 notas y no había recibido ninguna en 161 mensajes; GLM, en 31 de 70. Y conectarlo tal cual habría metido ruido: de 48 notas que habrían entrado, servían unas 11.

### Quién decide y quién entrega

`engine/lib/memory-turn.ts` decide qué sabe quien contesta; cada motor solo lo entrega a su modo.

| Qué | Pi (GLM y los demás) | Claude Code (`engine/workers/claude-rpc.ts`) |
|---|---|---|
| «Siempre presente» y cuaderno | Secciones del prompt | Al final de su prompt (`--append-system-prompt`). Si cambias «Siempre presente» con la conversación abierta, va junto al siguiente mensaje |
| Notas que vienen al caso | Solo en las llamadas de ese turno | Junto a tu mensaje. Claude conserva lo que recibe: cada nota va **una vez**, y otra si cambió o si la conversación se resumió |
| `memory_search`, `memory_save`, `memory_forget` | Herramientas de Pi | Por el servidor MCP de Pilas, con la misma descripción y a la mano (`anthropic/alwaysLoad`) |
| Leyó algo de fuera | `pilas-external` al pedir la herramienta | Igual, en el hook de permisos; también lo que leyó un subagente de Pilas |
| Tarea sin memoria | `PILAS_MEMORY=0`, `/pilas-memory off` | Igual. Además apaga la memoria propia de Claude Code en esa tarea; con memoria, la conserva |
| La Ficha | Widget `pilas:memory` | El mismo. Con el proceso cerrado, las notas del último turno salen de `memory.db` (operación `used`) |

En la conversación guardada tu mensaje queda como lo escribiste; aparte se anota qué notas se usaron (`pilas-recall`), que es lo que califica la retrospectiva.

### Puntería: con qué se busca

Más de la mitad de los mensajes son cortos («sí, hazlo») y no dicen de qué se habla. Ahora se busca con el mensaje y los últimos 700 caracteres de la respuesta anterior (`askWith`); las palabras exactas siguen saliendo solo del mensaje.

Banco: 136 mensajes reales (63 para elegir y 73 para comprobar), con cada par nota–mensaje etiquetado por un modelo (Opus). Son sus etiquetas, no las tuyas.

| | Antes | Ahora |
|---|---|---|
| Con la conversación empezada: de lo que entra, sirve | 29 % (56 de 195) | 50 % (61 de 121) |
| La misma cuenta, eligiendo el corte sin ver la conversación medida | 29 % | 44 % (63 de 142) |
| Primer mensaje de la conversación: de lo que entra, sirve | 24 % (7 de 29) | 28 % (7 de 25) |
| Con las calificaciones de tus retrospectivas (49 pares): «no venía al caso» que entra | 15 % | 0 % |
| Con esas mismas: «ayudó» que entra | 50 % | 39 % |
| Banco sintético (70 notas): la correcta entra / notas de más | 100 % / 1.10 | 96 % / 0.40 |

En las dos últimas parejas «antes» es el corte anterior a M5, que es contra el que compara `memory-test.ts`.

Pisos (`memory-recall.ts`): primer mensaje 0.36; con la conversación empezada 0.48 para lo del proyecto y 0.60 para lo «para todo», que casi nunca venía al caso. Buscar a mano sigue desde 0.32.

Medido y no adoptado: buscar con el título de la tarea o con el mensaje anterior (peor que la última respuesta), 350 caracteres en vez de 700 (peor) o 1,500 (igual), y descontar lo genérica que es cada nota.

### Comprobado

- `engine/scripts/memory-paridad-test.ts`: la extensión de Pi y el trabajador de Claude sobre la misma memoria, con un Claude falso. Notas, texto, cuaderno, herramientas, repetición, reapertura, resumen, contenido de fuera y sin memoria.
- Con tus conversaciones: 62 cortes reales, el mismo mensaje a los dos motores; 62 iguales, 51 con notas, 1.5 por mensaje, 89 ms de mediana (máx. 313).
- En vivo (Opus y GLM-5.4, solo mirar, copia de la memoria): los dos contestaron con las notas sin leer archivos y buscaron con `memory_search`. Claude guardó una nota después de un `curl`, y quedó en espera.
- Costo: el trabajador de Claude arranca igual (328 → 333 ms) y ocupa 17 MB más (165 → 182).

### Decisiones

- **La memoria propia de Claude Code no se apaga.** También la usas fuera de Pilas. GLM la lee desde §23.
- **Después de la primera respuesta, las notas pueden diferir.** Si cada motor contesta distinto, se busca con contextos distintos. La regla es la misma.
- **La línea de fábrica de «Siempre presente» decía Windows en cualquier sistema.** Se corrige al leerla solo si sigue tal cual la escribió Pilas.

Falta: ~~que GLM lea la memoria de Claude Code~~ (§23); ~~que las conversaciones con Claude registren fricción; que la retrospectiva lea completas las conversaciones largas~~ (§24); ~~unir las notas repetidas~~ (§25). Codex sigue sin recibir notas, pero desde el 31 dic deja las mismas marcas que los demás (tarea sin memoria y lo que leyó de fuera), así que la retrospectiva también las respeta con él.

## 23. Lo que Claude Code ya sabe, para todos los motores (22 dic)

Lo que cambió, en una frase: GLM lee la memoria propia de Claude Code de cada carpeta, y los dos recuperan la de los repositorios que se movieron. Pilas solo la lee.

**Por qué.** Claude Code guarda lo que aprende en `~/.claude/projects/<ruta>/memory`: un índice (`MEMORY.md`) y un archivo por nota. Medido el 22 dic: la usó en 11 de 14 conversaciones dentro de Pilas y GLM no la veía. Además la guarda **por ruta**: al mover tres repositorios a otra carpeta, 564 archivos quedaron en rutas que ya no existen, y tampoco Claude los encontraba.

### De dónde sale (`engine/lib/claude-memory.ts`)

| Memoria | GLM y los demás | Claude Code |
|---|---|---|
| La de la carpeta de la tarea | Su índice, en el prompt, con el tope de Claude Code (200 renglones o 25 KB) | Ya la carga solo: no se le repite |
| La de un repositorio que está dentro de la carpeta | Dónde está su índice, hasta 2 notas por mensaje y `memory_search` | Igual |
| La de un repositorio que se movió | Igual | Igual |

- **Se movió** = mismo nombre, y la ruta anterior (de `.claude.json`) ya no existe. Con dos posibles no se adivina: ninguna. Si la ruta de antes es un enlace a la de ahora, cuenta una sola vez. Un worktree usa la de su repositorio principal, como en Claude Code.
- **Lo que entra es la descripción** de la nota, con su repositorio, su fecha y su ruta; quien contesta abre el archivo si le sirve.
- **Contraseñas y llaves:** el archivo que trae una (mismos patrones que al llevar notas, §15) no se busca ni se muestra, y el prompt pide no abrirlo. Los renglones del índice con una llave se quitan. Es una detección por patrones, no una garantía: con permiso de leer, un modelo puede abrir cualquier archivo.
- **Copia de trabajo:** `memory/claude-notes.db` guarda descripciones y vectores. Se puede borrar: se rehace sola. Se relee solo lo que cambió.
- **La Ficha** las muestra con «De Claude Code · repositorio, fecha». No se califican: no son de Pilas. Un clic la abre en Memoria.
- **La sección Memoria**, en «Lo que sabe»: un selector «De Pilas · De Claude Code» (`MemoryClaude.tsx`). El número de cada proyecto suma las dos, y salen también los que solo tienen de Claude Code. Se buscan por palabras y por significado, se filtran por repositorio y se leen completas; no se editan, no se eligen ni se llevan. El archivo que trae una contraseña o una llave solo se cuenta. Las carpetas las pone Rust a partir de tus proyectos: la ventana no puede pedir otra. El mapa sigue siendo solo de lo de Pilas.

### Lo medido

84 mensajes reales de un proyecto y 763 pares etiquetados por Opus (no por ti), con 550 notas posibles:

| Con qué se hace el vector | La primera sirve | Con el corte elegido |
|---|---|---|
| Descripción | 41 de 84 | 0.49 |
| Nombre y descripción | 45 de 84 | 0.49 |
| Descripción y 900 letras del cuerpo | 47 de 84 | 0.60 |

Quedó: 0.62 de piso, 0.06 de ventana, 2 como mucho. Con el código final entran 98 en 56 mensajes; de las 92 etiquetadas sirven 56 (61 %). Eligiendo el corte sin ver la conversación medida, 53 % (108 de 205).

Costo: la primera vez calcula los vectores en segundo plano (558 notas, 61 s); después, 13 ms por revisar cambios y 75 ms por buscar. El prompt de GLM crece entre 600 y 2,400 tokens, según el índice del proyecto.

En vivo (solo mirar, copia de la memoria), con preguntas que solo contesta la memoria de Claude:

| Pregunta | GLM antes | GLM ahora | Claude |
|---|---|---|---|
| Una regla de negocio de un proyecto | Otra regla, que no es la vigente | La vigente, tras abrir 3 notas | La misma |
| Un incidente de un repositorio que se movió | Sin las cifras ni la consecuencia | Las dos cosas, del repositorio que se movió | Las mismas |

### Decisiones

- **Leer en vivo, no importar.** Una copia en la memoria de Pilas se haría vieja: Claude corrige sus notas.
- **Las de la propia carpeta no entran solas con cada mensaje.** Ya va su índice; repetirlas daría a GLM y a Claude cosas distintas.
- **Sin modelo de embeddings no entra ninguna sola:** solo buscándola, por palabras.

Falta: dárselas a los subagentes; un índice más corto para modelos locales con poco contexto.

## 24. Aprende de toda la conversación, con cualquier motor (22 dic)

Lo que fallaba, medido con 26 conversaciones reales:

- **Leía el 24 %.** De cada conversación tomaba 14,000 letras: el inicio y el final. En las largas, entre 6 y 10 %.
- **Con Claude Code y Codex no se anotaba nada de lo que salía mal.** 57 errores de herramienta sin registrar, y tampoco tus correcciones a media tarea.
- **Un repaso que fallaba se perdía.** El error solo iba a la consola, y al abrir Pilas se miraban las 10 conversaciones más nuevas, contando las que ya estaban al día: con diez encima, no volvía a entrar.

### Cómo quedó

- **Se lee completa, por partes** (`retro-core.ts › cuts`): de unas 48,000 letras ya resumidas, que empiezan en un mensaje tuyo. Cada parte lleva el resumen de lo anterior, el final de lo ya leído y las lecciones que ya salieron, para corregirlas si más adelante se desmienten.
- **Nada se repite ni se pierde.** Después de cada parte se guarda lo aprendido y hasta dónde llegó (`upto`). Si se corta, sigue ahí; si la conversación continúa, solo se repasa lo nuevo. Una nota se califica una vez por conversación, y repetir una lección en la misma conversación no la confirma.
- **La fricción es una sola** (`friction.ts`): la anotan igual Pi, Claude Code y Codex. En las conversaciones de antes, los errores se sacan de las herramientas que fallaron. Lo que tú cortas al detener o corregir no cuenta como error.
- **Lo que falla se dice y se reintenta** (`retro_failures`, esquema v5): a los 10 minutos, a la hora y después cada 6 horas. Memoria › Cómo lo aprendió tiene «Sin repasar», con el motivo y un botón; la Ficha también lo dice.
- **Al abrir y cada 10 minutos** se buscan las terminadas de los últimos 30 días sin repasar. Una de antes de este cambio cuenta como pendiente: si era corta solo se marca; si era larga, se lee completa.

### Lo medido

| | Antes | Ahora |
|---|---|---|
| Texto leído de las conversaciones que se repasan | 24 % | 100 % |
| Lecciones de las 20 conversaciones repasadas | 37 | 84 |
| Tropiezos registrados (errores, correcciones, turnos detenidos) | 61, ninguno con Claude Code | 118, 57 con Claude Code |
| Repasos pendientes o a medias | 1 perdido, 12 a medias | 0 |

- Ponerse al día con las 26 tardó unos 5 minutos y medio, una sola vez, con GLM-5-turbo. Cada parte, de 5 a 26 segundos.
- Tamaño de la parte: con 24,000 letras salieron 66 lecciones de las cuatro más largas, varias ya superadas más adelante en la misma conversación; con 48,000, 31. Con la instrucción de no guardar lo que caduca, 33 y mejores.

### Límites

- Las lecciones las escribe un modelo barato: en esas cuatro, una dio por vigente un error que la misma conversación ya había arreglado. Se corrige sola si otra conversación la desmiente, o a mano.
- ~~Los pares de notas parecidas (≥ 0.80) suben de 10 a 15: falta unirlas.~~ Hecho en §25.
- Si solo hay cuenta de Claude Code, no hay modelo para repasar: queda en «Sin repasar» y lo dice.

## 25. Sin repetidas y cada nota en su lugar (22 dic)

Lo que fallaba, medido en 158 notas:

- **Parecerse no es repetirse.** De 14 pares con parecido de 0.80 o más, unos decían lo mismo, en otros una nota corregía a la otra y en otros enseñaban cosas distintas. La propuesta de unir los trataba igual, y con el modelo barato juntaba notas distintas.
- **Nacían repetidas.** 11 de los 14 pares salieron de la misma conversación.
- **«Para todo» era un cajón.** De 33 notas generales, 12 eran de un proyecto, de un solo motor o datos de un día. «Usa Monitor en vez de sleep» es de Claude Code, y también le llegaba a GLM.

### Cómo quedó

- **Al nacer** (`retro-core.ts › saveLesson`): si una lección se parece a otra desde 0.80, se decide ahí mismo si es la misma, si la corrige o si es distinta.
- **Corregir no daña.** Si la versión nueva pierde tres nombres o más (rutas, comandos, variables), se decide con las dos a la vista. Si la conversación leyó algo de fuera, la corrección espera aparte y la de antes se sigue usando. Lo que enseñaste tú o fijaste no se toca.
- **Cuidado diario** (`memory-tidy.ts`): mira juntas las que se parecen desde 0.75, por familias, con la prueba que sostuvo a cada una. Si se contradicen gana la que su prueba respalda, no la más nueva. Lo que ya se vio distinto no se vuelve a preguntar mientras no cambie su texto.
- **Las «para todo» se revisan una vez** y se propone moverlas: a su proyecto, a un solo motor o a la Papelera. El motor es una etiqueta que ves y puedes quitar (`solo-claude-code`, `solo-pi`); la nota ya no le llega al otro.
- **Decide de qué trata, no dónde se dijo** (25 dic): cómo te gusta trabajar es «para todo» aunque lo hayas dicho dentro de un proyecto; una regla sobre su app, sus datos o su equipo es de ese proyecto. Lo dicen igual `memory_save` y el repaso, que además la escribe sin los nombres del proyecto.
- **Lo de un proyecto no se toca desde otro** (25 dic): `memory_forget` y `replaces` no aceptan el id de una nota ajena.
- **Nombres que se pierden al unir** (`lostIn`): se le pide al modelo una vuelta más con lo que faltó; lo que siga fuera se dice en la tarjeta («Ya no menciona: …»).
- **Decide el modelo principal**, no el barato. Son pocas preguntas.
- **En la ventana:** Por revisar › Pilas propone junta todo; mover va en una lista corta y «Aplicar los N» lo hace de una vez, con deshacer. Una lección nueva o algo para Siempre presente se decide de uno en uno.

Sigue en pie «proponer, no aplicar» (§20): lo que ya sabías solo cambia de texto o de lugar contigo. La excepción es la de antes: el repaso puede corregir una lección que él mismo escribió, y queda en su historia.

### Lo medido

Sobre una copia, con el repaso completo de §24 ya hecho y GLM-5.4 decidiendo:

| | Sin esto | Ahora |
|---|---|---|
| Pares repetidos sin revisar (≥ 0.80, en uso) | 23 | 0 |
| …y hasta 0.75 | — | 0 (5 se parecen y enseñan cosas distintas) |
| Notas en uso | 183 | 154 |
| Notas «para todo» que le llegan a cada motor | 38 | 26 a GLM, 24 a Claude Code |

- Ponerse al día: 25 preguntas y 1 min 41 s, una sola vez. Las siguientes pasadas, de 0 a 6.
- Con lo de nacer sin repetir, el mismo repaso deja 8 pares por proponer en vez de 23.
- Deshacer las 25 de una vez dejó las 41 notas que habían cambiado exactamente como estaban.
- Entre 0.75 y 0.80 había contradicciones: «lo sirve A» y, más nueva, «ya no depende de A». Desde 0.80 no se veían.

### Límites

- Decide un modelo: en 27 propuestas leídas una por una, una estaba mal (un proyecto que no veía en su lista; corregido). Por eso se propone y se puede deshacer.
- Una nota que espera tu visto bueno no entra a las familias hasta que la apruebas.
- `solo-pi` vale para todos los modelos que corren en Pi (GLM y los demás), no solo para uno.

## Fuentes

1. GitHub Blog, «Building an agentic memory system for GitHub Copilot»: https://github.blog/ai-and-ml/github-copilot/building-an-agentic-memory-system-for-github-copilot/
2. GitHub Docs, «About GitHub Copilot Memory»: https://docs.github.com/en/copilot/concepts/prompting-and-context/copilot-memory
3. Claude Code Docs, «How Claude remembers your project»: https://code.claude.com/docs/en/memory
4. OpenAI Help Center, «Memory in ChatGPT»: https://help.openai.com/en/articles/8590148-memory-in-chatgpt
5. Letta Docs, «Memory & dreaming»: https://docs.letta.com/configuration/memory
6. Anthropic, «Contextual retrieval in AI systems»: https://www.anthropic.com/research/contextual-retrieval
7. VS Code, «Use memory with agents in VS Code»: https://code.visualstudio.com/docs/agents/run/memory
8. «Agentic Context Engineering: Evolving Contexts for Self-Improving Language Models» (2025): https://arxiv.org/abs/2510.04618
9. «ReasoningBank: Scaling Agent Self-Evolving with Reasoning Memory» (2025): https://arxiv.org/abs/2509.25140
10. «Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory» (2025): https://arxiv.org/abs/2504.19413
11. «A-MEM: Agentic Memory for LLM Agents» (2025): https://arxiv.org/abs/2502.12110
12. «LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory» (2024): https://arxiv.org/abs/2410.10813
13. «Zep: A Temporal Knowledge Graph Architecture for Agent Memory» (2025): https://arxiv.org/abs/2501.13956
14. «Sleep-time Compute: Beyond Inference Scaling at Test-time» (2025): https://arxiv.org/abs/2504.13171
15. «Generative Agents: Interactive Simulacra of Human Behavior» (2023): https://arxiv.org/abs/2304.03442
16. «Lessons Outlive Their Failures: A Case Study of Rules for AI Coding Agents» (2026): https://arxiv.org/abs/2610.32578
17. «When Instruction Files Go Stale: Documentation Debt and Hidden Cost in Coding Agents» (2026): https://arxiv.org/abs/2611.09802
18. «From Untrusted Input to Trusted Memory: A Systematic Study of Memory Poisoning Attacks in LLM Agents» (2026): https://arxiv.org/abs/2606.04329

19. modelcontextprotocol/servers, «Knowledge Graph Memory Server»: https://github.com/modelcontextprotocol/servers/tree/main/src/memory
20. Claude Help Center, «Import and export your memory from Claude»: https://support.claude.com/en/articles/12123587-import-and-export-your-memory-from-claude
21. Letta, «Agent File (.af)»: https://github.com/letta-ai/agent-file
22. Mem0, «CLI for Terminal Memory Management» (`mem0 import`): https://docs.mem0.ai/platform/cli
23. AGENTS.md: https://agents.md/
24. Cline Blog, «Memory Bank: How to Make Cline an AI Agent That Never Forgets»: https://cline.bot/blog/memory-bank-how-to-make-cline-an-ai-agent-that-never-forgets
25. Obsidian Help, «Graph view»: https://obsidian.md/help/plugins/graph
26. «Knowledge Graphs in Practice: Characterizing their Users, Challenges, and Visualization Opportunities» (2023): https://arxiv.org/abs/2304.01311
27. InfraNodus, «Content Gap Analysis»: https://infranodus.com/docs/content-gap-analysis
28. Jasper Help Center, «Jasper IQ»: https://help.jasper.ai/hc/en-us/articles/18618654325787-Jasper-IQ
29. OWASP GenAI Security Project, «ASI06: Memory & Context Poisoning»: https://genai.owasp.org/agentic-applications-2026/asi06-memory-context-poisoning/
30. gitleaks, configuración por omisión: https://github.com/gitleaks/gitleaks/blob/master/config/gitleaks.toml
31. «Securing AI Agents with Information-Flow Control» (FIDES, Microsoft Research, 2025): https://arxiv.org/abs/2505.23643
32. «Defeating Prompt Injections by Design» (CaMeL, 2025): https://arxiv.org/abs/2503.18813
33. Microsoft, «[MS-FSCC] Zone.Identifier Stream Name» (la Marca de la Web): https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-fscc/6e3f7352-d11c-4d76-8c39-2516a9df36e8
34. OpenAI Help Center, «Temporary chat in ChatGPT»: https://help.openai.com/en/articles/8914046-temporary-chat-faq

También consultados: la documentación de la herramienta de memoria de la API de Claude (https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool) y «A Survey of Agent Memory in the Second Half» (https://arxiv.org/abs/2602.06052).
