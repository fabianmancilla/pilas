# Mediciones del pool de procesos Pi

Base de `docs/PLAN-PROYECTOS.md` y prueba de aceptación de la fase 2. Escriben en `bench/pool/.work/` (ignorado por git).

| Script | Mide | Ejemplo |
|---|---|---|
| `procesos.mjs <N> [ms]` | Arranque (hasta responder `get_state`) y RAM por árbol de procesos (`mem.ps1`) con N procesos a la vez | `node bench/pool/procesos.mjs 4 20000` |
| `concurrencia.mjs <N> <modelo>` | Cuántas peticiones simultáneas acepta el proveedor (reintentos y errores 1302) | `node bench/pool/concurrencia.mjs 8 zai/glm-5.4` |
| `sesiones.mjs` | `--session-dir` + `--session-id` + `--name` en RPC, reabrir la sesión y leerla sin proceso | `node bench/pool/sesiones.mjs` |

`concurrencia.mjs` y `sesiones.mjs` gastan un prompt mínimo por proceso ("ok").

Resultados del 8 dic 2026 (Ryzen AI Max+ 392, Pi 1.8.0): arranque 1.3–2.0 s; ~710 MB por proceso (Pi 350 + embeddings 320 + cua-driver 23); GLM-5.4: 4 y 6 simultáneas sin error, la 7.ª y 8.ª fallan con 429/1302 aun tras los reintentos de Pi; `--session-id` reabre la misma sesión.
