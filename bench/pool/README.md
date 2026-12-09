# Mediciones del pool de procesos Pi

Base de `docs/PLAN-PROYECTOS.md` y prueba de aceptación de la fase 2. Escriben en `bench/pool/.work/` (ignorado por git).

| Script | Mide | Ejemplo |
|---|---|---|
| `procesos.mjs <N> [ms] [--compartido]` | Arranque (hasta responder `get_state`) y RAM por árbol de procesos (`mem.ps1`) con N procesos a la vez; `--compartido` = un solo servicio de embeddings para todos, como Pilas desde F2.3 | `node bench/pool/procesos.mjs 4 20000 --compartido` |
| `concurrencia.mjs <N> <modelo>` | Cuántas peticiones simultáneas acepta el proveedor (reintentos y errores 1302) | `node bench/pool/concurrencia.mjs 8 zai/glm-5.4` |
| `sesiones.mjs` | `--session-dir` + `--session-id` + `--name` en RPC, reabrir la sesión y leerla sin proceso | `node bench/pool/sesiones.mjs` |
| `arbol.mjs <pid> [s] [ms]` | RAM de **todo** Pilas por árbol de procesos desde `pilas.exe`: ventana (WebView2), Pi, servicio de embeddings, ayudantes; con segundos, el máximo mientras mide. Solo lee | `node bench/pool/arbol.mjs 43868 60 2000` |

`concurrencia.mjs` y `sesiones.mjs` gastan un prompt mínimo por proceso ("ok").

Resultados del 8 dic 2026 (Ryzen AI Max+ 392, Pi 1.8.0): arranque 1.3–2.0 s; ~710 MB por proceso (Pi 350 + embeddings 320 + cua-driver 23); GLM-5.4: 4 y 6 simultáneas sin error, la 7.ª y 8.ª fallan con 429/1302 aun tras los reintentos de Pi; `--session-id` reabre la misma sesión.

Criterio 3 (F2.3), mismo día, instancia de prueba con 4 tareas escribiendo a la vez (glm-5-turbo) y `arbol.mjs <pid> 60`: máximo **1813 MB** ws en 20 procesos (servicio 647, 4 Pi 547, ventana 461 en build de desarrollo, ayudante y otros 158); sin el escritorio.

F2.3 (embeddings compartidos), mismo día, `procesos.mjs 4 20000`: cada proceso tenía su modelo → 4 × ~715 MB = **2860 MB** ws (2700 MB privados). Con `--compartido`: 4 × ~177 MB (node 138 + cua-driver 23 + conhost) + servicio 644 MB = **1353 MB** ws (1221 MB privados), −53 %. El proceso de Pi ya no importa transformers.js ni ONNX (eso era ~540 MB, no solo los 320 del modelo).
