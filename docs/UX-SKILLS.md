# Skills

Un skill es un procedimiento que Pilas sigue paso a paso: qué hacer, con qué tener cuidado y cómo comprobarlo. La memoria guarda lo que Pilas **sabe**; los skills, lo que **sabe hacer** (UX-MEMORIA §4).

Se hace por pasos, cada uno medido antes y después:

1. **Claude Code recibe los mismos skills que los demás motores.** Hecho el 23 dic 2026 (§1).
2. Crear y mejorar sin dañar, con un solo lugar para revisar los borradores.
3. Que se carguen solo cuando tocan.
4. Que mejoren con el uso y se proponga retirar los que no sirven.
5. Los básicos.

## 1. Los mismos skills, con cualquier motor (23 dic)

Lo que había, medido en 26 conversaciones: Claude Code dio 7 de cada 10 respuestas y no recibía ningún skill. Pi recibía los generales y los que trae Pilas, pero **tampoco los de un proyecto**: solo carga `.pi/skills` si la carpeta está marcada como de confianza, y Pilas no la marca, porque con eso también correría las extensiones y ajustes que trajera el repositorio.

### Cómo quedó

- **Una sola lista** (`engine/lib/skills-turn.ts › skillSet`): los generales, los de Pilas y los del proyecto, se abra la tarea en su raíz o en una carpeta de adentro. Si dos se llaman igual, vale el primero.
- **Pi**: `extensions/skills.ts` le da la carpeta del proyecto al arrancar (`resources_discover`), sin marcarla de confianza.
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
