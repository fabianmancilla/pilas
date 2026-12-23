# Skills

Un skill es un procedimiento que Pilas sigue paso a paso: qué hacer, con qué tener cuidado y cómo comprobarlo. La memoria guarda lo que Pilas **sabe**; los skills, lo que **sabe hacer** (UX-MEMORIA §4).

Se hace por pasos, cada uno medido antes y después:

1. **Claude Code recibe los mismos skills que los demás motores.** Hecho el 23 dic 2026 (§1).
2. **Crear y mejorar sin dañar, con un solo lugar para revisar los borradores.** Hecho el 23 dic 2026 (§2).
3. Que se carguen solo cuando tocan.
4. Que mejoren con el uso y se proponga retirar los que no sirven.
5. Los básicos.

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
- **El modelo no edita un `SKILL.md` a mano**: se le dice que use `skill_manage`. Sus otros archivos sí, con respaldo antes.
- **Respaldos**: antes de cada cambio. Los de más de 90 días se borran, salvo los 5 últimos de cada skill.

### Medido

Con las 14 ideas que habían dejado los repasos, sobre una copia: 11 borradores listos para decidir (10 nuevos y 1 mejora de un solo cambio) y 3 que no se propusieron, dos por ser de una sola vez y una porque su descripción pasaba del límite de entonces, 220 letras. El límite subió a 300: una descripción que dice cuándo sí, qué hace y cuándo no, no cabía.

### Límites

- La calidad de lo propuesto se revisó leyendo, no con un banco.
- Lo que se escribe viaja al modelo principal, igual que la conversación. Nunca usa uno local.
- `skill_manage` dentro de una conversación sigue cambiando el skill en el momento (con respaldo): ahí el que decide está presente.

Pruebas: `node engine/scripts/skills-test.ts` y `node engine/scripts/skills-borradores-test.ts` (modelo falso que a propósito vacía un skill, inventa texto o no contesta).
