# Motores locales en esta computadora (medido el 10 dic 2026)

Equipo: Ryzen AI Max+ 392 (Strix Halo), Radeon 8060S gfx1151, NPU XDNA2; 32 GB para la GPU + 32 GB de RAM para Windows (commit límite 69.6 GB); driver Adrenalin 32.0.22032.16001; Windows 11 Home. Un motor y un modelo a la vez, con LM Studio cerrado.

Scripts y datos crudos en `bench/motores/`:
- `banco.mjs` corre `llama-bench`. No arranca si el commit libre no alcanza (tamaño del modelo × 1.1 + 8 GB) y registra la memoria mínima, el pico de la GPU y los eventos del driver (TDR 4101, 141, 117, amdkmdag). Escribe en `resultados.jsonl`.
- `estres.mjs` arranca el servidor del motor (o usa uno ya arrancado) y le manda peticiones reales durante N minutos: prompt de unos 6.7K tokens, distinto cada vez para que la caché no ayude, más 256 de respuesta, en streaming. Corta 1 de cada 5 a los 2 s y comprueba que la siguiente responda, reinicia el servidor N veces y mide la lectura del prompt (tokens ÷ tiempo al primer token) y la escritura desde el cliente, que sirve igual para cualquier motor. Escribe en `estabilidad.jsonl`.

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

## 4. Conclusión para Pilas

- No hay un motor ganador. El mejor depende del modelo y del largo del contexto. Pilas debe fijar el motor **por modelo**, con medidas reales, y no uno global:
  - GLM-4.7-Flash: ROCm (Vulkan se desploma con contexto largo).
  - Qwen3.8-27B denso: ROCm.
  - Qwen4-35B-A3B: ROCm para leer contexto largo; empatan al escribir.
  - Inkling: Vulkan si importa escribir con contexto largo, ROCm si es contexto corto. Strata gana si importa leer prompts largos (agentes) y se puede ceder velocidad de escritura.
- Base recomendada: **llama.cpp en dos builds fijos**, Vulkan b13146 oficial y ROCm gfx1151 de Lemonade b1404, los dos con su SHA-256. Mismo `llama-server`, misma API y la misma forma de administrarlos.
- **Strata** como tercer motor opcional para Inkling y Qwen4 cuando se quiera leer más rápido.
- **FastFlowLM** para modelos chicos en la NPU, en paralelo a la GPU.
- Ninguno produjo un evento del driver en ~2 h de carga. El riesgo real es la memoria: con Qwen4 el commit libre bajó a 11.7 GB. Dos modelos así a la vez no caben, y la regla de un modelo pesado a la vez se mantiene.
