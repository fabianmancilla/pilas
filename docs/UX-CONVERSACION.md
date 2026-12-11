

## 14. Lo que el modelo escribe, en vivo (11 dic)

**Por qué.** Con Inkling (local) pasaban minutos sin nada visible aunque la memoria subía: el modelo
escribía los argumentos de `write` (el archivo entero) y Pilas solo los veía al final. Pi los manda por
partes (`message_update` › `toolcall_start / toolcall_delta / toolcall_end`); no los usábamos.

**Qué hace.**
- La conversación (`store.ts › composing`) crea el paso con `toolcall_start` (`pending`, `draft`, `draftAt`),
  lo hace crecer con cada `toolcall_delta` y, con `tool_execution_start`, el mismo paso pasa a correr (no
  hay uno nuevo). Si el mensaje termina sin correrla (límite de salida, se detuvo), queda como fallida
  con el porqué.
- El paso dice qué prepara y cuánto lleva («Escribe `reloj.html` · 4.1 KB · 120 líneas»; si el modelo
  manda el contenido antes que la ruta, «Escribe un archivo») y deja ver sus últimas líneas con un
  cursor, sin abrirlo (`describe.ts › partialArgs / draftText`, `Work.tsx › DraftTail`). Al terminar es
  la tarjeta de siempre («Escribió …»).
- «Pensando…» deja de girar en cuanto el modelo pasa a una herramienta.
- Línea de estado (`runs.rs`): antes del primer token, «Leyendo la conversación» con un modelo local
  (procesa el contexto aquí) y «Esperando al modelo» con uno remoto; luego «Pensando», «Escribiendo la
  respuesta», «Escribiendo un archivo», «Preparando un cambio / un comando», y lo de siempre al correr.

**Medido** (`SMOKE_AME=1 npm run smoke`, cuenta y pesa cada pedazo): glm-5-turbo e Inkling mandan la
herramienta por partes (1100–1600 pedazos de ~260 B; el modo RPC no repite el mensaje entero); glm-5.4 la
manda casi de golpe al final (121 pedazos en 8 ms), así que con él no hay nada que mostrar antes.
