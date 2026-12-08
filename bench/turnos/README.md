# F2.0 · Canal de turnos (prueba técnica)

**Pregunta:** ¿puede Rust repartir turnos de modelo entre procesos Pi usando solo el protocolo RPC que ya existe, sin servidor ni tubería con nombre? ¿Funciona también para los subagentes (que corren dentro del proceso) y al abortar, con errores y con reintentos?

**Cómo:** `probe.ts` es una extensión cargada por el `settings.json` de un agente aislado, así corre en la sesión principal y en cada subagente:

- Antes de cada llamada al modelo (hook `context`), pide turno con un diálogo `input` titulado `pilas:turno` (`{lease, resource, who}`), pasándole `ctx.signal`.
- Suelta el turno con el widget `pilas:turno` (`{release, why}`) en `message_end` del asistente, `agent_end` o `session_shutdown`, o cuando abandona la espera.
- Los subagentes no tienen UI: piden por la UI de la sesión principal (`globalThis`), igual que hoy los permisos.

`driver.mjs` hace de Rust: concede con un cupo por modelo, registra los tiempos y verifica el contrato.

```
node bench/turnos/driver.mjs <inmediato|retraso|subagente|paralelo|abortar|abortar-sub|error> [--cupo N] [--retraso ms] [--modelo prov/id]
```

Usa `$TURNOS_DIR` (o la carpeta temporal) para el agente aislado: copia de settings y subagents, más enlaces duros a `auth.json` y `models.json`.

## Resultados (8 dic 2026, Pi 1.8.0, glm-5-turbo)

| Escenario | Pedidos | Resultado |
|---|---|---|
| inmediato | 2 (herramienta + respuesta) | concedido al instante: la sonda espera **0.3–0.6 ms** |
| retraso 3 s | 2 | cada llamada esperó 3006.6 y 3007 ms; la petición HTTP sale solo después de conceder |
| subagente | 4 (2 del subagente) | los pedidos del subagente llegan por la sesión principal mientras ella está dentro de la herramienta `Agent`; 0.3–5.5 ms |
| paralelo, cupo 1 | 6 (4 de 2 subagentes) | los dos subagentes se alternan (esperas de 0.9–2.1 s); nunca hay 2 turnos a la vez; sin bloqueo mutuo, porque el principal suelta en `message_end` (`toolUse`) antes de que corran |
| abortar en espera | 2 | la corrida termina 6 ms después del `abort`; la sonda avisa «abandonado»; una concesión tardía al diálogo ya cerrado se ignora; la sesión sigue funcionando |
| abortar con un subagente en espera | 2 | termina en 42 ms; el subagente avisa «abandonado» |
| error 429 (glm-5.3-highspeed, código 1311) | 4 (1 + 3 reintentos de Pi) | cada intento pide y suelta (`message_end` con `stop=error`); no queda ningún turno colgado |

En los 8 escenarios: 0 llamadas al modelo sin turno (vigilado en `before_provider_request`) y cada pedido se soltó o se abandonó.

## Veredicto: VALIDADO

### Qué funcionó
- Pi **espera** al hook `context` (async) antes de cada petición al modelo: el turno bloquea de verdad la llamada.
- El canal de diálogos cuesta 0.3–1.3 ms por llamada, y ~6 ms en la primera de cada proceso. Es despreciable frente a los 1–3 s de una respuesta.
- Los subagentes piden por la UI de la sesión principal sin bloqueos mutuos.
- `ctx.signal` existe dentro de `context` (en el principal y en los subagentes): pasárselo al diálogo corta la espera al abortar.
- `message_end` del asistente cubre los tres finales: bien, error y abortado.

### Sorpresas
- **Un diálogo cancelado por `signal` no le avisa al cliente**: el pedido desaparece sin más del lado de Pi. La extensión debe mandar «abandonado» para que Rust lo saque de la fila (validado).
- Con el `signal` **ya abortado**, el diálogo se resuelve al instante sin emitir el pedido, así que no hay que pedir ni avisar nada: comprobar `signal.aborted` antes.
- Al abortar, Pi cierra la corrida con un mensaje sintético `stop=aborted`, sin llamar al modelo. No es una llamada.

### Recomendación para F2.1
- Protocolo:
  - pedir: `input("pilas:turno", {lease, resource, who}, {signal})`;
  - conceder: `{value: "ok"}`;
  - soltar: `setWidget("pilas:turno", [{release, why}])`.
  - Si el proceso muere, Rust libera todo lo de esa ejecución y generación.
- El guardián pide turno solo si el pool lo indica (`PILAS_TURNS=1`). Así smoke, bench u otros clientes no se quedan esperando una respuesta que nadie da.
- Rust: `runs.rs` reconoce `pilas:turno` antes de convertir diálogos en avisos (nunca llega a Inicio), y `broker.rs` es puro y con pruebas de tabla. La ejecución pasa a *esperando turno* solo si todo lo suyo está en fila.
- Escritorio: se pide en `tool_call` de las acciones de `escritorio` y se suelta en `agent_end`. No hay bloqueo mutuo, porque el turno de modelo ya se soltó antes de ejecutar herramientas.
- El plan B (tubería con nombre) no hace falta.
