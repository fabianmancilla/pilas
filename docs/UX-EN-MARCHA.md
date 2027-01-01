# «En marcha»: lo que corre de fondo, siempre a la mano

Origen (21-dic-2026): dos veces un subagente se trabó y la única salida fue cerrar Pilas entera, porque no había dónde encontrarlo, ver qué hacía ni detenerlo.

## Qué ve el usuario

- **Bandeja** sobre la caja de escribir (`RunningTray`): subagentes y comandos de fondo de esa tarea. No depende del mensaje que los lanzó, así que sigue ahí aunque la conversación avance. Plegada dice cuántos hay y, si alguien calla, quién y desde cuándo.
- **Todas las tareas** (`RunningPanel`): se abre en el pie del menú («2 de 4 tareas») desde cualquier pantalla. El pie dice «1 sin novedad» si hay alguien callado.
- **Ficha › Corriendo ahora**: los mismos renglones (`RunningList`), con su «Detener».
- Cada renglón: estado, qué hace ahora, modelo, tiempo y «Detener» siempre visible. Al abrirlo, sus últimos pasos (subagente) o sus últimas líneas (comando).

Estados (`src/work/running.ts`, iguales para Claude Code y GLM): **sin novedad** (subagente que lleva 3 min sin señales), **trabajando**, **en cola** (espera lugar) y **ya no corre**.

- Un comando nunca se marca como callado: un servidor puede pasar horas sin escribir y estar bien.
- Un subagente de una tarea que espera tu respuesta tampoco: calla por ti.
- A los 10 min callado llega un aviso del sistema (`Pool::watch_quiet`). **No se detiene solo**: medido en uso real, los sanos han callado hasta 10 min.
- Con el cursor encima, ninguna fila cambia de lugar ni desaparece (`steadyOrder`), para que «Detener» no se mueva justo cuando lo ibas a pulsar.

## Cuántos a la vez

- **10 subagentes GLM por conversación**, los lance GLM o Claude (`subagentSlots`, `engine/lib/pi-subagent.ts`: el `maxConcurrent` de `subagents.json`). Los demás esperan en cola sin abrir proceso, entran por orden de llegada y también se pueden detener. Los propios de Claude Code llevan su propio tope.
- **Las llamadas a z.ai se ajustan solas** (`Auto`, `src-tauri/src/broker.rs`): empieza en 5 por modelo, sube mientras haya fila y z.ai acepte, y baja con cada rechazo por ritmo (códigos 1302, 1303 y 1305; el 1308 es plan agotado y no cuenta). Tras un rechazo espera 30 s y sube de a poco. Un número fijo en Ajustes › Modelos manda. Medido el 21-dic-2026 con 14 subagentes de GLM-5.4: 5 → 8 → 6 llamadas a la vez, 3 rechazos y los 14 terminaron.

## Detener y Forzar

- **Detener** (`background_stop`) no se cree la respuesta del motor: confirma con la foto que dejó de correr. Pi contesta «bien» aunque el subagente siga.
- Si en 8 s sigue vivo, el renglón ofrece **Forzar** (`run_force`): cierra solo el proceso de esa tarea, con lo que lanzó. La conversación se conserva y el siguiente mensaje la retoma. Lo que estaba vivo queda «detenido» en la conversación (`/pilas-forzar`, 3 s de gracia).
- **Detener la tarea** también detiene a sus subagentes en Pi: abortar no los tocaba. Desde aquí se queda detenida, y lo que no alcanzó a leer regresa a su caja; en la conversación, Detener sigue con eso (UX-CONVERSACION §16).

## Cómo llega el dato

`engine/lib/activity.ts` lee el final del archivo de cada subagente o comando (solo si cambió) y da `lastAt`, `now` y `tail`. `pilas-bridge.ts` (GLM) y `claude-rpc.ts` (Claude) lo publican con la misma forma en `pilas:subagents`. Rust guarda la lista por ejecución (`Tracker::items`) y emite `BackgroundChanged` de **todas** las tareas, no solo de la abierta.

Una foto igual a la anterior no cuenta como señal de vida (`Tracker::moved`): el puente la repite cada segundo aunque el subagente esté trabado.

## Pruebas

- `node scripts/ui/en-marcha-test.ts`: estados, orden, textos y lectura de archivos.
- `cargo test --lib -- --ignored en_marcha --test-threads=1`: un subagente trabado a propósito en Claude Code (no contesta `stop_task`) y en GLM (su modelo se cuelga).

## Pendiente

- Si z.ai rechaza una llamada de un subagente GLM, el cupo sí se entera y baja, pero su renglón no dice el motivo mientras reintenta.
- «Corregir» no existe para los subagentes de Claude.
