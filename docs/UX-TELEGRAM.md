# Telegram: Pilas desde el celular

Origen (26-dic-2026): Fabian quería escribirle a Pilas desde Telegram con el mayor control posible: no solo encargar cosas, sino responder lo que Pilas le pregunta y darle permisos sin estar frente a la Mac. Un conector MCP de Telegram no sirve para eso: es una herramienta que el agente usa *dentro* de una conversación; nadie escucha Telegram cuando no hay conversación. Así que es una integración propia, `src-tauri/src/telegram.rs`.

## Principio

Telegram es otra cara de Pilas, no otro agente. Lo que escribes entra como una **conversación normal** del proyecto que toque el chat, con el mismo modelo, los mismos permisos y las mismas herramientas (`task_manage`, `routine_manage`, `project_manage`). Lo que Pilas necesita de ti llega a Telegram y se resuelve ahí con botones. Nada nuevo para el modelo.

## Qué ve el usuario

**En Ajustes › Telegram** (`src/views/Telegram.tsx`):

1. Un bot de @BotFather (`/newbot`) y su token, en un campo de contraseña. Se valida con `getMe` antes de guardarlo; nunca se vuelve a mostrar (solo «conectado como @bot»).
2. **Emparejar mi Telegram**: un código de 6 dígitos que vale 10 minutos. Le mandas al bot `/start 123456` y ese chat queda con acceso. El código sirve una vez.
3. Los chats con acceso, con «Olvidar»; un «Mensaje de prueba»; y la casilla **También llegan a Telegram los avisos de otras tareas** (ajuste `telegram.alerts`, encendido por defecto).
4. El estado del lector: *Leyendo mensajes*, *Sin conexión* o *Sin configurar* (con el motivo: token rechazado, otra copia de Pilas leyendo el mismo bot, sin red).

**Desde Telegram**, en el chat privado con el bot:

| Quieres | Así |
|---|---|
| Pedir algo | Texto: abre una tarea en el proyecto del chat (como Ctrl+K) y la respuesta llega completa, con formato y bloques (`:::opciones` → botones; `pasos`, `resultado`, `aviso`, `datos`, `comparar`). |
| Mandar un archivo | Foto, documento, sticker, video o audio (hasta 20 MB, tope de Telegram): se guarda con la tarea como adjunto, igual que si lo pegaras en la ventana, con su pie de foto como texto (sin pie, el título es su nombre). Varios mandados juntos (un álbum) llegan en **un** mensaje. |
| Mandar una nota de voz | La transcribe el dictado de Pilas (whisper): te muestra «🎙️ lo que entendió» y ese texto entra como tu mensaje. Si oyó mal, lo corriges con texto. La primera vez hace falta bajar el motor de dictado (~600 MB) y te dice cómo.
| Seguir hablando | El siguiente mensaje continúa la misma conversación. `/nueva` abre otra. |
| Cambiar de proyecto | `/proyecto` (botones con los proyectos y General) o `/proyecto Nombre` (sin mayúsculas ni acentos). La conversación del otro proyecto se suelta. |
| Dar un permiso | Llega como tarjeta: «🔐 Permiso · Proyecto · Tarea», el detalle y un botón por opción («Permitir una vez», «Permitir en esta sesión», «Rechazar»; las confirmaciones de *operar* traen «Sí, hazlo» / «No»). Al resolverse, la tarjeta dice «→ Permitir una vez» y pierde los botones. |
| Responder una pregunta | Con opciones: botones. De texto: escribes la respuesta en el chat (`/cancelar` para no). Una respuesta que termina en `:::opciones` trae sus botones, que mandan la etiqueta igual que en la ventana. |
| Enterarte | Falla de una tarea, rutina que quedó sin permiso, subagente callado: el mismo criterio que los avisos de Inicio (`inbox::notifies`). Si está encendida la casilla, también los permisos y preguntas que **detienen** cualquier tarea (llegan con sus botones), aunque la hayas arrancado en la Mac. Lo que **no** llega: las preguntas con las que un turno termina (no detienen nada y se responden en la ventana; de otra forma, cada respuesta de una conversación de la ventana aparecía en Telegram). |
| Control | `/estado` (proyecto y conversación del chat; qué trabaja en Pilas y qué te espera), `/parar` (detiene la conversación del chat; si no hay, ofrece detener las demás), `/ayuda`. |

Reglas:

- **Solo chats emparejados** (`telegram_chats`). Un desconocido no recibe nada, salvo la indicación de cómo emparejar si manda `/start`. Por medio del bot corre un agente con shell: quien vea la pantalla de Pilas es quien entra.
- Los grupos no se atienden.
- Un archivo que no se pudo bajar (o pesa más de 20 MB, tope de Telegram) se dice y no estorba: lo demás del mensaje llega. Si nada llegó, el pie de foto solo no abre una conversación.
- Una corrida que arranca desde Telegram es **atendida** (`unattended: false`): sus preguntas y permisos no se deniegan solos como en las rutinas; te esperan.
- Mientras la corrida te espera (`NeedsYou`), un texto no se encola: te vuelve a mandar sus tarjetas con botones (y un archivo, si venía, te pide mandarlo otra vez después).
- Si la corrida está arrancando (`Queued`/`Starting`), lo que mandas no se pierde ni se repite: se guarda y se le pasa al agente en cuanto trabaja (si falla antes, te lo dice).
- Todo lo que el agente responda pasa por los servidores de Telegram.

## Cómo funciona

- **Dos ciclos** (`Telegram::start`, como el de las rutinas): uno lee Telegram con sondeo largo de `getUpdates` (`timeout` 25 s) y otro atiende los eventos de Pilas, que el `Sink` de `lib.rs` deja en un canal (`tg_tx`). Así una llamada de 25 s no retrasa un permiso. Sin token, el lector duerme hasta que algo cambie en Ajustes (`Notify`).
- **HTTP sin dependencias nuevas**: `telegram_api.rs` hace cada llamada con `curl -K -`, con la configuración por **stdin**. El token forma parte de la dirección; como argumento se vería en `ps` y un agente con shell en la misma cuenta podría leerlo. Probado contra un servidor local.
- **Token**: `~/.pilas/agent/telegram.json` con 0600 (como `auth.json`), escrito primero en un `.tmp` y renombrado. La ventana nunca lo recibe: `telegram_status` devuelve «@bot», el estado y los chats.
- **Offset** de `getUpdates` guardado en `app_settings` (`telegram.offset`): tras un reinicio no se repite ningún pedido. Al cambiar de bot se pone en 0 y se borra el webhook (`deleteWebhook` con `drop_pending_updates`).
- **Respuesta completa**: `run.summary` trae 600 caracteres (`runs.rs › clip`), así que al pasar a `Review` se lee el último mensaje del asistente de la sesión JSONL (`sessions::read_session`), esperando (≤ 3 s) a que su texto empiece como `summary`: así se sabe que ya está el mensaje final y no el anterior. Se manda una vez por turno (cuenta los mensajes del asistente).
- **Permisos y preguntas**: el aviso de diálogo (`InboxItem` con `payload {dialogId, method, request}`) se manda como tarjeta a los chats cuya conversación es esa corrida y, con la casilla encendida, a todos. Los botones llevan `callback_data` `d:<diálogo>:<n>` (los ids de diálogo de Pi son UUID: caben en 64 bytes) y responden con `Pool::reply_dialog`, igual que la ventana. `InboxChanged { item: None }` hace un barrido: las tarjetas resueltas en la ventana pierden sus botones con su resolución. Un aviso de `question` **sin** diálogo es de fin de turno (la tarea quedó en revisión) y no se reenvía: `notifies` lo cuenta para el sistema de avisos de Windows, pero aquí solo sería ruido.
- **Formato**: `telegram_render.rs` convierte Markdown y los bloques de Pilas (misma gramática que `engine/lib/blocks-spec.ts`; lo que no valida es texto) a HTML de Telegram, en mensajes de ≤ 3,500 caracteres visibles (Telegram corta en 4,096), cortando entre párrafos. Si Telegram rechaza el HTML, se manda el texto plano: una respuesta nunca se pierde por el formato.
- **Tareas**: `work::quick_start` (lo que hacía `task_quick_start`, sin Tauri) con `attach: false`, proyecto del chat y `source: "quick"`. El título sale del mensaje como siempre.
- **Archivos**: `getFile` → `file_path` → `GET /file/bot<token>/<ruta>` con el mismo curl por stdin (`Bot::download`), y de ahí `attachments::prepare` como la ventana (base64 por dentro, guardado en `adjuntos/<tarea>/<nombre>` con el bloque de rutas en el mensaje; las fotos van además dentro del mensaje si el modelo ve imágenes). Un álbum (`media_group_id`) se junta 1.2 s (`flush_albums`, tras cada lote de `getUpdates`) y se entrega como un mensaje con varios adjuntos (tope de la ventana: 10 archivos, 60 MB).
- **Notas de voz**: Telegram las manda en Ogg/Opus (`.oga`). Se decodifica a WAV de 16 kHz mono con `afconvert`, **de serie en macOS** (también M4A y MP3), o con `ffmpeg` si lo hay (`PILAS_FFMPEG`, el PATH, Homebrew) — sin dependencias nuevas — y se pasa por el dictado de Pilas con `dictado::transcribe_wav` (el mismo motor y modelo que el micrófono de la ventana, uno a la vez, GPU si cabe). Nada se baja solo: si falta el motor, el mensaje dice cómo bajarlo desde la ventana.
- **Lo mandado mientras arranca**: `held` guarda el `Outgoing` (archivos ya guardados con la tarea) y `on_run` se lo pasa a `Pool::prompt_with` en cuanto la corrida pasa a `Working`.
- **Errores**: 401 apaga el lector hasta que cambies el token; 409 (otra copia de Pilas con el mismo bot) avisa y reintenta cada minuto; 429 espera lo que diga Telegram; sin red, 2 s, 4 s y luego 30 s, y a la tercera el estado pasa a *Sin conexión*.

## Pruebas

- `cargo test --lib telegram`: 32 casos sin red ni modelos. `telegram_api.rs` y `telegram.rs` usan un Telegram falso en 127.0.0.1 (`telegram_api::fake`, que también sirve archivos): emparejamiento por el ciclo real, comandos, tarjeta de permiso con sus botones y su retirada, pregunta de texto, respuesta completa con `:::opciones`, avisos con la casilla encendida y apagada, token guardado con 0600 y quitado, offset, 401 y errores de red; fotos y documentos guardados intactos con la tarea, álbum en un mensaje, archivo grande, nota de voz transcrita (con decodificador y transcriptor de prueba), sin motor de dictado, y en Mac `afconvert` decodificando un AAC de verdad. `telegram_render.rs` prueba el formato y los límites; `dictado.rs`, `wav_seconds` y `transcribe_wav`.
- `npx tsc --noEmit` para la vista.
- En vivo: Ajustes › Telegram con un bot propio (gasta modelo).

## Pendiente

- En Windows las notas de voz necesitan `ffmpeg` en el PATH (no hay `afconvert`); en Mac ya funciona con lo de serie.
- «Avisar solo cuando no estoy en la Mac» (`presence.rs` ya sabe cuándo volviste).
- Reintentar una tarea fallida desde Telegram (hoy se escribe «reinténtalo», que reanuda la misma conversación).
- Grupos: atender a quien emparejó, dentro de un grupo propio.
