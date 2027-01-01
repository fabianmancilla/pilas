# Codex CLI como quien hace la tarea

Camino (b) de la fila C5 de `docs/PLAN-MACOS.md`. Vale para Windows y macOS. El modelo a imitar es Claude Code
(`docs/UX-EQUIPO.md`, fase 4).

## Cómo quedó

- En «quién lo hace» aparece el grupo **Codex (en su sandbox)** si el CLI `codex` está instalado:
  `codex-cli/predeterminado` (el modelo que Codex elija) y los modelos que su catálogo marca como visibles
  (`codex debug models`, `visibility: list`). En Equipo › Modelos tienen interruptor, guardado aparte en
  `pilasCodexModels`, igual que `pilasClaudeModels`. No es `openai-codex/…`, que son los modelos de ChatGPT
  dentro de Pi (camino a).
- El valor `codex-cli/<modelo>` hace que Rust lance `engine/workers/codex-rpc.ts` en lugar de Pi
  (`worker.rs` › `Worker::Codex`, `pool.rs`). Ese trabajador habla el mismo RPC que Pi.
- Por dentro corre `codex exec --json` con **un proceso por mensaje**. El primero abre un hilo y los
  siguientes lo retoman con `codex exec resume <hilo>`. El hilo se guarda en una entrada `custom`
  (`pilas-codex`) del archivo de sesión, que tiene el formato de Pi. El mensaje va por stdin.
- **Lo que escribes mientras trabaja** espera en una fila y entra a la conversación cuando le toca su
  proceso. Habla como Pi: `queue_update` dice qué falta por leer y `clear_queue` lo devuelve.
- **Detener**: se mata el árbol (`engine/lib/process-tree.ts`). En Windows con `taskkill /T /F`. En Unix,
  Codex va en su propio grupo de procesos: se le manda SIGTERM, a él y a lo que lanzó, y SIGKILL a los 2 s
  a lo que quede. Si Pilas suelta al trabajador, lo mata el vigía de ese mismo archivo. «Detener» contesta
  cuando el turno ya cerró (si no cierra, a los 5 s se da por cerrado); lo que no leyó sigue en la fila.
- **Corregir**: se detiene y se retoma el hilo con el mensaje nuevo, antes que la fila.
- **Lo que no le llegó** (lo detuviste o corregiste antes de `thread.started`, o no arrancó) va delante de
  lo siguiente que le mandes, también si la conversación la retoma otro proceso: la entrada `pilas-unread`
  dice cuántos de tus últimos mensajes son (`engine/lib/relay.ts`, igual con Claude Code).
- **Uso**: `turn.completed.usage` trae el total acumulado del hilo, así que cada turno suma solo la
  diferencia. El costo es 0, porque Codex no informa cuánto costó; `billing.rs` no lo cuenta como pago
  por uso.
- `codex_status` (comando de Tauri, `src-tauri/src/codex.rs`) devuelve `{installed, path, version,
  loggedIn, login: "chatgpt" | "api-key"}` usando `codex --version` y `codex login status`. Es para el
  asistente de primera vez (C1). Nunca lee `~/.codex/auth.json`.
- Búsqueda del binario: `PILAS_CODEX_BIN`, el PATH y luego, en Windows, `codex.exe` / `codex.cmd`
  (también en `%APPDATA%\npm`). En Unix, `codex` en el PATH, `~/.local/bin`, `~/.npm-global/bin`,
  `/opt/homebrew/bin` y `/usr/local/bin`. El `codex.cmd` de npm no pasa por cmd.exe: se corre su
  `bin/codex.js` con Node, y así los argumentos con comillas llegan intactos.

## Permisos: modo de Pilas → Codex

Codex corre con tres capas, y ninguna le da más de lo que Pilas daría:

1. **Guardián de Pilas.** Un hook `PreToolUse` en todas las herramientas locales (comandos, `apply_patch`
   y MCP) le pregunta a Pilas antes de cada una. Pilas decide con `policy.ts › classify` y pregunta con
   la misma tarjeta 🔐. Si Pilas no responde, el hook niega. Un parche con varios archivos pasa por la
   política archivo por archivo.
2. **Sandbox de Codex** como piso, aplicado por el sistema operativo:

| Modo de Pilas | `sandbox_mode` | Red | Aprobación | Qué cambia con Codex |
|---|---|---|---|---|
| mirar («Solo mirar») | `read-only` | no | `never` | aunque permitas un cambio en la tarjeta, no se escribe |
| estricto | `workspace-write` | sí | `never` | solo escribe en la carpeta del proyecto |
| seguro (por defecto) | `workspace-write` | sí | `never` | solo escribe en la carpeta del proyecto (con internet por decisión de Fabian, 12 dic) |
| auto («Sin preguntar») | `workspace-write` | sí | `never` | **no sale de la carpeta del proyecto**, aunque Pilas lo permitiría |
| cualquier otro | `read-only` | no | `never` | lo más restrictivo |

3. **Vigilancia.** Si Codex corre una herramienta sin pasar por el hook, se detiene la tarea y se avisa.
   El hook de `SessionStart` sirve de canario: corre antes de la primera petición al modelo, así que si
   llega un evento del modelo sin él, los hooks no se cargaron.

Qué se dejó fuera y por qué:

- **`danger-full-access` y `--dangerously-bypass-approvals-and-sandbox` no se usan nunca**, tampoco en
  «auto». Sin sandbox, si el hook falla nadie vigila a Codex. Por eso, con Codex, «auto» no ofrece
  escribir fuera del proyecto. Las pruebas comprueban que ningún modo produzca esas banderas.
- **Aprobación `never`**: Codex nunca pide salir del sandbox. Lo que falle por el sandbox lo ve el modelo
  como error.
- **Sin la configuración del usuario** (`--ignore-user-config`): no carga los servidores MCP ni los
  plugins de `~/.codex/config.toml` (control del escritorio, navegador…). Tampoco hay proyectos «de
  confianza», así que el `.codex/` del repositorio no aporta hooks ni configuración. Con
  `--ignore-rules`, las reglas `.rules` no aprueban comandos. Las variables `PILAS_*` no llegan a los
  comandos del modelo.
- La UI lo muestra: el grupo «Codex (en su sandbox)» en el selector, la nota de la fila de Codex en Equipo,
  y la etiqueta «sandbox de Codex» junto al selector de permisos de la tarea, que explica qué limita en
  ese modo (widget `pilas:permissions` › `codex`).

## Verificado contra codex-cli 0.147.0 (12 dic, Mac de pruebas, sesión de ChatGPT)

- `codex exec --help`, `codex exec resume --help`, `codex features list` (`hooks: stable, true`) y la doc
  oficial de hooks (learn.chatgpt.com/docs/hooks).
- Los hooks con `-c hooks.<Evento>=[…]` **solo corren con `--dangerously-bypass-hook-trust`**. Sin esa
  bandera se saltan en silencio, sin aviso en el JSONL; por eso existe el canario.
- Una herramienta negada por el hook **no aparece en el JSONL**: el trabajador la muestra él mismo como
  herramienta con error.
- `exec resume` no acepta `--sandbox`, pero sí `-c sandbox_mode=…`: un parche se rechazó con `read-only`
  al reanudar.
- Los `.codex/hooks.json` del repositorio no corren con `--ignore-user-config`.
- En Windows, Codex corre los hooks con `cmd /C "<comando>"` (fuente de `codex-rs/hooks`, tag
  rust-v0.147.0) y respeta `"ruta con espacios" args`.
- `--ignore-user-config` sin `-m` usa el modelo propio de Codex (en esta cuenta, `gpt-5.6-luna`).
- Corrida real del trabajador en modo seguro. `git status` pasó. El parche creó `hola.txt`. Codex pidió
  `rm -rf build .` (¡con el punto!), Pilas preguntó, se rechazó y no corrió. Al retomar, Codex recordó lo
  anterior y el uso se sumó como diferencia. En «mirar», el parche permitido lo rechazó el sandbox.
  Detener a media `sleep 47` mató a Codex y al comando.

## Riesgos abiertos

- El hook de Codex **falla abierto** si truena, vence o responde mal (lo dice su doc). Lo mitigan el
  script que siempre contesta «deny» ante cualquier error, el timeout de 600 s contra los 590 s del script,
  el canario y la vigilancia (que detecta después del hecho). Lo que no se puede evitar: si Codex cambia
  el formato de su salida o deja de emitir un evento, la vigilancia podría no ver una herramienta.
- `--dangerously-bypass-hook-trust` también hace correr, sin el paso de confianza, los hooks que el usuario
  tenga en `~/.codex/hooks.json`. Hoy no hay ninguno en la Mac de pruebas.
- **Windows sin probar en una PC**. `--ignore-user-config` también ignora `[windows] sandbox`. El
  trabajador lo lee de `config.toml` y lo repite; si no hay, usa `unelevated`, que no requiere
  administrador pero aísla peor la red. Falta probar en la PC que el sandbox arranca y que el hook corre.
- Con una llave de API (no el plan), Codex sí cobra por uso, pero Pilas lo muestra como costo 0.
- Un `requirements.toml` de empresa que apague los hooks hace que Codex no pueda trabajar desde Pilas:
  el canario lo detiene con un error.
