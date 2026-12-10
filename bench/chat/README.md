# Banco: chat largo (F2.9)

`largo.js` se evalúa en la ventana de una instancia de prueba (por CDP) con una tarea abierta:

```bash
node scripts/ui/lanzar-prueba.mjs --dir <carpeta> --exe src-tauri/target/prueba/debug/pilas.exe
node scripts/ui/cdp.mjs 9223 eval "window.__benchTask = 'Ficha de Mitla'; window.__benchCopies = 100; 1"
node scripts/ui/cdp.mjs 9223 eval "$(cat bench/chat/largo.js)"
```

Hidrata la vista de esa tarea con N copias de su propia conversación (ids de herramienta únicos) y mide:
abrir (hidratar → render), el costo de cada fragmento de texto mientras el asistente escribe (200
fragmentos; cada uno espera una tarea nueva con `MessageChannel`, sin el mínimo de 4 ms de `setTimeout`),
nodos del DOM, tareas largas y si el chat sigue abajo.

Cuidados que costaron mediciones:
- Importar los módulos con **la misma URL** que la app: tras una recarga en caliente Vite los sirve con
  `?t=…`, y sin eso `dispatchTo` llega a otra instancia del módulo (y no pasa nada).
- Copias con **ids únicos**: con claves de React repetidas quedan nodos de más y los números mienten.

## Resultados (8 dic, conversación de 11 mensajes ×N, glm-5.4)

| Mensajes | | Montados | Nodos DOM | Abrir | Fragmento p50 / p90 / máx | Sigue abajo |
|---|---|---|---|---|---|---|
| 110 | antes | 90 | 1074 | 90 ms | 9.7 / 12.7 / 21.5 ms | sí |
| 110 | después | 90 | 1075 | 89 ms | 7.2 / 9.4 / 16.0 ms | sí |
| 440 | antes | 360 | 3924 | 253 ms | 29.7 / 37.0 / 52.1 ms | sí |
| 440 | después | 120 | 1309 | 91 ms | 8.1 / 10.9 / 19.0 ms | sí |
| 1100 | antes | 900 | 9624 | 584 ms | 71.3 / 91.4 / 119.8 ms | sí |
| 1100 | después | 120 | 1309 | 85 ms | 7.8 / 10.3 / 20.0 ms | sí |

### En vivo y con ids repetidos (`__benchLive = N`, `__benchSameIds = true`)

| Caso | | Montados | Fragmento p50 | Sigue abajo | Claves repetidas |
|---|---|---|---|---|---|
| +200 en vivo | antes | 209 | 6.2 ms | no | 0 |
| +800 en vivo | antes | 809 | 12.6 ms | no | 0 |
| +200 en vivo | después | 120 | 4.3 ms | sí | 0 |
| +800 en vivo | después | 120 | 3.9 ms | sí | 0 |
| 1100 con ids repetidos | después | 120 | 7.4 ms | sí | 0 (antes, miles) |

«Sigue abajo: no» era un fallo real: el chat medía la distancia al final después de crecer, y una
herramienta con salida larga (hasta 160 px de golpe) lo sacaba de seguir. El banco además cuenta las
advertencias de React por claves repetidas (`clavesRepetidas`).

Qué hizo cada cambio (1100 mensajes):
- Ventana de 120 + `memo` en `ChatItem`: fragmento 71 → 10 ms, pero seguía creciendo con el historial.
- Tarea › Trabajos pintaba una tarjeta por cada herramienta de la conversación en cada fragmento → `memo`
  en `ToolCard` y solo las 40 más recientes: el costo dejó de crecer (~3 ms con `content-visibility`).
- `content-visibility: auto` en cada mensaje: ~3 ms, **descartado**, porque sus alturas estimadas movían el
  final y el autoscroll dejaba de seguir al asistente («sigue abajo: no»). Sin él, ~8 ms y siempre abajo.
- Al cambiar de conversación, el primer render usaba la ventana anterior y montaba cientos de mensajes
  (abrir 342 ms) → la ventana se ajusta en el mismo render: 85 ms.

## F5.3a (9 dic): la conversación en partes (pasos plegados, tarjetas)

`groupItems` arma las partes en cada fragmento; `ChatPart` compara por los objetos de cada mensaje (`samePart`), así que solo se vuelve a pintar la parte que crece. Conversación de «Arreglar la suma» (26 mensajes ×100 = 2600, glm-5-turbo): 107 partes pintadas, 1475 nodos, hidratar 72 ms, fragmento p50 5.6 / p90 7.4 / máx 9.8 ms, sigue abajo, 0 claves repetidas.
