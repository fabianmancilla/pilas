#!/usr/bin/env bash
# Matriz principal: cada modelo con Vulkan y con ROCm (Lemonade), uno a la vez. Se detiene si el driver reporta algo.
cd "$(dirname "$0")"
M=C:/Users/fabia/.lmstudio/models
MODELS=(
  "$M/netprojects/Qwen3.8-27B-super-adapter-GGUF/Qwen3.8-27B-super-adapter-Q4_K_M.gguf"
  "$M/mradermacher/Inkling-2-Mini-3D-Coder-i1-GGUF/Inkling-2-Mini-3D-Coder.i1-Q4_K_M.gguf"
  "$M/lmstudio-community/GLM-4.7-Flash-GGUF/GLM-4.7-Flash-Q6_K.gguf"
  "$M/unsloth/Qwen4-35B-A3B-GGUF/Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf"
)
for m in "${MODELS[@]}"; do
  for e in llamacpp-vulkan/b13146 llamacpp-rocm-lemonade/b1404; do
    node banco.mjs "$e" "$m" -p 2048 -n 128 -d 0,16384 2>&1 | grep -v "^\s*at "
    if tail -1 resultados.jsonl | grep -q '"eventosDriver":\["'; then echo "ALTO: el driver reportó eventos"; exit 1; fi
    sleep 20 # que se libere la memoria y se enfríe un poco
  done
done
echo "matriz terminada"
