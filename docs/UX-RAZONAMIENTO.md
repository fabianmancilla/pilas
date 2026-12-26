# Razonamiento: cuánto piensa el modelo (21 dic 2026)

Pedido: «investiga cómo podemos añadir nivel de thinking a los modelos elegidos en Pilas» y luego «haz todas
las fases». Commits: `9a7e5ca` (motor), `0452508` (Rust), `24ceb02` (ventana), `9cbd2e7` (compacto en la caja
de la tarea).

## 1. Qué hace la industria

| Producto | Dónde se elige | Qué recuerda |
|---|---|---|
| VS Code (Copilot) | Submenú «>» junto a cada modelo que razona, en el mismo selector de modelo | El nivel por conversación; las nuevas usan el último elegido para ese modelo ([docs](https://code.visualstudio.com/docs/agent-customization/language-models), [#304250](https://github.com/microsoft/vscode/issues/304250)) |
| Claude Code | `/effort` y `--effort` (low, medium, high, xhigh, max) | El de la sesión; el modelo decide si no eliges ([artículo](https://claude.com/resources/articles/claude-model-and-effort-level-in-claude-code), [effort](https://platform.claude.com/docs/en/build-with-claude/effort)) |
| Codex | `model_reasoning_effort` en `config.toml`, `/model` | El predeterminado depende del modelo (catálogo) ([config](https://learn.chatgpt.com/docs/config-file/config-reference), [slash](https://learn.chatgpt.com/docs/cli/slash-commands)) |
| z.ai (GLM) | `thinking` y `reasoning_effort` en la petición | GLM-5.4/5.3 no admiten «sin razonar»; `reasoning_effort` junta niveles: none/minimal/low → low, medium/high → high, xhigh/max → max ([docs](https://docs.z.ai/guides/capabilities/thinking)) |
| Pi 1.8 (motor de Pilas) | `set_thinking_level` (RPC), `defaultThinkingLevel`, `modelThinkingLevels` por `proveedor/id` | Recorta el nivel a lo que admite cada modelo al cambiarlo |

Lección común: el nivel va **pegado al modelo** (cada uno admite otros), el predeterminado lo pone el modelo
y elegir otro es una excepción visible en la conversación.

## 2. El problema que no resuelven las listas de niveles

Pi ofrece siete niveles y en GLM-5.4 los recorta a bajo, alto y máximo; pero en GLM-5-Turbo «bajo», «medio»
y «alto» mandan **exactamente la misma petición** (`thinking: enabled`). Una lista de siete opciones (o de
cuatro) promete diferencias que no existen.

**Solución estructural (`engine/lib/thinking.ts`):** por cada nivel que Pi admite, se arma la petición real
por el mismo camino de las conversaciones (`streamSimple`), se intercepta `fetch` antes de que salga y se
comparan (sin mensajes, herramientas ni flujo). Los niveles con la misma petición se juntan; el
representante es el más alto del grupo. Sin listas por proveedor escritas a mano: un modelo nuevo llega con
sus opciones. `engine/helpers/thinking.ts` lo hace para todos los modelos con cuenta (~200 ms, no manda nada)
y Rust lo junta en `models_list`.

Resultado con las cuentas del usuario: GLM-5.4, 5.3 y 5.3-Flash → **bajo · alto · máximo**; GLM-5-Turbo →
**no · sí**. Claude Code → los de `claude --help` (`--effort`); Codex → `supported_reasoning_levels` de su
catálogo (`codex debug models`).

## 3. Dónde se ve y se elige

El diseño habla: el nivel se lee junto al modelo, sin modales ni submenús anidados, y solo aparece si el
modelo tiene algo que elegir.

| Lugar | Qué muestra | Qué guarda |
|---|---|---|
| Tarea, línea de abajo de la caja | Ícono + «alto» junto al modelo (compacto: a 1040 px el modelo no se recorta); el menú dice «razonamiento alto», marca el **predeterminado** y da una pista (más rápido, lo más profundo y lo más lento) | `runs.thinking` del intento; en vivo, `set_thinking_level` y aviso «Razonamiento bajo desde el siguiente mensaje» |
| Proyecto, «Sus tareas usan» | Junto a su modelo (solo si el proyecto tiene modelo propio) | `projects.default_thinking`; cambiar el modelo del proyecto lo borra |
| Rutina | Campo «Razonamiento» debajo de «Quién lo hace» | `routines.thinking` |
| Otro intento (Resultados) | Junto al modelo; empieza con el del intento anterior y vuelve al del modelo si cambias el modelo | `runs.thinking` del nuevo |
| Equipo › Modelos | Debajo del nombre de cada modelo que razona | `modelThinkingLevels` de Pi (`models_set_thinking`) |

**Qwen4 local no ofrece «sin razonamiento»** (25 dic): su plantilla deja apagarlo, pero así dijo haber creado y borrado
cosas sin usar ninguna herramienta en 2 de 5 vueltas (con «alto» y con «bajo», 0 de 4 cada uno). Vale para cualquier local que se apaga con
`enable_thinking` y además tiene niveles (`local.rs › switch_and_levels`); lo más rápido es «bajo». Un «no» que ya estuviera
guardado sube a «bajo». Los ayudantes sí lo apagan: solo escriben texto.

Modelos de «no»/«sí» se leen «con razonamiento» / «sin razonamiento». En Claude Code y Codex la primera
opción es «razonamiento automático» (lo decide el CLI) o el guardado en Equipo › Modelos.

## 4. Qué nivel vale (de más a menos fuerte)

1. El del intento (`runs.thinking`), elegido en la tarea, la rutina o el intento nuevo.
2. Al crear el intento sin elegir: el del proyecto si el modelo es el del proyecto (`db.rs › run_create`);
   al **continuar** la conversación sin cambiar de modelo, el de la conversación.
3. El del agente de Equipo (`thinking:` de su archivo, como antes).
4. Claude Code y Codex: el guardado para ese CLI en `modelThinkingLevels` (ellos no leen los ajustes de Pi;
   Pilas lo manda).
5. Pi: `modelThinkingLevels[proveedor/id]`, si no `defaultThinkingLevel` (hoy «medium» → «alto» en GLM-5.4).

`NULL` en la base = «el del modelo». Volver al del modelo en vivo re-elige el mismo modelo en Pi (que pone
el suyo); en un CLI manda `auto`. Cambiar de modelo sin elegir nivel vuelve al del modelo nuevo (el nivel
era del anterior). La validación es laxa (hasta 12 letras minúsculas) para admitir niveles propios de Codex
como `ultra`; Pi recorta lo que el modelo no admite.

## 5. Motor

- **Claude Code** (`engine/workers/claude-rpc.ts`): `--effort <nivel>`; cambiarlo suelta el proceso y el
  siguiente mensaje arranca otro (como al cambiar de modelo). Mientras trabaja, se rechaza el cambio.
- **Codex** (`engine/workers/codex-rpc.ts`): `-c model_reasoning_effort=<nivel>` en cada `codex exec`.
- **Ayudantes** (títulos, borrador de agentes, retrospectiva, cuidado de la memoria): `completeQuick` con el
  nivel **más bajo que el modelo admite, explícito**. Antes iban sin nivel (= «sin razonar»), que z.ai
  documenta como error en GLM-5.4/5.3 (el plan de código hoy lo tolera).
- **Banco**: `node bench/agente/correr.mjs remoto:zai/glm-5.4@low,zai/glm-5.4@max --nivel experto` (cuentas
  de `~/.pilas/agent` por enlace duro; nunca se copian).

## 6. Pruebas

- `engine/scripts/thinking-test.ts` (9 casos, sin red): agrupación real de GLM-5.4 y GLM-5-Turbo, ruido que
  no cuenta, proveedor sin `fetch`, `fetch` restaurado, nivel de los ayudantes, el más cercano, el de arranque.
- `claude-worker-test` / `codex-worker-test`: `--effort xhigh` y `model_reasoning_effort=high` llegan al CLI;
  «auto» los quita.
- Rust: `razonamiento_del_intento_y_del_proyecto`, `razonamiento_con_el_que_arranca`,
  `niveles_de_effort_de_claude_code`, `razonamiento_del_catalogo` (Codex). `npm test` completo: verde.
- En una copia de prueba (exe de desarrollo, cuentas por enlace duro): la tarea mostró «razonamiento alto»
  (predeterminado de GLM-5.4); elegir «máximo» y mandar «Responde solo: ok» dejó `runs.thinking = max` y Pi
  en `max`; en vivo, «bajo» → Pi `low`, y «alto» (predeterminado) → base `NULL` y Pi `high`. Claude Code
  Haiku con «bajo» guardado en Equipo › Modelos respondió con el CLI en `low`. Proyecto (GLM-5.4: bajo, alto,
  máximo con el predeterminado marcado) y rutina revisados con capturas.
- **Sin probar en vivo:** Codex (no hay Codex con sesión en la copia de prueba); se cubre con el CLI falso.

## 7. Medición (banco del agente, GLM por z.ai, 21 dic)

27 tareas de código con pruebas ocultas (12 fáciles, 8 difíciles, 7 expertas), una semilla, las cinco
configuraciones a la vez contra z.ai (`bench/agente/correr.mjs remoto:…`). Resueltas = pasan las pruebas ocultas.

| Modelo · razonamiento | Resueltas | Fáciles | Difíciles | Expertas | Mediana por tarea | Tiempo total | Tokens de salida |
|---|---|---|---|---|---|---|---|
| GLM-5.4 · bajo | 25/27 | 12/12 | 7/8 | 6/7 | 44 s | 25 min | 46 k |
| GLM-5.4 · alto (el de hoy) | 26/27 | 12/12 | 7/8 ¹ | 7/7 | 184 s | 117 min | 344 k |
| GLM-5.4 · máximo | 26/27 | 12/12 | 7/8 | 7/7 | 202 s | 104 min | 323 k |
| GLM-5-Turbo · no | 23/27 | 12/12 | 5/8 | 6/7 | 20 s | 15 min | 45 k |
| GLM-5-Turbo · sí (el de hoy) | 25/27 | 12/12 | 7/8 | 6/7 | 53 s | 41 min | 165 k |

¹ La que falló se abortó a los 15 min con 3 turnos y 104 tokens: el proveedor se quedó colgado, no fue el
razonamiento. Las corridas de alto y máximo se cortaron a mitad (sin error en el registro) y sus 3 y 2 tareas
faltantes se corrieron después, por separado.

Lectura (una semilla: 1 tarea de diferencia es ruido):

- **GLM-5.4 en «bajo» resuelve casi lo mismo en la cuarta parte del tiempo y con la séptima parte de tokens.**
  La única diferencia fue una tarea experta (`api-compat`) que «bajo» no resolvió; «máximo» no aportó nada sobre
  «alto». Recomendación: predeterminado «bajo» para GLM-5.4 (Equipo › Modelos) y «alto» en la tarea cuando
  sea difícil. No se cambió solo: es la configuración real del usuario.
- **GLM-5-Turbo sí gana con razonamiento** en lo difícil (5/8 → 7/8) a ~2.7× el tiempo: dejarlo en «sí».
- En las fáciles, todo resuelve todo: lo único que cambia es la espera (15 s a 3 min por tarea).

## 8. Límites

- La agrupación compara la petición; si un proveedor cambia el comportamiento con la misma petición (p. ej.
  un presupuesto que decide el servidor), no se ve. Si el proveedor no pasa por `fetch`, se muestran los
  niveles de Pi tal cual.
- Las opciones se calculan una vez por arranque (caché de `models_list`) y otra vez al conectar o quitar una
  cuenta; el nivel con el que arranca cada modelo sí se relee siempre (cambia en Equipo › Modelos al momento).
- Más razonamiento = más tiempo y, en planes por uso, más tokens de salida (ver §7).
