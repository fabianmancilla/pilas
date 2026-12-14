# Dictado local (14 dic 2026)

Botón de micrófono (y atajo) en las cajas donde le escribes al agente: hablas, al parar aparece el texto
donde estaba el cursor y lo envías tú. Corre en la computadora, en Mac y en Windows.

| Pieza | Dónde |
|---|---|
| Motor, descarga, audio y transcripción | `src-tauri/src/dictado.rs` |
| Cliente, grabación, insertar texto, atajo | `src/work/dictado.ts` |
| Botón (componente propio, se pone junto a otros botones de la caja) | `src/ui/Dictado.tsx`, `src/ui/dictado.css` |
| Permiso del micrófono en macOS | `src-tauri/Info.plist` |
| Cajas con micrófono | conversación (`Task.tsx`), respuestas de Inicio (`Home.tsx`), nueva tarea rápida (`Project.tsx`), captura rápida Ctrl+K (`CommandPalette.tsx`) |

## 1. Decisiones

- **Modelo: Whisper large-v3-turbo q5_0** (`ggerganov/whisper.cpp` en Hugging Face, fijado al commit
  `5359861c` y a su SHA-256). En las pruebas de §2 da 0-1 errores en 84 palabras en español, igual que q8_0,
  y pesa 300 MB menos. El tiny da 26 % de errores con ruido: el tamaño sí importa.
- **Motor: whisper.cpp (`whisper-cli`), un proceso corto por dictado**, con los builds de **Lemonade**
  (`lemonade-sdk/whisper.cpp-rocm` v1.8.4, la misma organización del motor local de Windows; versión y
  SHA-256 fijos como en `local.rs`):
  - Mac (Apple Silicon): `darwin-metal-arm64` (2 MB), Metal con la biblioteca embebida (verificado en el
    log: `ggml_metal_device_init: GPU name: MTL0`, `MTL0 total size = 573.40 MB`).
  - Windows: `windows-vulkan-x64` (21 MB): Vulkan sirve con cualquier GPU (AMD, NVIDIA, Intel) y, sin GPU,
    ggml usa la CPU. El build ROCm gfx1151 (110 MB) solo sirve para la PC de Fabian.
  - Por qué no otras rutas: los releases oficiales de `ggml-org/whisper.cpp` no traen binario de macOS (solo
    un xcframework) ni Vulkan para Windows; enlazar `whisper-rs` obligaría a tener CMake y libclang para
    compilar Pilas en Windows (cambia la máquina de Fabian); un servidor residente ocuparía ~1 GB de la GPU
    todo el tiempo. Con un proceso por dictado, cargar el modelo cuesta 0.2 s (`load time = 202 ms` en el
    log) y la memoria se libera al terminar.
  - Alternativa medida: **Parakeet TDT 0.6b v3** (MLX, Mac) dio 0 errores también y fue más rápido, pero en
    Windows no hay MLX (habría que mantener otro motor: ONNX/sherpa): dos pipelines distintos por sistema.
    Queda como opción si Whisper se queda corto.
- **VAD de Silero v6.2.0** (`ggml-org/whisper-vad`, 885 KB): sin él, Whisper inventa texto en los silencios
  («Gracias por ver el video.» al final de un dictado de 30.2 s; «Gracias.» tras una pausa con ruido de
  fondo). Con `--vad` desaparece sin costo medible (§3).
- **Captura en la página** (`getUserMedia` + `ScriptProcessor` → PCM f32 a la tasa del AudioContext; Rust la
  pasa a 16 kHz y WAV): un solo código para los dos sistemas y sin dependencias nativas nuevas (cpal traería
  crates nuevos al build de Windows).
  - macOS: WKWebView concede el permiso de la página por su cuenta (wry 0.58,
    `wry_web_view_ui_delegate.rs`: sin manejador → `WKPermissionDecision::Grant`); el del sistema (TCC) lo pide
    macOS y exige `NSMicrophoneUsageDescription`: va en `src-tauri/Info.plist`, que Tauri embebe en el binario
    de desarrollo (verificado con `otool -s __TEXT __info_plist target/debug/pilas`) y une al de la app
    empaquetada. Con firma y *hardened runtime* hará falta además la entitlement
    `com.apple.security.device.audio-input` (hoy Pilas no se firma).
  - Windows: WebView2 muestra su propio aviso de permiso la primera vez (wry no instala manejador para el
    micrófono). No se cambió: no se concede solo porque la vista previa también carga páginas ajenas.
- **Descarga**: nada se baja solo. Al pulsar el micrófono por primera vez, un aviso dice el tamaño (551 MB en
  Mac, 569 MB en Windows: motor + modelo + VAD) y que la voz no sale de la computadora; «Descargar» es el permiso. Avance en MB,
  cancelable (borra lo bajado a medias), huellas SHA-256 del archivo, del ejecutable y de cada modelo; en
  Windows, Defender revisa el zip (la misma `engine_scan` del motor local). Carpeta: `<motores>/dictado/`
  (`~/.pilas/motores/dictado`, o la de `PILAS_HOME`).
- **Idioma**: español fijo (`-l es`). La detección automática costó lo mismo, pero en frases cortas puede
  equivocarse de idioma; los términos en inglés dentro del español los escribe bien.
- **GPU compartida con el modelo local**: el dictado no pide turno al repartidor (`pilas:turno`, broker.rs):
  dura 1-2 s y esperar a que un agente suelte el modelo local lo haría inútil. Antes de cada dictado mira la
  memoria libre de la GPU (`gpumem`): si quedan menos de ~2 GB (1 GB que usa + 1 GB de margen), transcribe en
  CPU (2.5-4 s por 30 s en la M4 Pro, mismos aciertos). Un dictado a la vez (mutex). En Mac, Metal reparte
  la GPU entre los dos procesos; en Windows, Vulkan y ROCm conviven en la misma GPU.
- **Atajo: Ctrl+Mayús+M (Mac: ⇧⌘M)**, no choca con Ctrl+K, Ctrl+B, Ctrl+Alt+B ni el global (Ctrl+Alt+Espacio /
  ⇧⌘Espacio); ⌘M solo minimiza en Mac. Actúa en la caja con el foco (o la última que lo tuvo); Esc tira lo
  grabado sin cerrar la paleta.

## 2. Medición en esta Mac (M4 Pro, 48 GB; voz `say -v Paulina`, WAV 16 kHz)

Proceso completo (lanzar whisper-cli, cargar el modelo, transcribir), con VAD, desde la prueba real
(`cargo test --lib dictado::tests::real -- --ignored --nocapture`):

| Audio | GPU (Metal) | CPU | Errores (WER con inserciones) |
|---|---|---|---|
| 10 s (9.3 s, 27 palabras) | 1.38 s | 2.64 s | 0 |
| 30 s (30.2 s, 84 palabras) | 1.83 s | 3.10 s | 0 |
| 30 s + 3 s de ruido al final | 1.86 s | 2.49 s | 0 |
| dos frases con pausas de 4-5 s (29 s) | 1.39 s | 2.49 s | 0 |

La primera transcripción después de bajar el motor tardó 8.3 s: Metal compila sus programas una vez por
ubicación del binario (luego 1.1-1.4 s).

Comparación de modelos (whisper-cli directo, 30 s con voz `Eddy` es_MX a 210 ppm + ruido rosa):

| Modelo | Tamaño | Tiempo | Errores / 84 |
|---|---|---|---|
| large-v3-turbo q5_0 | 574 MB | 1.68 s | 1 («actualicen» por «actualices») |
| large-v3-turbo q8_0 | 874 MB | 1.73 s | 1 |
| tiny q5_1 | 32 MB | 1.21 s | 22 |
| Parakeet TDT 0.6b v3 (MLX, solo Mac) | 2.3 GB en caché | 0.68 s | 0 |

Memoria: 907 MB de pico (`/usr/bin/time -l`).

## 3. Alucinaciones en silencio (por qué el VAD)

| Audio | Sin VAD | Con VAD (v5.1.2 y v6.2.0) |
|---|---|---|
| 30.25 s (cola de 0.25 s) | «…quedaron pendientes. **Gracias por ver el video.**» | texto exacto |
| frase + 4 s de ruido + frase + 5 s de ruido | «…por favor. **Gracias.**» | texto exacto |
| frase + 6 s de silencio digital | bien | bien |

Además, Rust no llama al motor con menos de 0.4 s o con audio en silencio (RMS < 0.0005).

## 4. Pruebas

- Rust (`cargo test --lib dictado`): descarga con servidor HTTP falso (huella, 404, cancelar a media
  descarga, motor + modelos completos, no vuelve a bajar lo listo, ejecutable alterado), remuestreo a 16 kHz
  (48/44.1/8 kHz y lo agudo que no cabe), WAV, limpieza del texto, GPU o CPU y argumentos, transcripción con
  un whisper-cli falso (sh en Mac, `.cmd` en Windows). Corren en la CI de los dos sistemas.
- Real (`#[ignore]`, arriba): motor y modelo de verdad; en Windows, con `PILAS_DICTADO_WAV` y
  `PILAS_DICTADO_TEXTO`.
- UI sin ventana (`node scripts/ui/dictado-test.ts`, en `npm test`): con getUserMedia y Web Audio
  simulados, grabando → transcribiendo → el texto en la caja, Esc, permiso negado, falta la descarga, nada
  entendido, insertar en el cursor y el atajo.
- Además se revisó la página real en Chrome headless con Rust simulado y un micrófono de Web Audio: las
  cuatro cajas, el atajo, Esc en la paleta, el aviso de descarga y el de permiso negado.

## 5. Prueba manual

### Mac
1. `git fetch && git checkout dictado && npm run tauri dev`.
2. Abre una tarea y pulsa el micrófono junto a Enviar. Debe salir el aviso «Para dictar, Pilas baja una vez…
   **551 MB**». Pulsa «Descargar»: avance en MB; prueba «Cancelar» una vez (vuelve al aviso) y luego descarga
   completo. Queda en `~/.pilas/motores/dictado/`.
3. Pulsa el micrófono: macOS pregunta «“Terminal” (o tu terminal) quiere acceder al micrófono» (en desarrollo el
   permiso es de la terminal; en la app empaquetada, de Pilas). Acepta.
4. Habla 10 s. El botón se pone rojo, con nivel y reloj. Vuelve a pulsarlo (o ⇧⌘M): «Transcribiendo…» y en
   1-2 s el texto aparece donde estaba el cursor, sin borrar lo que ya habías escrito y **sin enviarse**.
5. Prueba ⇧⌘M en la captura rápida (⌘K) y Esc mientras graba: tira la grabación y la paleta sigue abierta.
6. Con un modelo local cargado y trabajando, dicta otra vez: debe funcionar (si la GPU está llena, en CPU, un
   poco más lento).

### Windows (PC de Fabian)
1. `git fetch && git checkout dictado && npm run tauri dev`.
2. Configuración › Privacidad y seguridad › Micrófono: «Acceso al micrófono» y «Permitir que las aplicaciones
   de escritorio accedan al micrófono» encendidos.
3. Pulsa el micrófono en una tarea: aviso de 569 MB → «Descargar» (incluye «Revisándolo con Microsoft
   Defender…»). Queda en `%USERPROFILE%\.pilas\motores\dictado\`.
4. Pulsa el micrófono: WebView2 muestra su aviso «localhost:1420 quiere usar tu micrófono» → Permitir.
5. Dicta 10 s y 30 s como en Mac (Ctrl+Mayús+M). Anota cuánto tarda «Transcribiendo…».
6. Prueba real del motor en esa PC (anota tiempos y errores):
   ```
   cd src-tauri
   $env:PILAS_DICTADO_WAV="C:\ruta\a\un.wav"; $env:PILAS_DICTADO_TEXTO="lo que dice el audio"
   cargo test --lib dictado::tests::real -- --ignored --nocapture
   ```
   (WAV de 16 kHz, mono, 16 bits; si falta el motor, `$env:PILAS_PRUEBA_DESCARGAR=1`.)
7. Lo que no cambia: el motor local (Lemonade b1404) y sus modelos siguen igual; el dictado vive aparte.
