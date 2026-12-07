# Pilas π

Asistente de código personal: interfaz **Tauri 2 (Rust + React/TS)** sobre el harness **Pi** en modo RPC.
Pi gasta ~1.5K tokens propios por llamada, así que el contexto queda para tu trabajo.
Claude Code se usa como trabajador por CLI (`claude -p`), y se pueden combinar modelos locales y remotos.

## Arquitectura

```
React/TS (src/)            chat, panel de trabajos en vivo, corregir / encolar / parar
   ▲ Channel (eventos)  │ invoke: pi_start · pi_request · pi_stop
Rust (src-tauri/src/pi.rs) lanza y vigila Pi; JSONL por stdin/stdout; Job Object (sin huérfanos)
   ▲ JSONL
node engine/…/pi --mode rpc --agent-dir ~/.pilas/agent -e engine/extensions/*.ts
   ├─ extensions/claude-code.ts → herramienta `claude_code` → claude -p --output-format stream-json
   └─ modelos: ~/.pilas/agent/models.json (LM Studio, Ollama) + proveedores remotos de Pi
```

| Ruta | Qué es |
|---|---|
| `engine/package.json` | Versión **fijada** de Pi (`@earendil-works/pi-coding-agent` 1.8.0). Actualizar = cambiar la versión y correr `npm run smoke`. |
| `engine/extensions/` | Extensiones TS de Pilas. Todo `*.ts` aquí se carga automáticamente: `claude-code.ts` (trabajador Claude Code), `subagents.ts` (carga `@tintinweb/pi-subagents` 0.26.3, versión fijada) y `pilas-bridge.ts` (lleva el estado de los subagentes a la UI y registra `/pilas-steer` y `/pilas-stop`). |
| `engine/scripts/smoke-rpc.mjs` | Prueba del protocolo RPC sin la interfaz. |
| `src-tauri/src/pi.rs` | Puente Rust ↔ Pi. |
| `src/pi/bridge.ts`, `src/pi/store.ts` | Cliente TS del puente + reducer de eventos de Pi. |
| `~/.pilas/agent/` | Config de Pi **solo para Pilas**: `models.json`, `auth.json`, `settings.json` y sesiones. |

Documentación de Pi (protocolo RPC, eventos, extensiones): `engine/node_modules/@earendil-works/pi-coding-agent/docs/`.

## Uso

```sh
npm install
npm run engine:install      # instala Pi fijado en engine/
npm run smoke               # get_state + modelos (sin UI)
npm run smoke -- lmstudio/lfm3-1.7b "di hola"   # prueba un prompt (LM Studio con servidor activo)
npm run tauri dev           # app en modo desarrollo
```

- **Modelos locales:** levanta LM Studio (`lms server start`) y carga **un solo modelo pesado a la vez**, porque la memoria es unificada. Edita `~/.pilas/agent/models.json` para agregar modelos.
- **Modelos remotos:** `login.cmd <proveedor>` guarda la key en `~/.pilas/agent/auth.json`, sin mostrarla. **Z.AI GLM Coding Plan** ya está conectado (`login.cmd zai`). Orquestador por defecto: `zai/glm-5.4` (en `~/.pilas/agent/settings.json`). Tu plan **no** incluye los modelos `*-highspeed` (error 429 código 1311).
- **Claude Code:** usa el `claude` instalado con su propio login. Pilas **no** reutiliza tokens OAuth de Claude en Pi. El modo `plan` es solo lectura; el modo `edit` acepta ediciones. Los comandos de shell que requieren aprobación se niegan, salvo los permitidos en `.claude/settings.json` del proyecto.

Variables opcionales: `PILAS_ENGINE_DIR`, `PILAS_NODE`, `PILAS_CLAUDE_BIN`.

## Estado (esqueleto)

Verificado el 7 dic 2026:
- Protocolo RPC con streaming: funciona.
- Modelo local (LFM3 1.7B) → `claude_code` → Claude Code (Opus), con avance en vivo en el panel: funciona.
- Al cerrar la ventana termina el árbol de procesos: funciona.

Pendiente:
- [x] Subagentes en paralelo (`pi-subagents` + `pilas-bridge.ts`). Verificado con el motor: 2 en paralelo, corregir a mitad de la tarea y detener. Ajustes en `~/.pilas/agent/subagents.json` (descripción `compact` y workflows como skill): el prompt base pasa de ~10.4K a ~4.9K tokens. Pruebas: `SMOKE_STEER="..."`, `SMOKE_STOP=1` y `SMOKE_LINGER=ms` en `smoke-rpc.mjs`.
- [ ] Revisar el panel de subagentes en la UI (hecho, pero sin prueba visual).
- [ ] Memoria con presupuesto fijo de tokens y recuperación bajo demanda.
- [ ] Ciclo de auto-mejora: fricción → retrospectiva → lecciones.
- [ ] Uso de computadora vía cua-driver (MCP).
- [x] El contador de costo suma el modelo principal, `claude_code` y los subagentes.
- [ ] Renderizar Markdown en el chat.
- [ ] Empaquetar `engine/` como recurso de Tauri para el build de release.
