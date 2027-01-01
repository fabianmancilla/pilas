# Motores locales en esta computadora (medido el 10 dic 2026)

Equipo: Ryzen AI Max+ 392 (Strix Halo), Radeon 8060S gfx1151, NPU XDNA2; 32 GB para la GPU + 32 GB de RAM para Windows (commit límite 69.6 GB); driver Adrenalin 32.0.22032.16001; Windows 11 Home. Un motor y un modelo a la vez, con LM Studio cerrado.

Scripts en `bench/motores/`. Cada uno escribe sus resultados ahí mismo, en archivos `.jsonl` que git ignora; los datos crudos de las mediciones de abajo no están en el repo, solo sus conclusiones:
- `banco.mjs` corre `llama-bench`. No arranca si el commit libre no alcanza (tamaño del modelo × 1.1 + 8 GB) y registra la memoria mínima, el pico de la GPU y los eventos del driver (TDR 4101, 141, 117, amdkmdag). Escribe en `resultados.jsonl`.
- `estres.mjs` arranca el servidor del motor (o usa uno ya arrancado) y le manda peticiones reales durante N minutos: prompt de unos 6.7K tokens, distinto cada vez para que la caché no ayude, más 256 de respuesta, en streaming. Corta 1 de cada 5 a los 2 s y comprueba que la siguiente responda, reinicia el servidor N veces y mide la lectura del prompt (tokens ÷ tiempo al primer token) y la escritura desde el cliente, que sirve igual para cualquier motor. Escribe en `estabilidad.jsonl`.
- `por-modelo.mjs` compara motores con el mismo modelo: textos cortos, una edición, lectura larga y una conversación de agente de 6 turnos que reutiliza lo ya leído. De ahí sale la tabla del 25 dic (§6). Escribe en `por-modelo.jsonl`.

## 1. Banco con llama-bench (pp2048 / tg128, en tok/s; 3 repeticiones, `-fa 1 -ngl 99`)

| Modelo | Vulkan (b13146) | Vulkan con 16K de contexto | ROCm Lemonade (b1404) | ROCm con 16K |
|---|---|---|---|---|
| LFM3 1.7B q4_k_m (pp512) | 4131 / 151 | — | 5281 / 146 | — |
| Qwen3.8-27B super-adapter Q4_K_M (denso, 16.8 GB) | 305 / 12.9 | 238 / 12.0 | **368** / 12.8 | **316** / 11.8 |
| Inkling-2-Mini-3D-Coder Q4_K_M (MoE, 17.5 GB) | 654 / 40.6 | **525 / 35.1** | **804 / 43.8** | 371 / 32.0 |
| GLM-4.7-Flash Q6_K (24.6 GB) | 283 / 54.4 | **20 / 9.8** ⚠ | **858** / 55.5 | **184 / 36.7** |
| Qwen4-35B-A3B UD-IQ3_XXS (28.7 GB) | 1210 / 52.4 | 814 / 47.3 | 1227 / 51.6 | **1000** / 45.6 |

El build ROCm **oficial** de llama.cpp (b13146, `win-rocm-10.0`) no ve la GPU (`--list-devices`: ninguno), porque le faltan rocBLAS y hipBLASLt, y corre en el procesador sin avisar: LFM3 a 794 / 63. No sirve.

## 2. Estabilidad con el servidor (8 min de carga, cortes y 2 reinicios)

| Motor y modelo | Peticiones | Fallas | Cortes recuperados | Lectura (tok/s) | Escritura (tok/s) | Arranque | Commit libre mínimo | Eventos del driver |
|---|---|---|---|---|---|---|---|---|
| llama.cpp Vulkan · Qwen4-35B-A3B | 57 | 0 | 11/11 | 1023 | 46.4 | 21–25 s | 11.7 GB | 0 |
| llama.cpp ROCm · Qwen4-35B-A3B | 59 | 0 | 11/11 | 1130 | 48.0 | ~20 s | 12.0 GB | 0 |
| llama.cpp Vulkan · GLM-4.7-Flash | 9 | 0 | 1/1 | 100 | 17.7 | 14–15 s | 21.9 GB | 0 |
| llama.cpp ROCm · GLM-4.7-Flash | 41 | 0 | 8/8 | 543 | 44.3 | 13–14 s | 15.9 GB | 0 |
| **Strata** 0.2.29 (q4-lite 0.1.76 hip) · Qwen4-35B-A3B | 47 | 0 | 9/9 | 1062 | 45.4 | 49–51 s | 14.0 GB | 0 |
| **Strata** 0.2.29 (inkling 0.1.73) · Inkling-2-Mini-3D-Coder | 36 | 0 | 7/7 | **1270** | 25.1 | 57 s | 14.9 GB | 0 |
| llama.cpp Vulkan · Inkling (3 min) | 11 | 0 | — | 548 | 35.0 | — | — | 0 |
| llama.cpp ROCm · Inkling (3 min) | 12 | 0 | — | 629 | 35.0 | — | — | 0 |
| **FastFlowLM** 1.0.15 (NPU) · lfm3:1.7b | 22 | 0 | 4/4 | 544 | 34.5 | 3–4 s | 44.5 GB | 0 |
| llama.cpp Vulkan · LFM3 1.7B (2 min) | 36 | 0 | — | 3799 | 135.1 | — | — | 0 |

Medido desde el cliente con el mismo método, llama.cpp Vulkan con Qwen4 dio 1049 / 48.2: coincide con lo que reporta el propio motor (1055 / 48.2), así que el método es fiable.

## 3. Motores independientes

| Motor | Resultado en este equipo |
|---|---|
| **Strata** (Niko1221) | **Funciona y fue estable**: 0 fallas, cortes recuperados y reinicios bien. Portátil sin instalador: `strata-control` 0.1.78, que baja su motor firmado. Con Qwen4-35B-A3B rinde lo mismo que llama.cpp al leer el prompt y ~6 % menos al escribir. Con Inkling lee el prompt **2× más rápido** (1270 contra 629 en ROCm) pero escribe **28 % más lento** (25 contra 35). Arranca 2–2.5 veces más lento (50–57 s). Solo sirve las familias que conoce (Qwen4-35B-A3B, Inkling 2 Mini, Qwen3.8-Flash-Next, DeepSeek); para Qwen4 escribe una vista del modelo de 16.7 GB en disco. Ojo: ignora `STRATA_DATA_DIR` para su estado (`%LOCALAPPDATA%\Strata`). |
| **Gufo** (gufo-org v0.41.0) | **Windows Defender lo bloquea**: el zip oficial da `ERROR_VIRUS_INFECTED`. No lo desbloqueé; seguramente es un falso positivo, pero decidirlo te toca a ti. |
| **Gufo-win** (jaacMusic v0.8.0) | **No sirve con tus modelos**: exige el chat template exacto de Qwen3.8-27B y tu super-adapter trae otro («chat template SHA-256 is not a recognized pinned version»). No acepta Inkling ni tu Qwen4 IQ3_XXS. |
| **Halogen** y **Halogen-flash** (peonist-ai) | **No viables**: el motor es cerrado y solo existe como contenedor de Linux (KFD), no corre en WSL2 y usa pesos propios. |
| **FastFlowLM** (NPU) | **Funciona y fue estable**: 0 fallas, arranca en 4 s y casi no ocupa memoria. Es 4–7 veces más lento que la GPU con el mismo modelo chico, pero deja la GPU libre. |

## 4. De dónde salió cada cosa (auditoría del 10 dic)

Verificar el SHA-256 solo prueba que el archivo es el que el autor subió, no que sea seguro. Por eso también se revisaron el origen, la firma digital, Defender y lo que cada programa dejó instalado.

| Origen | Quién publica | Firma | Defender | Qué se hizo |
|---|---|---|---|---|
| `ggml-org/llama.cpp` (Vulkan b13146) | organización oficial de llama.cpp, desde 2023 | sin firma (normal en ese proyecto) | limpio | **se queda** |
| `lemonade-sdk/llamacpp-rocm` (b1404 gfx1151) | Lemonade, proyecto de AMD (6.4K ★; la organización no está verificada en GitHub) | sin firma | limpio | **se queda** |
| `ROCm/FastFlowLM` (1.0.15) | organización ROCm de AMD (desde 2016) | **firmado por AMD** (Authenticode válido) | limpio | **se queda** |
| `gufo-org/gufo` (v0.41.0) | organización creada en agosto de 2026, sin verificar | — | **Trojan:Win32/Suschil!rfn (grave)**, bloqueado y eliminado por Defender; nunca se descomprimió ni se ejecutó | borrado |
| `Niko1221/Strata` (control 0.1.78 + motores que baja él solo) | cuenta personal creada en septiembre de 2026, con ~60K ★ en 2.5 meses (señal de estrellas infladas) | sin firma | limpio | **borrado** (motor, estado en `%LOCALAPPDATA%\Strata` y la vista de 16.7 GB) |
| `jaacMusic/gufo-win` (v0.8.0) | cuenta personal, 7 ★ | sin firma | limpio | borrado (se ejecutó una vez y falló al cargar el modelo en 0.07 s) |
| ROCm oficial de llama.cpp (b13146) | `ggml-org` | sin firma | limpio | borrado (no ve la GPU) |

Después de probar, nada quedó corriendo ni registrado para arrancar con Windows: sin procesos de esas carpetas, entradas en Run, tareas programadas, servicios, cambios al PATH ni exclusiones nuevas en Defender. El escaneo de Defender (firmas del 10 dic) sobre `~/.pilas/motores` y `%LOCALAPPDATA%\Strata` salió limpio antes de borrarlos. Tus GGUF de Qwen4 siguen intactos: el enlace duro que usó Strata se quitó y el archivo original quedó con un solo enlace.

**Regla para Pilas:** solo descarga motores de organizaciones oficiales y conocidas (ggml-org, AMD/ROCm, lemonade-sdk), con versión y SHA-256 fijos. Antes de proponer un motor de una cuenta personal o una organización nueva, revisa la antigüedad, la firma y Defender, y pregúntale al usuario.

**Excepción, decidida por el usuario el 25 dic:** Strata, solo para los modelos en los que gana con claridad en este equipo (hoy, NemoChonk Nano). Lo de la tabla sigue siendo cierto, así que va con candados: versión y SHA-256 fijos, Defender antes de usarlo, sin permiso para descargar ni actualizarse, y aparte de cualquier Strata instalado (§9.0.1).

## 5. Decodificación especulativa con MTP embebido (sin descargas)

Qwen3.8-27B (super-adapter) y Qwen4-35B-A3B (unsloth) traen capas `nextn` (MTP) dentro del GGUF. Se activan con `--spec-type draft-mtp` en `llama-server`. El modelo propone varios tokens y el grande los verifica de una sola vez. Escritura en tok/s con 4 peticiones fijas (código, prosa, refactor, lista), 400 tokens, greedy (`spec.mjs`, que escribe en `spec.jsonl`):

| Modelo | Motor | Sin MTP | Con MTP | Aceptación |
|---|---|---|---|---|
| Qwen3.8-27B Q4_K_M (denso) | Vulkan | 12.5–13.0 | **28.4** (23–36) · 2.2× | 66 % |
| Qwen3.8-27B Q4_K_M | ROCm | ~12.8 | 25.1 (21–32) | 67 % |
| Qwen4-35B-A3B UD-IQ3_XXS | Vulkan | 44.6 | 64.0 (45–87) · +43 % | 56 % |
| Qwen4-35B-A3B UD-IQ3_XXS | ROCm | 46.6 | **73.1** (57–98) · +57 % | 58 % |

La ganancia depende del contenido: es mayor en código y texto estructurado, y menor en prosa libre.

**Calidad.** En greedy, el texto con MTP es idéntico al de sin MTP hasta que dos tokens casi empatan. Ahí la verificación en lote redondea distinto y se elige el otro. Todas las divergencias medidas fueron en empates: 0.501 contra 0.498, 0.535/0.422, 0.472/0.468, 0.544/0.429, 0.424/0.404, 0.381/0.316 y un caso de 0.652/0.348 en IQ3_XXS. Cambiar de Vulkan a ROCm **sin** MTP diverge en esos mismos puntos (por ejemplo, el mismo 0.629/0.371), así que MTP no altera la salida más que cambiar de motor. Cada configuración es determinista: MTP contra MTP y base contra base dieron textos idénticos. Con temperatura mayor que 0, la distribución que se muestrea es la del modelo grande.

Conclusión: **activar MTP en todo modelo que lo traiga**. En Qwen4, ROCm con MTP es lo mejor (73 tok/s). En Qwen3.8-27B, Vulkan con MTP (28 tok/s).

### 5.1 Profundidad, n-gramas y carga (10 dic, sin descargas)

- **Tu Qwen4 ya trae el MTP actualizado del 7 dic.** El shard 1 tiene el SHA-256 `baf836c6…`, así que no hace falta bajar el MTP aparte.
- **Profundidad (`--spec-draft-n-max`):**
  - Qwen4 en ROCm: n=1 da 65.5 tok/s (aceptación 80 %), **n=2 da 74.0 (70 %)**, n=3 da 73.1 y n=4 da 70.1 (48 %). Se usa **2**, que es lo que recomienda unsloth.
  - Qwen3.8-27B en Vulkan: n=2 da 26.4, **n=3 da 28.4**, n=4 da 24.8 y n=5 da 23.4. Se usa **3**.
- **GLM-4.7-Flash con n-gramas** (`--spec-type ngram-mod --spec-ngram-mod-n-match 24 --spec-ngram-mod-n-min 48 --spec-ngram-mod-n-max 64`, ROCm): pasa de 48.0 a **54.7 tok/s (+14 %)**, con texto **idéntico byte a byte** en las 4 pruebas. No requiere borrador.
- **MTP más n-gramas en Qwen4:** 68.8, peor que solo MTP (73.1). No se combinan.
- **Carga con MTP** (8 min, prompt de ~6.7K, `-c 16384`, cortes y 2 reinicios):
  - Qwen4 ROCm con MTP: 63 peticiones, 0 fallas, 12/12 cortes recuperados, lectura 1096 y **escritura 57.1** (sin MTP eran 48.0), sin eventos del driver. El commit libre mínimo bajó a **9.3 GB** (sin MTP eran 12.0), porque MTP usa unos 3 GB más.
  - Qwen3.8-27B Vulkan con MTP: 21 peticiones, 0 fallas, 4/4 cortes recuperados, lectura 269 y escritura 24.9. Commit libre mínimo de 20.8 GB.

Falta probarlo en paralelo (`-np` mayor que 1): el issue #33673 reporta fallos de MTP con profundidad 2 o más y dos slots. Por ahora, `-np 1` con MTP.

**Qué no conviene, por perder calidad o no rendir:**
- Q4_0 o MXFP4 en vez de K-quants: el KLD sube unas 2.5 veces y gfx1151 no tiene FP4 por hardware.
- Caché KV en q8_0: el KLD es de alrededor de 6e-4, una pérdida pequeña pero real. Úsala solo si falta memoria.
- Qwen4 en la NPU: son 45 GB y da 15 tok/s.
- `--repack`: no hace nada con `-ngl 99`.

**Origen del Qwen3.8-27B:** el GGUF es de `netprojects` (organización de HF creada el 21 nov 2026, 1 like) y convierte el fine-tune `harness-hub/Qwen3.8-27B-super-adapter` (16 nov 2026). Las dos son fuentes recientes. El GGUF son datos y la plantilla de chat se interpreta en un entorno aislado (minja), así que el riesgo es bajo, pero la regla pide preferir el modelo oficial `Qwen/Qwen3.8-27B` en un GGUF de una organización establecida.

### 5.2 Borradores descargados (organizaciones verificadas en HF, SHA-256 del LFS fijado y escaneados con Defender)

| Modelo y borrador | Sin borrador | Con borrador | Veredicto |
|---|---|---|---|
| Inkling-3D-Coder + DSpark de `unsloth/Inkling-2-Mini-GGUF` (`Mainline_Support`, 0.5 GB) | 38.5 Vulkan / 40.6 ROCm | 38.4 / 37.8 (aceptación 34–43 %) | **Descartado y borrado.** Está entrenado sobre el Inkling base, no sobre el fine-tune. Gana en código nuevo (+54 %) y pierde en prosa y refactorización. |
| Qwen3.8-27B + DFlash2 de `z-lab/Qwen3.8-27B-DFlash2-GGUF` (Q8_0, 2.06 GB, `c18e800d…`) | 12.6 | **36.2–36.3 en ROCm** con n=7 (n=10 y n=14 dan lo mismo: el borrador propone como máximo 7). Vulkan: 27.0 con n=4 y 22.4 con n=7. | **Se adopta en ROCm.** Mejora un 27 % sobre MTP (28.4 en Vulkan). |

- **Calidad de DFlash2 contra la base, ambos en ROCm y en greedy:** 3 de 4 textos idénticos. El cuarto diverge en un empate exacto (0.155 contra 0.155).
- **Carga con DFlash2** (8 min, prompt de ~6.7K, `-c 16384`, cortes y 2 reinicios): 26 peticiones, 0 fallas, 5/5 cortes recuperados, lectura **364** y escritura **28.1**. Vulkan con MTP daba 269 y 24.9. Commit libre mínimo de 18.8 GB, sin eventos del driver.

## 6. Conclusión para Pilas

**Configuración por modelo (medida, sin pérdida de calidad; actualizada el 10 dic con §7.1 y §8.1, y el 25 dic con Qwen4, Muse y NemoChonk):**

| Modelo | Archivos | Motor | Aceleración | Escritura (prompt corto / bajo carga) |
|---|---|---|---|---|
| Qwen4-35B-A3B | unsloth `UD-IQ4_XS` (2 partes, KLD 0.053) + `mmproj-F32.gguf` | ROCm | `-md Qwen4-35B-A3B-DFlash2-Q8_0.gguf --spec-type draft-dflash2 --spec-draft-n-max 5` (24 dic; antes MTP con n=2, 65 tok/s) | 89 tok/s de media en 4 prompts |
| Qwen3.8-27B | unsloth `Qwen3.8-27B-UD-Q4_K_XL.gguf` + `--lora ~/.pilas/modelos/adaptadores/Qwen3.8-27B-think-pi-adapted-lora-F16.gguf` (harness-hub) + `mmproj-F16.gguf`; razonando | ROCm | `-md Qwen3.8-27B-DFlash2-Q8_0.gguf --spec-type draft-dflash2 --spec-draft-n-max 7 -ngld 99` | 30.5 tok/s en el banco del agente |
| GLM-4.7-Flash Q6_K | lmstudio-community | ROCm | `--spec-type ngram-mod --spec-ngram-mod-n-match 24 --spec-ngram-mod-n-min 48 --spec-ngram-mod-n-max 64` | 55 tok/s (antes 48), texto idéntico |
| Inkling-2-Mini-3D-Coder | mradermacher i1-Q4_K_M | ROCm (Vulkan gana 4 % con contexto largo) | ninguna (DSpark no compensa en el fine-tune) | 35–41 tok/s |
| Muse Glimmer 1.5 30B | meta-models `INT4-Q4_K` + `mmproj-…-INT4.gguf` | ROCm | `-md Muse-Glimmer-1.5-30B-DFlash2-INT4-Q4_K.gguf --spec-type draft-dflash2 --spec-draft-n-max 7 --spec-draft-sampling probabilistic` | 31–34 tok/s |
| NemoChonk Nano 95B | ISTA-DASLab `GSQ-RCO-IQ3_XXS` + `…-Vision.strata` | Strata 0.2.44 | su MTP (`…-DMTP5.strata`) | 60–64 tok/s |

Borrados el 10 dic: Qwen4 UD-IQ3_XXS y UD-IQ3_S, y la conversión de netprojects de Qwen3.8 (con su mmproj; reemplazado por el de unsloth, SHA `cbb841a9…`).

Todas con `-fa on -ngl 99 -np 1` (la especulación todavía no se ha validado con varios slots).

**Qué motor le toca a cada uno (25 dic).** Misma prueba para todos: una conversación de agente de 6 turnos, de 5 a 16 mil tokens, con 260 de respuesta por turno. Es el tiempo total; menos es mejor. Cada motor con su mejor aceleración:

| Modelo | ROCm (Lemonade b1412) | Vulkan (ggml-org b13710) | Strata 0.2.42 | Se queda en |
|---|---|---|---|---|
| Qwen4-35B-A3B UD-IQ4_XS | 36.0 s (DFlash2, 5) | — | 31.1 s (MTP) | **ROCm**, ver abajo |
| Qwen3.8-27B + Pi | **128.8 s** (DFlash2, 7) | 146.2 s | no lo corre | **ROCm** |
| GLM-4.7-Flash Q6_K | **90.5 s** (n-gramas) | con contexto largo lee a 86 t/s y se cierra | no lo corre | **ROCm** |
| Inkling-2-Mini-3D-Coder | 73.5 s | 70.7 s | 86.1 s | **ROCm** (el 4 % no paga un segundo motor) |
| LFM3 1.7B | **16.3 s** | 18.7 s | no lo corre | **ROCm** |
| Muse Glimmer 1.5 30B INT4 | **97.6 s** (DFlash2, 7) | 127.9 s | 122.1 s | **ROCm** |
| NemoChonk Nano 95B IQ3_XXS | 100.0 s | — | **37.4 s** con la 0.2.44 (43–44 con la 0.2.42; MTP) | **Strata** |

ROCm b1417, el más nuevo, da lo mismo que b1412 (±1 %), así que no se cambió.

- **Qwen4 se queda en ROCm aunque Strata gane esa prueba.** En las 8 tareas difíciles del banco del agente van a la par (72 y 71 tokens por segundo de reloj): Strata lee más rápido (963 contra 666 t/s) y ROCm escribe más rápido (89 contra 81 t/s). ROCm resolvió 8 de 8 y Strata 7 de 8 (una vuelta), y en la prueba de aciertos, 46 de 48 contra 42. Strata deja además la mitad de RAM libre (2.1 GB contra 4.2) y duplica el modelo en disco (20 GB). Solo conviene con conversaciones de más de 20 mil tokens, donde escribe 18 % más rápido; las de Pilas con Qwen4 van de 7 a 20 mil.
- **NemoChonk es el único donde Strata gana con claridad:** con el mismo archivo lee a ~1,000 t/s (240 en ROCm) y escribe a 60–64 (38 en ROCm, donde corre sin acelerador: el suyo solo existe para Strata). Deja menos RAM libre al trabajar: 7.1 GB contra 13.9.
- **Strata 0.2.44 (salió el mismo 25 dic) solo cambia a NemoChonk**; las demás familias siguen igual, así que el resto de la tabla vale. Contra la 0.2.42, con el mismo archivo:
  - Lee 39 % más rápido con 6.6 mil tokens (728 → 1,014 t/s), 47 % con 25 mil y 57 % con 57 mil (620 → 976). Escribe igual: el +40 a +76 % que anuncia al conversar es por adivinar también con temperatura, y Pilas ya lo encendía. En tareas de agente, donde casi todo lo leído está en caché, gana poco.
  - No pierde calidad: en 80 textos reales (81,532 palabras) acierta la siguiente 61.72 % de las veces (61.73 % antes) y elige la misma en el 98 %. Banco del agente difícil, dos vueltas: 16 de 16 (15 de 16 antes).
  - El [bucle de ceros](https://github.com/Niko1221/Strata/issues/11701) que reportan con la variante Ultra no sale aquí: 15 preguntas a temperatura 0 con cada motor, incluida la del reporte.
  - Leer por lotes grandes (`NCX_SERVE_SUPER=1`, apagado en AMD) no aporta nada medible.
- **Muse, también con las 8 tareas difíciles**, porque Strata le reescribe código a más del doble (72–95 t/s contra 28–39): no compensa. ROCm resolvió 8 de 8 en 897 s y Strata 7 de 8 en 1,248 s (una vuelta; 29 y 23 tokens por segundo de reloj); lee a 188 t/s, contra 332 en ROCm.
- **Inkling** en Strata escribe a 26 t/s (43 en ROCm).

- No hay un motor ganador. El mejor depende del modelo y del largo del contexto. Pilas debe fijar el motor **por modelo**, con medidas reales, y no uno global:
  - GLM-4.7-Flash: ROCm (Vulkan se desploma con contexto largo).
  - Qwen3.8-27B denso: ROCm.
  - Qwen4-35B-A3B: ROCm para leer contexto largo; empatan al escribir.
  - Inkling: Vulkan si importa escribir con contexto largo, ROCm si es contexto corto.
- Base recomendada: **llama.cpp en dos builds fijos**, Vulkan b13146 oficial y ROCm gfx1151 de Lemonade b1404, los dos con su SHA-256. Mismo `llama-server`, misma API y la misma forma de administrarlos.
- **Strata, solo donde gana con claridad** (25 dic; antes quedaba fuera por su origen, sección 4): NemoChonk Nano. En los demás empata o pierde.
- **FastFlowLM** para modelos chicos en la NPU, en paralelo a la GPU.
- Ninguno produjo un evento del driver en ~2 h de carga. El riesgo real es la memoria: con Qwen4 el commit libre bajó a 11.7 GB. Dos modelos así a la vez no caben, y la regla de un modelo pesado a la vez se mantiene.

## 7. Adaptadores para harness o para motor (investigado el 10 dic, sin descargar)

- **Adaptadores por harness:** son LoRA entrenados con RL dentro del bucle real de un agente. La única familia seria es **harness-hub**, el equipo de Hugging Face. Comprobado por la API: sus 12 miembros pertenecen a la organización `huggingface` y el blog está en `github.com/huggingface/blog`. La organización tiene ~2.3 meses y no está verificada, y algunas métricas están infladas, así que por la regla necesita una excepción explícita del usuario.
  - Hay adaptadores para **Pi** en Qwen3.8-27B (`pi-adapted` sin razonamiento, `think-pi-adapted` con razonamiento), Qwen4-35B-A3B (sin GGUF, del 9 dic), Inkling-2-Mini base y LFM3. Para GLM-4.7-Flash no hay.
  - **No suben los tok/s.** Bajan las llamadas y los tokens por tarea. El autor reporta de −35 a −42 % de tokens con `think-pi` a igual exactitud. Un tercero en Vulkan midió −39 % de llamadas y 3.3× menos prompt, pero el tiempo real bajó solo 2.6 %. Ninguno publica la tasa de llamadas válidas: hay que medirla aquí.
  - **El Qwen3.8-27B actual** (`netprojects`) es la fusión del *super-adapter*, la mezcla ½ de pi, Hermes y OpenCode. Según el propio autor es la peor variante para Pi: empata con la base cuando razona. Si se adoptan, el camino limpio es la base `unsloth/Qwen3.8-27B-GGUF` más `--lora Qwen3.8-27B-think-pi-adapted-lora-F16.gguf` (319 MB). Nunca poner `--lora` sobre el GGUF fusionado, porque se aplicaría dos veces.
- **Recuperación de cuantización** (EoRA, QA-LoRA, LoftQ): no existe ninguna publicada para estos modelos. En MoE tampoco corregiría los expertos. La vía honesta es una cuantización mayor medida con KLD.
- **Otros métodos especulativos:** b13146 no soporta Medusa, Hydra ni LayerSkip. Reentrenar el MTP sobre un fine-tune es correcto en teoría, pero el único ejemplo viene de una cuenta personal y no se recomienda.
- **llama.cpp:** `--lora` funciona sobre un GGUF cuantizado, con un costo de unos −3 a −6 % al escribir y −8 a −40 % al leer el prompt, medido por terceros. Funciona junto con MTP, pero el LoRA no adapta la cabeza nextn ni el `-md`, así que hay que volver a barrer n. Cambiar de LoRA por petición descarta la caché de prompt del slot (#32123): un adaptador fijo por servidor.
- **No recomendadas:** `AtomicChat/*` (descargas incongruentes), `wolfiesch/*`, `dymoo/*`, `autotrust/*`, `ponzles/*`, las re-cuantizaciones de comunidad y `gufo-org/*`.
- **Cómo medirlo:** un set de 20–30 tareas en repos de prueba con tests ocultos, corridas con Pilas/Pi, 3 semillas y en pares base contra adaptador. Se mide si resolvió la tarea, las llamadas totales e inválidas, los tokens de salida y de prompt, el tiempo real y la aceptación de la especulación. Se adopta solo si resuelve al menos lo mismo que la base y tarda menos.

### 7.1 Resultado con Qwen3.8-27B (10 dic, `bench/agente/`)

12 tareas con tests ocultos, 2 semillas cada una, Pi con las extensiones de Pilas, ROCm + DFlash2 n=7, `-c 65536`.

| Configuración | Resueltas | Tiempo total | Mediana por tarea | Tokens de salida | Escritura | Herramientas (con error) |
|---|---|---|---|---|---|---|
| Actual (super-adapter fusionado, Q4_K_M de netprojects) | 24/24 | 1753 s | 43 s | 50.6 K | 32.3 tok/s | 139 (5) |
| **Base unsloth UD-Q4_K_XL + LoRA think-pi** | 24/24 | **1597 s** | 51 s | **42.5 K** | 30.5 tok/s | 150 (6) |
| Base + LoRA pi sin razonar | 24/24 | 2844 s | 71 s | 70.0 K | 27.6 tok/s | 150 (12), 1 tarea llegó al límite de 15 min |
| Base sola (control) | 24/24 | 2562 s | 64 s | 72.9 K | 31.4 tok/s | 169 (6) |

- **El banco quedó saturado: 96 de 96 resueltas.** No separa la calidad; sí separa la eficiencia. Para medir la calidad hacen falta tareas más difíciles (varios archivos, contexto largo, especificaciones ambiguas).
- **El adaptador sí acelera el trabajo del agente:** think-pi frente a la base sola da −38 % de tiempo y −42 % de tokens. El modelo escribe y verifica menos de más.
- **Sin razonamiento no conviene:** escribe más (scripts de prueba largos), falla más herramientas y es el más lento.
- **Actual frente a base + think-pi: empate técnico.** −9 % de tiempo total y −16 % de tokens a favor de think-pi, pero la mediana favorece a la actual y con 2 semillas la varianza (colas de 200+ s en ambas) es mayor que la diferencia. Por token, el LoRA y la cuantización más grande cuestan un 6 %.
- **Decisión:** base unsloth + LoRA think-pi. Iguala la calidad y la velocidad, tiene mejor procedencia (unsloth verificada + autor del fine-tune) que la conversión de netprojects y su base tiene menor KLD.
- **Hallazgos sobre el harness en Windows (corregido el 10 dic):**
  - los scripts que el modelo escribía en `/tmp` desde bash y `node` buscaba en `C:\tmp` fallaban porque el banco heredaba el entorno de la terminal de Hermes (`MSYS_NO_PATHCONV=1`, `MSYS2_ARG_CONV_EXCL=*`, `TEMP=/tmp`), que apaga la traducción de rutas de Git Bash. Abierta desde Windows, Pilas no tenía el problema; ahora además lo corrige al arrancar (`src-tauri/src/shellenv.rs`) y el banco reproduce ese entorno. Repetido con Qwen4 IQ4_XS: 0 fallos por `/tmp` en 22 corridas;
  - el `rg` empaquetado de Hermes (WindowsApps) también venía de ese entorno; el banco ya lo quita del PATH;
  - la base sin adaptador alucina rutas de Linux (`/home/dan/...`).

## 8. Otras versiones de los mismos modelos (investigado el 10 dic)

Al escribir, la velocidad depende de los bytes leídos por token. Una versión más chica con KLD igual o menor frente a BF16 es más rápida sin perder calidad. Los bytes activos se leyeron de la cabecera GGUF (rangos HTTP, sin descargar).

| Modelo | Candidata | KLD frente a BF16 (actual → candidata) | Bytes por token | Veredicto |
|---|---|---|---|---|
| Qwen4-35B-A3B | unsloth **UD-IQ3_S** (18.3 GB + el engram actual) | 0.0760 → **0.0664**; top-1 90.0 → 90.7 % | 2.70 → 2.41 GB (−11 %) | **Medir**: más rápida y mejor |
| Qwen4-35B-A3B | unsloth **UD-IQ4_XS** (20.5 GB + el engram actual) | 0.0760 → **0.0532**; top-1 90.0 → 91.8 % | 2.66 GB (igual) | **Medir**: misma velocidad, mejor calidad. Necesita el engram en la CPU (`-ot per_layer_token_embd=CPU`) |
| Qwen4-35B-A3B | Engram Q8_0 | −6 % de KLD | sin cambio | Opcional (+10 GB de RAM) |
| Qwen3.8-27B | Ninguna | — | Al ser denso, menos bytes = más error | Se queda (o base + LoRA, por calidad y procedencia) |
| GLM-4.7-Flash | unsloth Q5_K_M (21.4 GB) | **No hay KLD publicado** | 2.98 → 2.72 GB (−9 %) | Solo si nuestro KLD contra Q6_K o Q8_0 sale despreciable |
| Inkling-3D-Coder | mradermacher i1-IQ4_XS (14.4 GB) | **No hay KLD publicado** | 3.53 → 3.13 GB (−11 %) | Solo si nuestro KLD contra Q8_0 sale despreciable |

- Las KLD de Qwen4 son de unsloth, con el mismo método para todas sus versiones (11 conjuntos de datos).
- **Descartadas:**
  - Q4_0 (KLD 2.5 veces mayor).
  - REAP: poda expertos pero no los activos, así que no acelera; las versiones de Qwen4 vienen de cuentas no confiables.
  - FP8, MXFP4 y AWQ de AMD, Intel y Qwen: llama.cpp no las carga.
  - DFlash2 para Qwen4: el PR #33695 sigue abierto.
  - GSQ-RCO de ISTA: no publica KLD.
  - Las fusiones de Vulkan de #34187: cambian los logits.
- **En gfx1151:** IQ4_NL ≈ Q4_K_M en Vulkan (77.3 contra 76.9 tg, medido por terceros). Los IQ no son lentos; las UD van más lentas solo porque leen más bytes.
- **Windows:** Qwen4 con MTP en Vulkan pide el driver 32.0.32029.2010 o posterior (#33827).

### 8.1 Medición de las variantes de Qwen4 (10 dic, ROCm + MTP n=2)

| Variante | KLD publicada | Escritura greedy (media de 4 prompts) | Carga 8 min: fallas / escritura / commit libre mín. | Banco del agente (1 semilla): resueltas / tiempo / tokens |
|---|---|---|---|---|
| UD-IQ3_XXS (actual) | 0.0760 | 64.5 tok/s, aceptación 0.70 | (antes: 0/63, 57 tok/s, 9.3 GB) | 12/12 · 336 s · 19.0 K |
| UD-IQ3_S | 0.0664 | 66.4 tok/s, 0.68 | 0/66 · 61.3 tok/s · 8.2 GB | 12/12 · 281 s · 16.1 K |
| **UD-IQ4_XS** | **0.0532** | 65.1 tok/s, 0.68 | 0/67 · 59.8 tok/s · **6.1 GB** | 12/12 · **210 s** · **11.1 K** |

- La ganancia de velocidad que se esperaba de IQ3_S (−11 % de bytes) no apareció: +3 %. En esta GPU, a 3 B activos, el cuello no es solo el ancho de banda.
- Con el engram en la CPU (`-ot per_layer_token_embd=CPU`), IQ4_XS da 65.5: igual. Cabe entera en la GPU con `-c 65536`.
- Las salidas greedy difieren de la IQ3_XXS en los primeros tokens (p 0.40–0.79): es otra cuantización, se juzga por KLD, no por igualdad de texto.
- **Decisión:** UD-IQ4_XS. Misma velocidad, 30 % menos KLD, y en el banco del agente terminó antes y escribió menos (1 semilla: indicio, no prueba). Vigilar memoria: deja 3 GB menos de commit libre bajo carga.

## 9. Pilas administra sus modelos (11 dic, `src-tauri/src/local.rs`)

- **Un router de llama.cpp**, la pieza estándar (`llama-server` sin modelo, `--models-preset`, `--models-max 1`): ~45 MB sin modelo; carga cada uno al primer pedido en un proceso hijo con sus ajustes medidos y lo descarga tras 10 min sin uso (`sleep-idle-seconds`). Cambiar de modelo descarga el anterior: nunca dos a la vez.
- **Motor fijo:** ROCm gfx1151 de Lemonade b1412 desde el 20 dic (antes b1404; hoy en `src-tauri/motores.json`, §9.2: SHA-256 del `llama-server.exe` y del zip, este confirmado con el digest de la API de GitHub). Se cambió porque b1404 no lee el proyector de Muse Glimmer 1.5 (`unknown projector type`); con sus ajustes del registro los 5 modelos dieron lo mismo en los dos builds (±3 %, mismos tokens de borrador aceptados; Inkling cambia el texto a temp 0) y Defender (firmas del 19 dic) salió limpio sobre la carpeta de b1412. Si falta o no coincide, no arranca y lo dice. Inkling corre también ahí (Vulkan solo ganaba con contexto largo): un router = un build.
- **Registro** `~/.pilas/motores/modelos.json` (única fuente; por ahora a mano, después desde Equipo): archivo, proyector, adaptador, borrador, contexto y ajustes. De ahí salen `motor-local.ini` (presets) y el proveedor `local` de `models.json` (`local/<id>`), al abrir Pilas. El formato de pensamiento sale de la plantilla de chat del GGUF (`preserve_thinking` → `qwen-chat-template`; `enable_thinking` → `chat-template` con `{"$var":"thinking.enabled"}`; `reasoning_effort` → `{"$var":"thinking.effort"}` con `off → none`). Un modelo con un archivo faltante se salta y se dice por qué.
- **Vida:** lo arranca el primer proceso de Pi (y las pruebas de agentes y los ayudantes), se apaga con el pool vacío, se relanza si se cae (3 en 2 min = se rinde) y muere con Pilas (Job Object; los procesos de modelo son hijos del router y heredan el Job). Puerto y llave por instancia en `<agente>/motor-local.json`; registro en `<agente>/motor-local.log`.
- **En Mac (Apple Silicon):** el build oficial `ggml-org` b13656 (antes b13146, que no carga Muse Glimmer 1.5) `bin-macos-arm64` con Metal (`ENGINE` por plataforma en local.rs; SHA-256 del tar.gz confirmado con la API de GitHub y descargándolo, y el de `llama-server`). Se baja con `/usr/bin/curl`, se comprueba la huella antes de extraer con `/usr/bin/tar` y la del binario después; solo entonces se le quita `com.apple.quarantine` a esa carpeta (`codesign -v` se anota, no bloquea: la firma es ad hoc). Las `.dylib` quedan junto al binario (`@loader_path`). Mac con Intel: sin motor (el x64 oficial no trae Metal). Con Qwen3 0.6B Q8_0 en la M4 Pro: 29/29 capas en `MTL0`, `flash_attn = enabled`, ~200 t/s al escribir; «Dar de alta» eligió n-gramas (+35 %, mismo texto).
- **Tope de una respuesta** (`max_salida`): la mitad del contexto, entre 1,024 y 32,768 tokens. Lo que el modelo razona también cuenta, así que el preset pone `reasoning-budget` en la mitad del tope (`max_razonar`) y una frase que cierra el razonamiento; un ajuste propio del modelo manda. Antes eran 16,384 sin límite para razonar: en una tarea larga, Qwen4 los agotaba pensando y la tarea acababa sin escribir nada y sin decirlo. Medido con b13656, IQ2_M y 1,200 tokens por respuesta: sin límite contestó 0 letras; con 200 para razonar, contestó completo. Si aun así se corta (`stopReason: length`), la ejecución queda como fallida y la conversación lo dice (`CUT_SHORT` en runs.rs, `cutShort` en store.ts).
- **Probado:** `cargo test --lib -- --ignored motor_local_real` (LFM3: carga, llave obligatoria, 2 procesos, 0 al parar) y en la instancia de prueba una tarea con `local/qwen4-35b-a3b`: 46 s con la carga, usó bash, MTP activo, sin ventanas de consola; `taskkill /F` a Pilas dejó 0 llama-server.

### 9.0 Splash en Mac con M3 o posterior (23 dic)

[Splash](https://github.com/incoai/splash) 1.9.1 (Inco AI, Apache-2.0) corre los modelos recomendados en Mac con M3 o posterior y macOS 26.4 o posterior (`splash_ok`); en las demás Mac todo sigue en llama.cpp, y en Windows también, salvo lo de §9.0.1.

**Por qué.** M4 Pro de 48 GB, Qwen4 35B-A3B, inicio de 14,116 tokens, cada motor con su mejor aceleración:

| Qwen4 | llama.cpp b13656 con MTP | Splash con DFlash2 |
|---|---|---|
| ISTA GSQ-RCO IQ3_XXS | 57 t/s | 87 t/s |
| unsloth UD-IQ2_M | 58 t/s | 96 t/s |
| unsloth UD-IQ4_XS | 57 t/s | 83 t/s |

Leer ese inicio baja de 24.6 a 14.3 s. A cambio deja menos memoria libre (43 % contra 55 % con la de ISTA).

- **Repartidor** (`engine/services/motor.ts`): Splash atiende un modelo por proceso, así que en esas Mac lo que escucha en el puerto de Pilas es el repartidor. Contesta lo mismo que el router de llama.cpp (`/models`, `/models/unload`, `/v1/…`), enciende el motor del modelo que se pide y apaga antes el otro (cuando termina lo que está haciendo). llama.cpp es uno más de sus motores, con su router y sus ajustes. Su configuración (`motor-local-motores.json`) la escribe Rust y no lleva la llave. Si Pilas se cierra o se cae, se cierra su stdin y apaga todo.
- **En el registro:** `motor: "splash"`, y `borrador` es la carpeta del acelerador. Los presets de llama.cpp no lo incluyen.
- **Cómo se enciende** (`splash_command`): sin internet (`HF_HUB_OFFLINE=1`), con sus datos en `~/.pilas/motores/splash/datos`, hasta 8 GB de disco para no releer conversaciones (se borran al apagarse) y el mismo límite para razonar que en llama.cpp.
- **Recomendados** (`DE_SPLASH` en local_get.rs), con commit y huella fijos por archivo. La segunda parte de Qwen4 es la tabla de n-gramas de unsloth: ISTA no la publica en ese tamaño.
- **Alta** (`run_splash`): comprueba las huellas, lo enciende como va a correr y mide memoria, rapidez y una tarea con herramienta. No compara aceleraciones.

| Alta en la M4 Pro, con lector de imágenes | Contexto | Escribe (respuestas cortas) | Memoria | Contesta con el modelo apagado |
|---|---|---|---|---|
| Qwen4 35B-A3B (ISTA) | 256K | 115 t/s | 19.1 GB (23 con 210K de conversación) | 9 s |
| Muse Glimmer 1.5 30B (ISTA) | 64K | 26 t/s | 18.3 GB | 41 s |

**Calidad de la Qwen4 de ISTA** (15 tareas difíciles y expertas, una vuelta, con Splash): 11 de 15 en 867 s; IQ4_XS, 13 de 15 en 913 s; IQ2_M, 13 de 15 en 1,217 s. De Muse solo hay la prueba corta de abajo.

**Con Pi, por el repartidor** (corregir un error y correr su prueba): Qwen4 6 de 6 con razonamiento bajo y 5 de 6 sin razonar (la que falló dijo haber corregido el archivo sin editarlo); Muse 2 de 2.

**Imágenes** (`imagenes` en `ConSplash`): cada uno trae el lector que publica ISTA, y suma 0.9 GB de memoria en Qwen4 y 1.9 GB en Muse. Splash solo acepta para Muse 1.5 un lector de tipo `muse-glimmer-1.5` con dos tensores `v.patch_embd`; los convertidos antes del 18 de diciembre no sirven.

| Prueba (razonamiento bajo) | Qwen4 | Muse |
|---|---|---|
| Captura de pantalla completa (2560×1720, unos 4,100 tokens): leer dos datos | bien, 14 s | bien, 28 s |
| Gráfica de barras: el mayor y el menor | bien, 1.3 s | bien, 6 s |
| Con Pi: abrir una imagen de la carpeta | bien | bien |
| Con Pi: corregir en el HTML el botón ilegible de una captura | bien, 7 s | bien, 28 s |
| Copiar un código en letra de 11 px, captura Retina | 5 de 5 | 5 de 5 |
| Lo mismo sin Retina | 1 de 5 | 0 de 5 |

**Contexto de Qwen4 (24 dic): 256K, con tope de memoria y pausa.** Una conversación real de 16 mensajes llegó a 99,733 tokens de 131,072: 35 % era razonamiento de mensajes anteriores, 23 % código y comandos, 16 % el arranque. De 906 s de trabajo, 355 se fueron en volver a leer porque se quitaba una captura vieja con cada nueva. Lo que cambió:

- **Razonamiento viejo** (`engine/lib/old-thinking.ts`, modelos de `PILAS_RECORTA`): completo en el mensaje en curso y en los 2 a 5 anteriores; de los demás queda la primera frase. Medido sobre esa conversación, con el mismo pedido y varias vueltas:

  | Razonamiento anterior | Contexto en el mensaje 16 | Cuánto razona la respuesta (letras) |
  |---|---|---|
  | Completo | 104,892 | 2,573 a 10,365 |
  | Ninguno (`preserve_thinking: false`) | 71,086 | 0 en 6 de 6 en los mensajes 14 y 16 |
  | Solo la primera frase | 72,248 | menos de 170 en 4 de 9 |
  | Completo en los 2 últimos (lo que se usa) | 77,808 | 3,718 a 9,474, 12 de 12 |

  Con Muse (mensaje 5, 2 vueltas): razona 6,873 y 7,871 letras, contra 5,358 y 8,955 con todo.
- **Capturas viejas**, de a 4 (`engine/lib/images.ts`), con cualquier modelo.
- **Tope** (`--max-memory 26G`): sin él, lo que Splash guarda para no releer crece hasta donde lo deja la Mac (25 GB con 100K).
- **Pausa** (`pausa` en la configuración del repartidor): a los 10 minutos sin uso Splash suelta la memoria y guarda en el disco lo que ya leyó. Retoma en unos 6 s. Se apaga a las 2 horas sin procesos de Pi (`PAUSA_SPLASH`) o con «Liberar memoria».
- **Resumen automático** (`reserva` en local.rs → `compaction.modelOverrides` de Pi): los modelos locales resumen lo anterior al 75 % de su contexto (Qwen4, 196K). Los de proveedores siguen con lo de Pi: a 16K del tope, o sea a 984K en GLM. Probado con Qwen4 bajando el umbral: de 83K a 33K en 80 s, y después siguió trabajando bien.

| Conversación | Lee desde cero | Memoria | Datos encontrados | En pausa | Retoma |
|---|---|---|---|---|---|
| 53K | 57 s | 19 GB | 8 de 8 | 1.0 GB | 6.1 s |
| 107K | 115 s | 20 GB | 8 de 8 | 1.6 GB | 6.4 s |
| 168K | 184 s | 22 GB | 8 de 8 | 2.3 GB | 5.9 s |
| 210K | 232 s | 23 GB | 8 de 8 | 2.7 GB | 6.4 s |

**Falta:** medirlos en Mac con menos memoria (los mínimos de `desde_mb` son cálculo), y la calidad de Qwen4 en tareas reales con más de 130K de conversación (solo se probó que encuentre datos).

### 9.0.1 Strata en Windows (25 dic)

[Strata](https://github.com/Niko1221/Strata) 0.2.44 (MIT) corre en Windows los modelos que en este equipo rinden más con él que con llama.cpp (§6): hoy, NemoChonk Nano (`FAMILIAS` en local_strata.rs). Los demás siguen en llama.cpp y, sin un modelo suyo en el registro, Pilas ni lo pide. Por qué se acepta y con qué candados: §4.

- **Piezas** (`~/.pilas/motores/strata`): el control (`control/0.1.96`: servidor compatible con OpenAI, con su propio Python) y un motor por familia (`shapes/<familia>/engine/<versión>-<equipo>`). Son los nombres que él espera. Aparte de un Strata instalado en el equipo, que no se toca.
- **Cómo se enciende** (`command`): `python serve/server.py --config <json> --offline`, sin su lanzador. `STRATA_COMPONENTS_DIR` le dice dónde están las piezas, `STRATA_NO_ACQUIRE` le prohíbe bajar y `STRATA_NO_HANDOVER` pasarle el turno a otra versión. La llave va en una variable. Fuera de esa carpeta solo escribe un archivo de su proceso en `%LOCALAPPDATA%\Strata\procs`, que limpia al volver a encender.
- **Configuración de cada modelo** (`config`): `<agente>/strata/<id>.json`, y al lado el registro de su motor. La reescribe Pilas con cada cambio del registro; el repartidor nota el cambio por una huella en `PILAS_AJUSTES`.
- **Repartidor** (`engine/services/motor.ts`): en Windows es siempre lo que escucha en el puerto de Pilas, con llama.cpp como uno más de sus motores. Al apagar uno mata su árbol de procesos y espera a que Windows devuelva la memoria: `process.kill(pid, 0)` ya lo da por muerto a los 0.1 s, y los 40 GB tardan 2 más.
- **En el registro:** `motor: "strata"`; `proyector` y `borrador` son los archivos que él entiende (`*-Vision.strata`, `*-DMTP5.strata`, de [strata-engine](https://huggingface.co/strata-engine)), y su tokenizador es la carpeta `tokenizer-serve` junto al modelo. Los presets de llama.cpp no lo incluyen.
- **Lo que no acepta:** penalización por repetir, `top-k` fuera de 1 a 64 ni `top-p` 0 (no enciende), así que Pilas los quita. No tiene cómo preguntarle sus niveles de razonamiento: van en `Familia.niveles`.
- **Alta** (`run_strata`): lo enciende como va a correr y mide memoria, rapidez y una tarea con herramienta. Si falta su motor, pregunta antes de bajarlo. No compara aceleraciones.
- **Si falta su motor**, solo esperan sus modelos; los demás siguen (`waiting` en `Overview`).

| NemoChonk Nano 95B IQ3_XXS, por Pilas | |
|---|---|
| Alta (`dar_de_alta_real`) | 64K de contexto, 63 t/s, 37.1 GB, herramienta bien |
| Contesta con el modelo apagado / encendido | 24–50 s (más si viene de otro modelo) / 0.7 s |
| Lee una captura de pantalla | ~30 s (4.5 un recorte chico, 46 una de 1920×1080): lo hace el procesador, porque en esta GPU su lector se cae al pasar de una imagen chica a una grande |
| Una tarea completa (corregir un error y correr su prueba, razonamiento bajo) | 23 s con el modelo ya encendido; bien |
| Al apagarlo | 0 procesos y toda la memoria de vuelta en 2.6 s |

**Para sumar otra familia:** mídela contra llama.cpp con la conversación de §6 y con el banco del agente, y agrégala a `FAMILIAS` con las huellas de su motor y su función de argumentos. Dos trampas: si `model_name` es el nombre que Strata le da a la familia, la toma por la suya y no usa el acelerador (por eso va `pilas-<id>`); y Qwen4 sin razonar recibe `presence_penalty` 1.5 si no se le dice otra cosa.

### 9.0.2 La ventana gasta de la misma gráfica (26 dic)

El vidrio de Penumbra es un lienzo del tamaño de la ventana, y en este equipo la pantalla y los modelos comparten la GPU. Cada cambio de la página lo ponía a cuadro completo, así que mientras contestaba un modelo se redibujaba 165 veces por segundo y le quitaba un tercio de la gráfica. Ahora, si ninguna pieza se movió, sigue en reposo (docs/DESIGN.md › Vidrio › Batería). A pantalla completa (2560×1600, 165 Hz), en tok/s mientras llega texto:

| | Vidrio sólido | Vidrio, antes | Vidrio, ahora |
|---|---|---|---|
| NemoChonk Nano 95B (Strata) | 49.0 | 38.5 (−21 %) | 48.1 (−2 %) |
| Qwen4 35B (llama.cpp) | 43.8 | 37.2 (−15 %) | 42.3 (−3 %) |

Mover el cursor o desplazar la conversación sí lo lleva a cuadro completo. Para medir un modelo sin esto, minimiza Pilas.

### 9.1 Dar de alta midiendo (11 dic, `local_bench.rs`)

Lo que antes hacía a mano en §5–§8, ahora en Equipo › Modelos › «Dar de alta» (y «Medir otra vez»):

1. **De dónde viene**: organización o cuenta personal en Hugging Face (cuenta personal = pregunta) y SHA-256 de cada parte contra el `lfs.oid` publicado (`sha2` optimizado también en el build de desarrollo: 5 GB en ~5 s).
2. **Leer el archivo**: arquitectura, contexto de entrenamiento, plantilla (herramientas, razonamiento), lector de imágenes al lado, capas MTP (`<arq>.nextn_predict_layers`).
3. **Ajustes recomendados**: `general.sampling.*` del GGUF o `generation_config.json` del modelo base.
4. **Medir**: memoria real (contadores de GPU por proceso) a 8K y 32K → contexto más grande que cabe en 3/4 de la GPU; referencia sin acelerar con probabilidades (la primera vuelta de un servidor recién abierto, igual que cada aceleración: en la segunda, Qwen4 redondea distinto); n-gramas (su rapidez, en otro servidor recién abierto: su caché guarda la respuesta anterior y acierta de más), MTP 1–3 (si trae capas) y el borrador que tenga o haya tenido (a su profundidad y, si escribe lo mismo, a 3 y a 7); se elige la más rápida que escribe lo mismo (o difiere solo en casi empates, token por token) y gana ≥5 %.
5. **Una tarea corta**: llamada a una herramienta y respuesta con lo que devolvió.

Primeras mediciones con el flujo (ROCm b1404):

| Modelo | Contexto elegido | Sin acelerar | Elegida | Memoria |
|---|---|---|---|---|
| TwIL 8B ARA (mradermacher, i1-Q4_K_M) | 64K (128K pedía 25.8 GB) | 37 t/s | sin acelerar (n-gramas 36.2, idéntico) | 16 GB |
| Ternary Bonsai 2.5 27B (Kujira, Q2_0 + MTP) | 128K | 22.4 t/s | MTP 2 por paso: 38.3 t/s (+71 %, casi empates) | 17.7 GB |

Bonsai no se dio de alta (solo prueba del flujo); TwIL se dio de alta en la instancia de prueba, no en la real.

### 9.2 Motores actualizables (29 dic, `src-tauri/src/motores.rs`)

Hasta ahora versión y huellas de cada motor iban en constantes de Rust, y Strata y llama.cpp sacan una versión casi cada día (0.2.34 el 18 dic → 0.2.45 el 29 dic; b1412 → b1422 en Lemonade): cada cambio exigía recompilar e instalar Pilas. Ahora la lista vive fuera del binario.

- **El manifiesto** (`src-tauri/motores.json`): cada pieza (`llama`, `splash`, `strata-control`, `strata-nemochonk`) con sus versiones conocidas, de la más vieja a la más nueva, y en cada una su URL y sus dos huellas (la del archivo y la del ejecutable). El que trae Pilas va compilado adentro: es lo que se midió. El mismo archivo en `main` del repo trae lo que salió después; Pilas lo consulta a lo más una vez al día (`manifiesto.json`, junto al registro) y solo acepta piezas que ya sabe usar, del mismo publicador que conocía y con huellas bien formadas.
- **Lo que se usa** (`actual.json`, junto al registro): cada pieza, por la huella de su archivo. Sin elección, lo instalado más nuevo de lo conocido; si no hay nada instalado, el recomendado (el último del manifiesto).
- **«Hay motor nuevo»** en Equipo › Modelos, una fila por grupo (`Strata`, `llama.cpp`, `Splash`) y solo de los motores que el equipo usa. «Actualizar» baja las piezas recomendadas, comprueba las dos huellas, las revisa con Defender y **las prueba** antes de usarlas: llama.cpp con `--list-devices` (tiene que ver la GPU: el build de ROCm que no la veía, §1, se queda aquí) y luego con el router de verdad, con los ajustes del registro, cargando el modelo de llama.cpp que menos memoria pide y contestando (uno o dos minutos); Strata encendiendo con el modelo dado de alta y contestando una pregunta corta (con NemoChonk, 1–2 min). Si no pasa la prueba, se borra lo nuevo y sigue la de antes. Nunca se actualiza solo, y no se hace con un modelo local cargado.
- **Volver a la versión de antes**: la que se dejaba queda anotada e instalada. El control de Strata toma siempre el motor de versión más alta que encuentre en `shapes/<familia>/engine/` (`shape_engine.installed`), así que el motor que deja de usarse se aparta a `strata/_anteriores/` y regresa a su lugar si se vuelve; el control, llama.cpp y Splash se usan por su ruta y conviven. Lo que ya no es ni lo que se usa ni la anterior se borra.
- Las reglas de §4 siguen: solo publicadores conocidos, versión y SHA-256 fijos (ahora en el manifiesto), Defender antes de usarlo y nada se instala en el sistema.

**Para sacar una versión nueva** (quien ya tiene Pilas no la recompila):

```bash
node scripts/motor-nuevo.mjs <url del archivo en el release> <id> "<nombre>" <versión> <carpeta> <exe> [AAAA-MM-DD]
```

Baja a la carpeta temporal, comprueba el SHA-256 contra el `digest` de GitHub, extrae y calcula la huella del ejecutable; imprime la entrada para el final de `motores.json`. Después: `cargo test --lib -- motores::`, volver a medir los modelos afectados con la versión nueva, anotar aquí lo que cambió y dejarlo en `main`.

Primera entrada: Strata 0.2.45 (control 0.1.97 y motor de NemoChonk 0.1.97). Sus notas, para NemoChonk, solo dicen «mejoras de velocidad y correcciones», y traen un tope de 70 % de CPU para Visión, que aquí corre en el procesador. Se actualizó desde el botón el 29 dic (la prueba cargó NemoChonk y contestó); falta medir NemoChonk con ella.

Segunda: Lemonade b1422 (29 dic), por decisión del usuario y **sin medir** en este equipo. Son 10 cambios desde b1412: ninguno de ROCm ni de la aceleración (MTP, DFlash2, n-gramas); «server : parallel decoding and multimodal» (#3677) toca cómo el servidor lee imágenes (Qwen4 y Muse Glimmer), y el resto es CUDA, Metal, scripts de conversión y pruebas. Al actualizarla hay que volver a medir los modelos de llama.cpp.

## 10. Qué tan bien trabajan como agentes (11 dic, `bench/agente/`, modo `registro`)

Cada modelo corre como lo corre Pilas (ajustes del registro, compatibilidad del proveedor `local`), una semilla, repo nuevo por tarea y pruebas ocultas. El nivel fácil (12 tareas) ya lo resolvían todos; estos dos niveles separan.

**Difícil** (8 tareas: evaluador de expresiones, LRU con caducidad, limitador de concurrencia, bug entre distractores, refactor en 10 archivos, máquina de estados con especificación larga, diff mínimo, callbacks → promesas):

| Modelo | Resueltas | Tiempo total | Herramientas con error | Tokens de salida |
|---|---|---|---|---|
| **Qwen4-35B-A3B** (IQ4_XS + MTP) | **8/8** | **5 min** | **0** | 17K |
| Qwen3.8-27B + super-adapter | 7/8 | 28 min | 12 | 46K |
| Inkling-2-Mini-3D-Coder | 6/8 | 32 min | 13 | 55K |
| GLM-4.7-Flash | 2/8 | 29 min | 13 | 56K |

**Experto** (7 tareas: regex catastrófica sin cambiar qué acepta, zonas horarias con horas que no existen o se repiten, grafemas, INI con especificación larga, compatibilidad hacia atrás, cargador con promesas compartidas, rendimiento con salida exacta):

| Modelo | Resueltas | Tiempo total | Falló |
|---|---|---|---|
| **Qwen4-35B-A3B** | **6/7** | **26 min** | compatibilidad (`formatearPrecio(7, undefined, 1)` dejó de respetar los decimales) |
| Qwen3.8-27B + super-adapter | 5/7 | 52 min | zonas horarias (pensó 16K tokens sin probar nada), compatibilidad |
| Inkling-2-Mini-3D-Coder | 3/7 | 45 min | regex, zonas horarias, INI (0/7), compatibilidad |
| GLM-4.7-Flash | 1/7 | 17 min | todas menos el reporte; termina rápido con algo casi bien |

**Conclusión:** Qwen4 es el modelo local para trabajo de código: el mejor en los dos niveles y de 3 a 6 veces más rápido. Qwen3.8 es el respaldo (bueno pero lento, razona de más). Inkling 2 Mini queda en medio en lo difícil y se cae en lo experto. GLM-4.7-Flash no sirve para tareas de varios pasos.

**Bloques de la conversación** (`bench/agente/bloques.mjs`, `PILAS_BLOCKS=1`; 6 situaciones donde toca un bloque concreto y 2 donde no toca ninguno; parser de la ventana):

| Caso | Qwen4 | Qwen3.8 | Inkling 2 Mini | GLM-4.7-Flash |
|---|---|---|---|---|
| resultado (hizo un cambio y lo comprobó) | ✓ | ✓ | inválido | — |
| decidir (caché: memoria, archivos o Redis) | ✓ comparar + opciones | ✓ comparar + opciones | ✓ (opciones inválido) | ✓ comparar |
| comparar (tres cotizaciones) | — (Markdown) | ✓ | ✓ | inválido |
| riesgo (subir el `.env` a un repo público) | aviso sin cerrar | ✓ aviso + opciones + pasos | — | — |
| pasos (publicar en npm) | opciones en vez de pasos | ✓ aviso + pasos | — | opciones inválido |
| ficha del proyecto | ✓ datos | ✓ datos + resultado | ✓ datos | — |
| no toca bloque (2 casos) | ✓✓ | ✓✓ | ✓✓ | ✓✓ |
| **Aciertos** | **5/8** | **8/8** | **5/8** | **3/8** |

Ninguno usa bloques de más. Qwen3.8 los usa siempre bien (el super-adapter lo afinó). Qwen4, el mejor para código, contesta bien pero muchas veces en Markdown suelto: lo siguiente es afinar las instrucciones de bloques (`doc` en `ui/blocks/spec.ts`) midiendo con este banco. La primera versión del caso de datos terminaba en «Solo dime los números» (pedía no usar bloque) y se reemplazó por «ficha».

