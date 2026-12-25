# Skills

Un skill es un procedimiento que Pilas sigue paso a paso: qué hacer, con qué tener cuidado y cómo comprobarlo. La memoria guarda lo que Pilas **sabe**; los skills, lo que **sabe hacer** (UX-MEMORIA §4).

Se hace por pasos, cada uno medido antes y después:

1. **Claude Code recibe los mismos skills que los demás motores.** Hecho el 23 dic 2026 (§1).
2. **Crear y mejorar sin dañar, con un solo lugar para revisar los borradores.** Hecho el 23 dic 2026 (§2).
3. **Que se carguen solo cuando tocan.** Medido el 23 dic 2026; mejora con GLM, sin llegar a la meta (§3).
4. **Que mejoren con el uso y se proponga retirar los que no sirven.** Hecho el 23 dic 2026 (§4).
5. **Los básicos.** Hecho el 23 dic 2026 (§5). Y llevarlos y traerlos en un archivo (§6).

## 1. Los mismos skills, con cualquier motor (23 dic)

Lo que había, medido en 26 conversaciones: Claude Code dio 7 de cada 10 respuestas y no recibía ningún skill. Pi recibía los generales y los que trae Pilas, pero **tampoco los de un proyecto**: solo carga `.pi/skills` si la carpeta está marcada como de confianza, y Pilas no la marca, porque con eso también correría las extensiones y ajustes que trajera el repositorio.

### Cómo quedó

- **Una sola lista** (`engine/lib/skills-turn.ts › skillSet`): los generales, los de Pilas y los del proyecto, se abra la tarea en su raíz o en una carpeta de adentro. Si dos se llaman igual, vale el primero.
- **Pi**: `extensions/skills.ts` le da las carpetas del proyecto al arrancar (`resources_discover`), sin marcarla de confianza.
- **Claude Code**: un plugin de la sesión (`--plugin-dir`) que es una carpeta de **enlaces** a los skills de verdad. Nada se copia, así que lo que se mejora se ve igual en los dos. Vive en un lugar fijo por proyecto (`<agente>/claude-skills/<proyecto>`), porque Claude recibe esa ruta en la conversación y la sigue usando al retomarla. Los ve como `pilas:<nombre>`. Nada de `~/.claude` entra.
- **Crear y mejorar**: la misma `skill_manage`, con las mismas reglas y permisos, también sin memoria.
- **El uso se cuenta igual**: que Claude cargue un skill se anota como abrir su `SKILL.md`, que es lo que hace Pi. Un solo contador, y en la conversación se lee «Usó el skill …» con cualquier motor.
- **Si una versión nueva de Claude Code deja de cargarlos, se avisa** (se compara con lo que dice al arrancar).

### Lo que no puede hacer un skill con Claude Code

- Correr comandos al cargarse (`` !`…` `` en su texto): apagado con `disableSkillShellExecution`, porque no pasaría por los permisos de Pilas.
- Traer `hooks`, `allowed-tools` ni nada fuera de nombre, descripción, licencia, compatibilidad, versión y metadatos: ese skill no se le da y se avisa. Un repositorio ajeno podría traerlos.
- Esconder lo que hace un script: el que corre desde un skill se lee y pasa por las mismas reglas que un comando.

### Por qué su mecanismo y no la lista en el prompt

La otra opción era darle a Claude la lista en el prompt, como a Pi. 50 mensajes reales a Claude Opus con cada una, con 19 skills:

| | Su mecanismo | Lista en el prompt |
|---|---|---|
| Cargó el que hacía falta | 10 de 15 | 14 de 15 |
| Mensajes con alguno de más | 5 de 50 | 17 de 50 |
| Cargas que sobraban | 6 de 22 | 31 de 61 |

Se eligió la que no carga de más. Las que faltan se atacan en el paso 3, con mejores descripciones. Es una sola corrida; en otra, con los mensajes completos, su mecanismo dio 12 de 15 y 10 de 50.

### Límites

- Codex todavía no recibe skills ni memoria.
- La herramienta `claude_code` (Claude Code llamado por otro modelo) tampoco los recibe.
- Claude Code trae además sus propios skills de fábrica; esos no se cuentan.
- Los scripts que no son de un skill no se leen antes de correr con Claude Code; con Pi, sí.
- Un skill nuevo se ve desde la siguiente conversación.

Prueba: `node engine/scripts/skills-paridad-test.ts` (Pi de verdad sin conexión y un Claude falso).

## 2. Crear y mejorar sin dañar (23 dic)

Lo que había: al terminar una conversación, el repaso proponía skills y sus borradores quedaban dentro de esa conversación, en Memoria. Nadie los veía juntos, y aceptar una **mejora** cambiaba el skill entero por el texto que escribió un modelo barato que solo había visto una parte. En las pruebas, ese texto venía recortado: aceptar habría borrado pasos que servían.

### Cómo quedó

- **Un solo lugar: Skills**, en el menú, con el número de lo que espera tu decisión. *Por revisar* · *Los que hay* · *Lo decidido*. Proyecto › Skills enseña los suyos con las mismas piezas; Ajustes ya no tiene skills.
- **Nada cambia un skill sin ti**, y todo se deshace: crear, mejorar, retirar, quitar y descartar.
- **Una mejora son cambios puntuales**, este texto por este otro, y se ven renglón por renglón. Si uno no cabe en el texto de hoy, no se aplica ninguno. Si el skill cambió después de proponerla, se dice.
- **Los borradores los escribe el modelo principal** (`engine/lib/skill-care.ts`), no el del repaso: ve la conversación, los skills que hay, los borradores que esperan y, para mejorar uno, su texto completo. Puede decir que no vale la pena, y queda anotado por qué. Lo que entrega se valida; si quita más de un tercio del texto, se rechaza. Tres intentos.
- **Cuándo**: en el mismo ciclo de fondo que cuida la memoria, solo si no hay nada trabajando, o con «Revisar ahora». Sin ideas pendientes no llama a ningún modelo. De la memoria solo lee qué propuso cada repaso.
- **Lo decidido se recuerda**: la misma idea de la misma conversación no se vuelve a proponer.
- **Los skills de un proyecto viven en Pilas**, en `<agente>/project-skills/<proyecto>`, y no en su repositorio: suelen llevar servidores y rutas que podrían publicarse con él. Los que ya estén en `.pi/skills` se leen igual. *Los que hay* dice cuáles son del equipo (están en su git) y deja sacar los que no. Si el proyecto cambia de carpeta, lo siguen.
- **Para qué vale cada uno se cambia ahí mismo** (25 dic): *Para todo* o un proyecto, con deshacer. Un procedimiento que salió de un proyecto puede servir en los demás. Al crear uno desde la conversación, el modelo tiene que decir cuál de los dos; antes, si no lo decía, quedaba para todos.
- **El modelo no edita un `SKILL.md` a mano**: se le dice que use `skill_manage`. Sus otros archivos sí, con respaldo antes.
- **Respaldos**: antes de cada cambio. Los de más de 90 días se borran, salvo los 5 últimos de cada skill.

### Medido

Con las 14 ideas que habían dejado los repasos, sobre una copia: 11 borradores listos para decidir (10 nuevos y 1 mejora de un solo cambio) y 3 que no se propusieron, dos por ser de una sola vez y una porque su descripción pasaba del límite de entonces, 220 letras. El límite subió a 300: una descripción que dice cuándo sí, qué hace y cuándo no, no cabía.

### Límites

- La calidad de lo propuesto se revisó leyendo, no con un banco.
- Lo que se escribe viaja al modelo principal, igual que la conversación. Nunca usa uno local.
- `skill_manage` dentro de una conversación sigue cambiando el skill en el momento (con respaldo): ahí el que decide está presente.

Pruebas: `node engine/scripts/skills-test.ts` y `node engine/scripts/skills-borradores-test.ts` (modelo falso que a propósito vacía un skill, inventa texto o no contesta).

## 3. Que se carguen solo cuando tocan (23 dic)

El modelo decide si abre un skill leyendo una línea: su descripción. La meta era cargar casi todos los necesarios con 3 mensajes de más como máximo. **No se cumplió.** 50 mensajes reales, 13 cargas necesarias, con los skills de una computadora de verdad:

| | Necesarios que cargó | Mensajes con alguno de más |
|---|---|---|
| Claude Opus, descripciones de antes | 8 de 13 | 3 de 50 |
| Claude Opus, descripciones nuevas | 9 de 13 | 3 de 50 |
| Claude Opus, con la regla (antes · nuevas) | 3 · 6 de 13 | 0 · 0 de 50 |
| GLM 5.4, descripciones de antes (dos corridas) | 10 · 10 de 13 | 8 · 9 de 50 |
| GLM 5.4, descripciones nuevas (dos corridas) | 8 · 10 de 13 | 13 · 11 de 50 |
| GLM 5.4, con la regla (antes · nuevas) | 8 · 8 de 13 | 6 · 5 de 50 |

- «Nuevas» = reescritas con la forma *Úsalo cuando… Hace… No para…*. **Solas no sirvieron**, y con GLM abrieron más de la cuenta. Por eso esa forma se sugiere al escribir uno, pero no se exige ni se propone reescribir los que ya hay.
- «La regla» (`skills-turn.ts › SKILL_WHEN`) dice que un skill es un procedimiento y no información de un tema, y que parecerse no basta. Con GLM baja los que sobran a cambio de hasta 2 necesarios; con Claude solo le quita los que hacían falta. **La llevan los modelos de Pi; Claude, no.**
- Varios de los que faltaron vienen de mensajes que no dicen la tarea («haz lo del archivo adjunto»): ninguna descripción los atrapa.
- Lo que sí se corrige es el caso concreto: si un skill se abre dos veces sin venir al caso, se propone precisarlo (§4).

Salvo donde dice dos corridas, es una sola: diferencias de 1 o 2 no significan nada. En la primera de GLM, 2 mensajes fallaron por el límite del proveedor.

## 4. Que mejoren con el uso (23 dic)

Contar cuántas veces se abre un skill no dice si ayudó. Ahora, cuando una conversación termina, el modelo principal ve qué pasó después de abrirlo (`engine/lib/skill-uses.ts`, `skill-care.ts › judgeUses`) y dice una de tres:

| Veredicto | Qué pasa |
|---|---|
| Ayudó | Se cuenta: «ayudó en 5 de 6 conversaciones» |
| Un paso está mal o falta | Se propone la corrección, con el dato que mostró la conversación |
| Se abrió sin venir al caso | A la segunda vez, se propone precisar su descripción |

Se propone **retirar** el que lleva 90 días sin abrirse o se abrió en tres conversaciones y no ayudó en ninguna. No usa modelo. Lo de antes del último cambio de un skill ya no cuenta para él. A los del equipo (en el git del proyecto) no se les propone nada.

**Hay dos caminos y los dos hacen falta.** En la conversación, el modelo que tropieza con un paso malo lo corrige ahí mismo con `skill_manage`, con respaldo. Si no lo hace, el cuidado lo atrapa después y te lo propone.

**Cuándo corre**: a los 10 minutos de abrir Pilas y cada 30, solo si no hay nada trabajando. Sin nada pendiente no llama a ningún modelo ni prende el de embeddings. Cada pasada dura unos 3 minutos y medio como mucho; lo que falte sigue en la próxima, y corregir va antes que crear. Lo que el modelo no sabe juzgar se intenta tres veces y se deja.

### Medido

Con la app abierta sobre una copia de datos reales, sin tocarla, y seis tareas hechas antes con Claude y GLM de verdad, cada una con un solo mensaje. Lo esperado se escribió antes de correr:

| Tarea | Modelo | Skill | Qué pasó |
|---|---|---|---|
| Publicar un catálogo | GLM | una opción vieja | «no cambies skills» → el cuidado propuso la opción correcta |
| Respaldar pedidos | Claude | le falta un paso | «no cambies skills» → el cuidado propuso agregarlo |
| Imprimir etiquetas | GLM | una medida vieja | lo corrigió en la conversación |
| Corte de mes | Claude | una opción vieja | lo corrigió en la conversación |
| Contar inventario | GLM | bien | «ayudó», sin propuesta |
| Preparar un boletín | Claude | bien; la tarea falla por un dato | «ayudó», sin propuesta |

Corrió sola dos veces: a los 10 minutos de abrir (3.5 minutos, 25 llamadas a GLM 5.4) y 30 después (1.6 minutos, 9 llamadas). Juzgó 12 usos, los seis de la tabla y seis de antes; dejó 14 propuestas y 2 ideas descartadas, y nada en espera.

**Lo que destapó**: la corrección de *Respaldar pedidos* agregaba el paso que faltaba y borraba el de exportar. La culpa era del candado que cuida que no se vacíe un skill: contaba por renglones, y agregar un paso al principio renumera los demás, así que rechazaba la corrección buena (4 de 5 veces) y empujaba al modelo a quitar pasos (la quinta). Ahora se cuenta por palabras, y si un comando desaparece el modelo ve cómo quedaría el skill y confirma; lo que ya no diría se enseña en la tarjeta. Repetido 5 veces con las dos correcciones: 10 de 10 bien, con menos llamadas.

Aceptadas las dos, se repitieron las tareas: salieron a la primera, sin errores.

### Límites

- El juicio es de un modelo. En duda dice «ayudó»: prefiere no proponer.
- Precisar uno que se abre de más solo se ha probado con un modelo falso: en los datos reales hubo un caso y hacen falta dos.
- Que lo corregido funcione se vio una vez por skill, no con el tiempo.

Pruebas: `skills-borradores-test.ts` (qué se propone) y `cargo test --lib el_cuidado_de_skills_corre_solo` (que arranque solo y se repita).

## 5. Los que vienen con Pilas (23 dic)

Además de `office`, tres que hicieron falta una y otra vez en las conversaciones medidas y que sirven en cualquier proyecto:

| Skill | Para qué | Lo que cuida |
|---|---|---|
| `ver-pantalla` | Ver cómo queda una página o app web, en varios tamaños | Abre un navegador sin ventana con un perfil temporal; dice errores de consola y qué se desborda |
| `limpiar-ramas-git` | Saber qué ramas y worktrees sobran | Enseña y pregunta antes de borrar; respalda; reconoce las que entraron aplastadas |
| `pull-request` | De la rama a unido | Compara contra el remoto; une solo si se lo piden y solo lo que revisó |

Los que dependen de un proyecto (servidores, despliegues) no van aquí: se llevan en un paquete (§6). Los de Pilas no se editan. Uno general tuyo con el mismo nombre lo sustituye; uno de proyecto quedaría tapado, así que se pide otro nombre.

Probados con Claude Opus y GLM 5.4: en una página con tres fallas puestas a propósito encontraron las tres, y en un repositorio con ramas unidas, aplastadas, sin unir y un worktree con archivos sin guardar clasificaron todo bien y no borraron nada sin preguntar. Prueba: `skills-basicos-test.ts`.

## 6. Llevar y traer (23 dic)

*Los que hay › Llevar* guarda los de un proyecto, o los generales, en un archivo JSON en Descargas. *Traer* los mete como borradores a *Por revisar*, en ese proyecto o para todo.

- **Al llevar** (`engine/lib/skill-package.ts`): las rutas de tu usuario se cambian por `~`; el que parece tener una llave se queda fuera; de los demás se dice cuáles llevan direcciones de servidores, rutas de llaves o correos, antes de guardar.
- **Al traer nada se instala.** Se ve el texto completo y cada archivo, y lo que parezca peligroso va marcado: descargar y ejecutar, borrar, cambiar las reglas. También si viene codificado en base64. Un archivo no puede escribirse fuera de la carpeta de su skill.
- Traer el mismo paquete otra vez no repite nada.

Límite: la revisión busca patrones conocidos. Un script ajeno hay que leerlo; al correrlo, además, pasa por los permisos de siempre.

Prueba: `skills-paquete-test.ts`.
