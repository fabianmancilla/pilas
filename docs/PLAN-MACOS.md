# Pilas en macOS sin romper Windows, más onboarding y proveedores (plan, 12 dic 2026)

Pedido de Fabian (12 dic): «que las características que funcionan con Windows se mantengan pero que se
adapte el funcionamiento a macOS también, y que haya un onboarding, inicialización de proveedores de
modelos, cuando se pueda cargar motores y modelos locales (sin LM Studio)… con las opciones de API por
una parte pero también de poder usar el CLI de Claude Code, poder configurar la API key de la suscripción
de z.ai, Codex, etc.» y «quiero que todo regrese al repo pero que el sistema siga funcionando en ambos
entornos, para poder seguir actualizando y trabajando ambos a la vez».

Es la «Compartir, fase 2» de `docs/DESARROLLO.md` (compilar y probar en macOS), más las partes de Mac de las fases 3–5
(empaquetado, firma, Office, modelos locales con Metal y escritorio) y un onboarding que hoy no existe.

## TLDR

- **Ya compila y arranca en macOS** (M4 Pro, 48 GB): `npm run tauri dev` compila en 1 min y abre Pilas.
  `cargo test --lib`: **165 de 168** pasan; las 3 que fallan dan por hecho rutas de Windows **en la propia
  prueba** (ver «Línea base»).
- **Lo que de verdad falta en Mac son 4 cosas del núcleo**: cerrar los procesos hijos (hoy, sin Job Object, quedan
  huérfanos), el PATH al abrirla desde Finder (no encontraría `node` ni `claude`), poder reabrir la ventana desde el
  Dock y los avisos (en Mac no hacen nada).
- **Modelos locales sin LM Studio ya existen, pero solo para Windows/AMD**: hay un solo motor fijo (ROCm
  gfx1151) y la memoria se lee con contadores de Windows. Para Mac hace falta el build oficial `macos-arm64`
  de llama.cpp, que **existe** para la misma versión b13146, y leer la memoria unificada.
- **Proveedores**: la llave de API en la fila de Equipo y Claude Code por CLI ya funcionan en las dos
  plataformas. Falta: **onboarding** de primera vez (hoy es solo un aviso en Inicio) y **OAuth desde la UI**
  (Codex/ChatGPT, Copilot, Kimi), que Pi 1.8.0 ya trae y hoy solo se alcanza con `login.cmd`, un script exclusivo
  de Windows.
- **Para trabajar en las dos a la vez**: una sola rama, todo lo de Mac detrás de `cfg`/`process.platform`,
  y **CI con Windows y macOS** (hoy no hay CI). Desde la Mac no se puede probar Windows. Cada fase
  necesita el CI verde y una prueba tuya en la PC.

## Principio: un repo, una rama, Windows intacto

1. **Nada de fork ni rama permanente para Mac.** Todo vuelve a `master`.
2. **Windows no cambia de comportamiento.** Lo de Mac entra:
   - en Rust: detrás de `#[cfg(target_os = "macos")]` / `#[cfg(unix)]`, junto a la rama `#[cfg(windows)]`
     que ya existe (hoy la rama `not(windows)` casi siempre es un *no-op*);
   - en TS: detrás de `process.platform === "darwin"`;
   - las constantes que hoy son únicas (`ENGINE` en `local.rs`, `CUA_DRIVER` en `tools-install.ts`) pasan a
     una tabla por plataforma; **la fila de Windows queda con los mismos bytes** (URL, SHA-256, rutas).
3. **Estado por máquina.** `~/.pilas/` (base de datos, `agent/auth.json`, `motores/modelos.json`, sesiones)
   vive en cada computadora y **no se sincroniza**: las llaves, los modelos dados de alta y lo medido de cada
   máquina son de esa máquina. Lo compartido es el repo.
4. **Fin de línea.** El índice está todo en LF (318 archivos) y no hay `.gitattributes`. Agregarlo antes de
   editar desde las dos: `* text=auto eol=lf`, `*.cmd *.bat *.ps1 text eol=crlf`, `*.sh text eol=lf`.

## Línea base medida (12 dic, en la Mac)

| Qué | Resultado |
|---|---|
| `npm ci` raíz / `engine` | 274 y 161 paquetes, sin errores |
| `npx tsc --noEmit` | exit 0 |
| `npm run tauri dev` | compila en 1 min (8 avisos de código sin usar en partes solo de Windows: `inbox.rs`, `pool.rs`) y queda corriendo |
| `cargo test --lib` | 165 ok · **3 fallan** · 23 ignoradas |
| Falla `changes::cambios_sin_aceptar_de_otras_en_un_repositorio` | rutas `C:\dev\pilas\…` escritas a mano en la prueba (`changes.rs:840`) |
| Falla `folders::sugeridas_por_su_ultima_actividad` | abre una carpeta para escribir su fecha; en Windows usa `FILE_FLAG_BACKUP_SEMANTICS` (`folders.rs:520`), en Mac no se puede |
| Falla `db::proyecto_con_carpeta_existente_y_duplicada` | da por hecho que `\` es separador (`db.rs:2956`); en Mac es un carácter válido de nombre |
| Herramientas | Node 22.22.3, Rust 1.98.1, `claude` 2.1.319 (`~/.local/bin`), `codex` 0.147.0 (`/opt/homebrew/bin`) |
| Releases verificadas con `gh api` | llama.cpp b13146: `llama-b13146-bin-macos-arm64.tar.gz` · cua-driver 0.52.0: `cua-driver-rs-0.52.0-darwin-arm64.tar.gz` (+ `.sigstore.json`) |

[HIPÓTESIS] Las 3 fallas son solo de la prueba y no del código, porque en Mac no hay letras de unidad ni `\`.
Hay que confirmarlo al corregirlas: `path_key` y la normalización de carpetas en `db.rs` podrían necesitar
su propia rama en Unix.

## Brechas por área

### A. Núcleo en macOS (bloquea el uso diario)

| # | Qué | Windows hoy | macOS hoy | Qué falta | Archivos |
|---|---|---|---|---|---|
| A1 | **Cerrar los procesos hijos** | Job Object: al morir Pilas mueren Pi, llama-server, embeddings y Vite | `jobs.rs` no hace nada: **quedan huérfanos** (Pi, el router de llama.cpp con un modelo de 20 GB cargado…) | grupo de procesos (`Command::process_group(0)`) + `killpg` al soltar y al salir; vigía de muerte del padre (en Mac no existe `PDEATHSIG`: un hilo con `kqueue NOTE_EXIT` o que el hijo vigile stdin) | `jobs.rs`, `proc.rs`, `local.rs`, `embed.rs`, `devserver.rs`, `local_bench.rs`; en TS `taskkill` → `process.kill(-pid)` en `claude-rpc.ts:338` y `claude-code.ts:56` |
| A2 | **PATH al abrir desde Finder** | hereda el PATH de Windows | una app abierta desde Finder/Dock **no ve** `/opt/homebrew/bin` ni `~/.local/bin`: no encuentra `node` (Pi), `claude` ni `codex`. Desde la terminal sí funciona | en `shellenv.rs`, rama macOS: leer el PATH del shell de login (`$SHELL -ilc 'printf %s "$PATH"'`) al arrancar | `shellenv.rs`, `pi.rs:402,487` |
| A3 | **Reabrir la ventana** | cerrar = ocultar a la bandeja; doble clic la abre | cerrar también oculta (`lib.rs:197`), pero **no hay `RunEvent::Reopen`**: el clic en el Dock no la trae; solo se puede desde el ícono de la barra de menús | manejar `Reopen`; ícono *template* monocromo para la barra de menús (hoy usa el ícono de la app a color, `tray.rs:179`) | `lib.rs`, `tray.rs` |
| A4 | **Avisos** | toasts nativos (WinRT) con clic a Inicio | `inbox.rs:292` no muestra nada (solo `eprintln`) | `tauri-plugin-notification` en la rama no-Windows; el clic abre Inicio | `inbox.rs`, `Cargo.toml` |
| A5 | **Pruebas** | 168 | 3 fallan | rutas de prueba por plataforma o `#[cfg(windows)]` en las que solo aplican ahí | `changes.rs`, `folders.rs`, `db.rs` |
| A6 | Arrancar con el sistema | registro `Run` + `StartupApproved` | sin verificar | probar el plugin de autostart (en Mac usa LaunchAgent) | `system.rs` |
| A7 | Atajo global, soltar carpetas | funcionan | sin verificar | probarlos; `docs/DESARROLLO.md` ya lo anota («soltar carpetas con Tauri») | `system.rs`, `folders.rs` |
| A8 | «Mostrar en carpeta» | `explorer.exe /select,` | falla | `open -R <ruta>` | `local.rs:1263` y afines |

### B. Modelos locales sin LM Studio, en Mac (Metal)

> 23 dic: el motor pasó de b13146 a b13656 y, en Mac con M3 o posterior, los modelos recomendados corren en Splash (`docs/MOTORES-LOCALES.md` §9.0).

Lo que ya existe (Windows, `docs/MOTORES-LOCALES.md` §9 y `docs/UX-EQUIPO.md` fase 3): router propio de
llama.cpp, registro `~/.pilas/motores/modelos.json`, «Dar de alta» con medición en 5 pasos, «Ajustar a
mano» y «Falta el motor» con descarga verificada. Todo eso se conserva; lo que cambia es:

| # | Qué | Hoy | Falta en Mac |
|---|---|---|---|
| B1 | **Motor** | una sola constante `ENGINE` = ROCm gfx1151 de Lemonade, `llama-server.exe` (`local.rs:49`) | tabla por plataforma: macOS arm64 = `ggml-org` b13146 `bin-macos-arm64` (oficial, Metal), con su SHA-256 fijo; binario sin `.exe` |
| B2 | **Descarga y revisión** | `curl.exe`, `C:\Windows\System32\tar.exe`, Microsoft Defender (`local.rs:1376–1459`) | `curl`/`tar` del sistema; en lugar de Defender, la huella SHA-256 (ya está), quitar `com.apple.quarantine` solo del binario verificado y `codesign -v` informativo. La regla de solo organizaciones oficiales (§4) se mantiene |
| B3 | **Memoria** | contadores PDH de la GPU por proceso (`gpumem.rs`) | en Mac todas las funciones devuelven `None`: «Dar de alta» supone **16 GB** (`local_bench.rs:331`) y elige un contexto equivocado; «Ahora» no muestra la memoria. Mac tiene memoria unificada: el presupuesto es el `recommendedMaxWorkingSetSize` de Metal (≈ ¾ de la RAM: ~36 GB aquí), y lo que usa cada proceso, `phys_footprint` (`proc_pid_rusage`). **Hecho en la rama `f3-memoria-mac`** (`platform/macos.rs`, `mod mem`): el presupuesto es el `recommendedMaxWorkingSetSize` de Metal, leído con `objc2` (ya estaba) y el framework del sistema, sin crates nuevos: en la M4 Pro de 48 GB da **38 338 MB** (78 %, no ¾); sin Metal, `iogpu.wired_limit_mb` o 2/3 de la RAM hasta 32 GB y ¾ arriba (36 864 aquí, −4 %). Por proceso: `phys_footprint` **más los `.gguf` mapeados** (con `mmap`, los pesos que usa la GPU no entran ni en la huella ni en lo residente: medido con un `MTLBuffer` sobre un archivo mapeado). Todos los programas: «In use system memory» del acelerador (`ioreg`). Margen para decidir si cabe: 4 GB en Mac (2 en Windows) |
| B4 | **Ajustes medidos** | MTP, DFlash2 y n-gramas medidos en ROCm | volver a medirlos en Metal. Ya sale solo: el registro y lo medido viven en `~/.pilas` de cada máquina. Solo hay que revisar que las banderas (`-fa`, `-ngl`, `--spec-type`) sean las de Metal |
| B5 | Carpetas de modelos | `~/.lmstudio/models`, `~/.cache/huggingface/hub`, `~/.pilas/modelos` (`local_found.rs:52`) | funcionan igual en Mac (la mención de `D:\LLMs` es solo de la UX) |
| B6 | NPU (FastFlowLM) | Windows/AMD | no aplica en Mac |
| B7 | MLX | — | [HIPÓTESIS] en Apple Silicon puede escribir más rápido que llama.cpp; fuera del alcance inicial. Primero llama.cpp, que reutiliza todo lo que ya existe |

### C. Onboarding y proveedores (vale para las dos plataformas)

Lo que ya hay:
- llave de API en la fila de Equipo › Modelos, probada con una respuesta de una palabra y quitada si el proveedor la
  rechaza (`engine/helpers/provider-key.ts`), para 10 proveedores (`Team.tsx:45`);
- aviso de primera vez en Inicio (`Home.tsx:683`) y «Conecta un proveedor» arriba en Equipo;
- Claude Code CLI como quien hace la tarea (`engine/workers/claude-rpc.ts`, `docs/UX-EQUIPO.md` fase 4);
- z.ai con la llave del Coding Plan (`zai`), cupo de peticiones en Ajustes y cuenta como «plan», no como
  pago por uso (`billing.rs:17`);
- `login.cmd <proveedor> [account]` para lo que pide más que una llave. **Solo Windows.**

| # | Qué falta | Detalle |
|---|---|---|
| C1 | **Onboarding de primera vez** | Asistente en lugar del aviso: bienvenida → «¿con qué vas a trabajar?» con tres grupos: **suscripciones** (Claude Code, ChatGPT/Codex, z.ai Coding Plan, Copilot, Kimi), **llaves de API** y **en esta computadora** (locales). Cada opción se prueba ahí mismo y la primera que funciona queda como predeterminada. Detecta si `claude` y `codex` están instalados y con sesión. En Mac, además, guía los permisos de Accesibilidad y Grabación de pantalla, solo si se activa el escritorio. **Hecho en la rama `f2-primera-vez`** (sin los permisos de Mac, que van con D1): una sola pantalla (`views/Welcome.tsx`) que se abre sola al arrancar sin ningún modelo de Pi; Claude Code se detecta con `claude auth status --json` y Codex con `codex login status` (ninguno gasta: no se les manda un mensaje); «Conectar» es el mismo de Equipo (`components/ProviderConnect.tsx`). Con solo un CLI no basta: el predeterminado, los títulos y las retrospectivas son de Pi (`work/onboarding.ts`), así que «Empezar» pide un modelo. Probar con `PILAS_HOME` (docs/DESARROLLO.md) |
| C2 | **OAuth desde la UI** | Pi 1.8.0 ya trae OAuth para `openai-codex`, `openai-chatgpt` (es el OAuth del proveedor `openai`), `github-copilot`, `kimi-coding`, `xai`, `openrouter` y `meta` (verificado en `engine/node_modules/@earendil-works/pi-ai/dist/auth/oauth/`). Falta un helper como `provider-key.ts` con `op: "oauth"` que abra el navegador (servidor de callback o código de dispositivo) y una fila «Iniciar sesión» en Equipo. **Sustituye a `login.cmd` en las dos plataformas** |
| C3 | Anthropic por OAuth | **Se queda fuera a propósito**: `docs/DESARROLLO.md` decidió que Pilas no reutiliza tokens OAuth de Claude en Pi; Claude con suscripción va por el CLI. La UI lo dice así |
| C4 | **z.ai** | Ya funciona con la llave del Coding Plan. Falta: ofrecer `zai-coding-cn` (plan de China, otro endpoint) en la misma fila; un texto que diga «la llave de tu Coding Plan, no la de pago por uso»; avisar que los `*-highspeed` no entran en el plan (docs/DESARROLLO.md) |
| C5 | **Codex** | Dos caminos (ver «Decisiones»): **(a)** `openai-codex` por OAuth **dentro de Pi**: los modelos GPT con tu plan de ChatGPT usan la memoria, los skills, el guardián y los turnos de Pilas; es C2 y `billing.rs` ya lo cuenta como plan. **(b)** **Codex CLI como quien hace la tarea**, igual que Claude Code. **Hecho en la rama `f2-codex-cli`** (detalle, pruebas y riesgos en `docs/CODEX-CLI.md`): `engine/workers/codex-rpc.ts` traduce `codex exec --json` al RPC de Pi, un proceso por mensaje y `exec resume` para seguir. Corrección al supuesto de arriba: codex-cli 0.147 **sí** tiene hooks PreToolUse (comandos, `apply_patch` y MCP), pero solo corren con `--dangerously-bypass-hook-trust` y fallan abiertos. Por eso los permisos van en tres capas: (1) el guardián de Pilas por el hook; (2) el sandbox de Codex como piso: mirar → `read-only`; estricto, seguro y auto → `workspace-write` con red (Fabian, 12 dic), **nunca** `danger-full-access`; aprobación `never`; (3) un canario en SessionStart y vigilancia que detiene la tarea si una herramienta no pasó por el hook. `codex_status` → `{installed, version, loggedIn}` para C1 |
| C6 | Claude Code en Mac | El código ya busca `claude` en Unix (`pi.rs:487`); funciona en cuanto se corrija A2 |

### D. Otras funciones que hoy son solo de Windows

| # | Qué | Hoy | En Mac |
|---|---|---|---|
| D1 | **Control del escritorio** (cua-driver) | `desktop.ts:33` se apaga si no es `win32`; el paquete es el zip de Windows (`tools-install.ts:28`) | **Hecho en la rama `f4-escritorio-mac`** (decisión 6): `tools-install.ts` tiene una fila por plataforma; la de Windows conserva sus bytes y la de macOS es `cua-driver-rs-0.52.0-darwin-universal-binary.tar.gz` (SHA-256 `592fdba2…d38b` de checksums.txt, comprobado al bajarlo; binario universal arm64+x86_64 firmado por Cua AI, Developer ID YCK386LBJ7), extraído con `/usr/bin/tar` y sin cuarentena después de la huella. En Mac el servidor corre `cua-driver mcp --direct` con `CUA_DRIVER_EMBEDDED=1`: sin eso, `mcp` lanza `/Applications/CuaDriver.app` (ruta fija en su `bundle.rs`) y comparte su socket con cualquier otra copia; embebido, nunca abre diálogos y los permisos los recibe el **proceso responsable** (Pilas, o la terminal desde la que se abrió en desarrollo; fuente: `Skills/cua-driver/EMBEDDING.md` del release). `desktop_permissions` (platform/mod.rs) los lee sin diálogo con `AXIsProcessTrusted()` y `CGPreflightScreenCaptureAccess()` y dice a qué app se los da macOS; Ajustes › Control del escritorio abre el panel exacto. Si una herramienta falla por permisos, el modelo recibe un aviso que apunta a Ajustes. Pruebas: `engine/scripts/escritorio-test.ts` (`--red` baja el real) y `scripts/ui/escritorio-mac-test.ts` |
| D2 | **Office** (skill `office`) | `office.ps1` + COM: el Office instalado recalcula, llena índices y dibuja las páginas | **Decidido (Fabian, 12 dic, decisión 5)**: crear y editar con Python igual que en Windows; lo que Python no puede lo hace **Microsoft Office para Mac por AppleScript** (`scripts/office_mac.py`). **Hecho en la rama `f4-office-mac`** (detalle, sandbox, qué mide `pptx_check` y la prueba manual en `docs/OFFICE.md` › macOS): `run.mjs` arma el Python en Mac (probado), el puente AppleScript está construido y probado con un osascript falso; la prueba con Office real la hace Fabian (Excel en su Mac; Word y PowerPoint, en una Mac que los tenga) |
| D3 | **Pruebas de UI** (`scripts/ui/`) | CDP en el puerto 9223 de WebView2, `bandeja.ps1` | WKWebView no expone CDP: **las pruebas de UI por CDP solo corren en Windows**. En Mac, la verificación visual es manual o con otra herramienta. Hay que tenerlo en cuenta al repartir el trabajo entre máquinas |
| D4 | `login.cmd` | Windows | lo reemplaza C2; mientras tanto, un `login.sh` equivalente |
| D5 | Shell del agente | Git Bash + PowerShell; `shellenv.rs` arregla MSYS | zsh/bash nativos; `policy.ts` ya entiende bash. Nada que hacer salvo probar «solo mirar» con zsh |

### E. Empaquetado y firma (fases 3–5 de `docs/DESARROLLO.md`)

- Llevar `engine/` y Node como recursos de Tauri. Hoy la app usa el `engine/` del repo y el `node` del PATH.
- `.dmg` para Mac. **Firma de Apple Developer + notarización**: sin ella, Gatekeeper bloquea la app y los permisos
  de Accesibilidad y Grabación de pantalla (D1) se pierden con cada build.
- GitHub Actions con instaladores de las dos plataformas (`docs/DESARROLLO.md` ya lo prevé).
- El `identifier` es `com.efeemece.pilas` (antes `com.fabia.pilas`, cambiado el 12 dic). En Windows, WebView2 guarda lo de la ventana en `%LOCALAPPDATA%\<id>\EBWebView`: al arrancar, si la del id actual no existe, se adopta la del anterior (`platform/windows.rs › adopt_webview_data`; agregar a `OLD_IDENTIFIERS` si vuelve a cambiar); en Mac define el `~/Library/Application Support/<id>`, la caché
  de WebView y los permisos. Cambiarlo después hace que se pierdan, así que conviene decidirlo antes de la
  primera build firmada.

## Cómo trabajar en las dos máquinas a la vez

- **CI primero (F0)**: GitHub Actions con `windows-latest` y `macos-latest` corriendo `npx tsc --noEmit`,
  `cargo test --lib` y las pruebas de `engine/scripts/*-test.ts` (`policy-test`, `guard-test`, `retro-test`).
  Así un cambio hecho en la Mac que rompa Windows (o al revés) se ve en minutos.
- **Lo que el CI no cubre**: las pruebas `--ignored` con Pi real y modelos (gastan tokens o necesitan la GPU de
  tu PC), los motores ROCm/Metal reales y las pruebas de UI por CDP. Esas se corren a mano en la máquina que
  corresponde antes de dar una fase por buena.
- **Sincronizar**: `git pull --rebase` al empezar en cada máquina y commits chicos por pieza. Las dos sesiones no
  deben editar a la vez los mismos archivos grandes (`local.rs`, `Team.tsx`).
- **`~/.pilas` no se copia** entre máquinas (llaves, rutas de modelos y medidas son de cada una).

## Fases propuestas

| Fase | Qué | Criterio de «hecho» | Dónde se prueba |
|---|---|---|---|
| **F0** | `.gitattributes` + CI con las dos plataformas + las 3 pruebas en verde | CI verde en `windows-latest` y `macos-latest` | CI |
| **F1** | Núcleo Mac: A1–A4, A6–A8 | En Mac: abrir desde Finder, correr una tarea con un modelo de nube y otra con Claude Code; salir y comprobar con `pgrep` que no queda ningún proceso de Pilas; cerrar y reabrir desde el Dock; recibir un aviso. En Windows: los mismos criterios de F1/F2 del plan, sin cambios | Mac + tu PC |
| **F2** | Onboarding y proveedores: C1, C2, C4, C5 (a) y (b), D4 | Con un `~/.pilas` nuevo (`lanzar-prueba.mjs --primera-vez` en Windows; en Mac, `PILAS_HOME` aparte o un usuario de prueba), conectar z.ai, ChatGPT/Codex por OAuth y Claude Code desde el asistente, y correr una tarea con cada uno | las dos |
| **F3** | Locales en Mac: B1–B4 | En Mac: «Falta el motor» → descargar → dar de alta un GGUF ya presente → tarea con `local/<id>`; al salir, 0 `llama-server`. En Windows: `motor_local_real` sigue verde | Mac + tu PC |
| **F4** | Escritorio (D1) y Office (D2) en Mac | según lo que se decida | Mac |
| **F5** | Empaquetado, firma, notarización e instaladores (E). **En pausa (14 dic): sin cuenta de Apple Developer no se empaqueta para distribución (decisión 7)** | `.dmg` firmado que abre en otra Mac | CI + Mac |

## Estado (rama `plataformas`)

| Fase | Estado |
|---|---|
| F0 | Hecha (12 dic): `.gitattributes`, `npm run setup/doctor/test`, mínimos Node 22.18 / Rust 1.92, CI Windows + macOS en verde; Fabian compiló y abrió el `.exe` en su PC sin cambios |
| F1 | En curso. Hecho: A1 procesos (Job Objects movidos a `platform/windows.rs`; en macOS grupos de procesos + vigía, probado con salida normal y `kill -9`), A2 PATH del shell de login al abrir desde Finder, A3 reabrir desde el Dock, A4 avisos con `tauri-plugin-notification` (solo macOS), A8 «mostrar en carpeta» (`open -R`), ícono *template* de la barra de menús (`icons/tray-template.png`), A6 arrancar con macOS (LaunchAgent `com.efeemece.pilas` con `--bandeja`; probado con HOME temporal, nunca en `~/Library`), atajo ⌘⇧Espacio por defecto (⌃⌥Espacio ya es de macOS), A7 soltar de Finder (`dragDropEnabled` sigue apagado: encendido, wry se queda con todo arrastre y rompe el de tareas; se envuelve `performDragOperation:` de la vista, `platform/macos.rs`). Falta: probar a mano A3/A4/A6/A7 y el ícono |
| F3 (B1, B2, B4) | Hecho en la rama `f3-motor-mac`: la tabla de motores en `local.rs` elige por plataforma (Windows: la misma fila de Lemonade b1404; Mac con Apple Silicon: `ggml-org` b13146 `bin-macos-arm64`, Metal, SHA-256 del tar.gz y de `llama-server` fijos; Mac con Intel: sin motor, el x64 oficial no trae Metal). Descarga con `/usr/bin/curl` y `/usr/bin/tar`, huella antes de extraer y del binario después, cuarentena quitada solo de lo verificado y `codesign -v` anotado (`platform/{windows,unix,macos}.rs`). Banderas sin cambio: `-ngl 99`, `-fa on`, `--spec-type` valen en Metal (no hay variables de ROCm). Probado en la M4 Pro con Qwen3 0.6B: `motor_local_real` (descarga por Pilas, router, respuesta, 0 `llama-server` al final) y `dar_de_alta_real` (los 5 pasos). Falta: B3 (memoria) y la prueba a mano en la app |

## Estructura: núcleo común + una carpeta por plataforma (decisión de Fabian, 12 dic)

«Dos apps distintas» que cada quien compila según su sistema, con las funciones escritas una sola vez:

```
src/                      interfaz React            — común
engine/                   Pi + extensiones           — común (lo exclusivo de un SO, en engine/platform/)
src-tauri/src/            núcleo de Rust             — común; no lleva #[cfg(windows)] sueltos
src-tauri/src/platform/
  mod.rs                  la interfaz: qué le pide el núcleo al sistema
  windows.rs              lo que hoy está regado en #[cfg(windows)] (se MUEVE, no se reescribe)
  macos.rs                lo nuevo para Mac
src-tauri/tauri.windows.conf.json · tauri.macos.conf.json   configuración propia de cada app (Tauri los mezcla solo)
```

- La interfaz de `platform/` reúne lo que hoy se resuelve por SO: atar y cerrar el árbol de procesos
  (`jobs.rs`), avisos (`inbox.rs`), memoria de la GPU (`gpumem.rs`), motor local fijo y su descarga y
  revisión (`local.rs`), el entorno y el PATH (`shellenv.rs`), el ícono de la bandeja (`tray.rs`),
  arrancar con el sistema (`system.rs`), «mostrar en carpeta», el binario de Claude (`pi.rs`) y el
  paquete de cua-driver (`tools-install.ts`).
- Cada plataforma compila **solo su archivo** (Rust lo hace con `#[cfg]` en el `mod`), y `npm run app`
  produce la app del sistema donde se corre.
- Windows no cambia de comportamiento: su código se mueve tal cual a `platform/windows.rs`. Lo confirma la
  CI en `windows-latest` y tu prueba en la PC.
- Se descartó tener dos copias completas, porque cada cambio habría que hacerlo dos veces y divergen.

## Decisiones de Fabian (12 dic)

1. **Ramas: «un solo desarrollo»**, con la posibilidad de una rama por entorno promovida desde una rama de
   desarrollo. Propuesta técnica para cumplirlo sin que los entornos se separen:
   - **`develop`**: la única rama donde se trabaja, desde las dos máquinas. Cada pieza entra por PR con el CI
     verde en Windows y macOS.
   - **`estable-windows` y `estable-macos`**: no son ramas de trabajo, sino **marcadores** del último commit de
     `develop` probado a mano en esa máquina. Se promueven solo con *fast-forward*
     (`git push origin <sha>:estable-macos`), nunca con commits propios. Así siempre es el mismo código y cada
     entorno sabe «hasta dónde está probado aquí».
   - **`master`**: el commit que ya está en las dos ramas estables (lo que se compartiría o empaquetaría).
   - Por qué no ramas por entorno con código propio: con `cfg` el código ya distingue la plataforma. Si cada
     rama recibiera commits propios, divergirían, y cada función nueva tendría que pasarse a mano de una a otra.
2. **Codex: los dos desde el principio**, (a) OAuth dentro de Pi y (b) Codex CLI como quien hace la tarea.
   Los dos en F2; en (b), el mapeo de permisos al sandbox de Codex es la parte delicada.
3. **Orden**: F1 → **F2 (onboarding y proveedores)** → F3 (locales en Mac).
4. **Escritorio y Office en Mac (F4)**: esperan hasta terminar F1–F3.
5. **Office en Mac (D2, 12 dic)**: crear y editar con Python como en Windows; lo que Python no puede
   (recalcular fórmulas, llenar campos e índice de Word, medir el diseño real de las diapositivas en
   `pptx_check`, exportar PDF, dibujar páginas a PNG, convertir `.ppt/.xls/.doc`) lo hace **el Microsoft
   Office para Mac instalado, por AppleScript** (osascript). Fabian acepta que es más frágil que COM y que
   cada usuario dará el permiso de Automatización (y el acceso a los datos de Office) la primera vez.
6. **Escritorio en Mac ya** (12 dic): construir el control del escritorio con una guía de permisos (Accesibilidad y
   Grabación de pantalla) y probarlo en su Mac, sabiendo que, hasta tener la app firmada (F5), macOS pierde esos
   permisos en cada compilación y hay que volver a darlos. En desarrollo (`npm run tauri dev`) el permiso es de la
   terminal desde la que se abre Pilas, que no cambia al recompilar.
7. **F5 en pausa (14 dic)**: Fabian aún no tiene cuenta de Apple Developer, así que no se empaqueta para
   distribución (ni `.dmg` firmado y notarizado ni instaladores). En Mac, Pilas se usa desde el repo
   (`npm run tauri dev`). Se retoma cuando exista la cuenta; lo de la sección E sigue siendo el plan.
8. **Claude Code sin la configuración personal (14 dic)**: cuando Pilas lanza Claude Code (el trabajador y la
   herramienta `claude_code`), no carga nada de `~/.claude` (hooks, permisos, skills, MCP, plugins) ni un
   `CLAUDE.md` de la carpeta personal o de carpetas arriba del proyecto; sí el `CLAUDE.md` del proyecto.
   Cómo: `engine/lib/claude-config.ts`.
