#!/usr/bin/env bash
# Estabilidad con llama-server: Qwen4-35B-A3B y GLM-4.7-Flash en Vulkan y ROCm, 8 min de carga + 2 reinicios cada uno.
cd "$(dirname "$0")"
M=C:/Users/fabia/.lmstudio/models
Q=$M/unsloth/Qwen4-35B-A3B-GGUF/Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf
G=$M/lmstudio-community/GLM-4.7-Flash-GGUF/GLM-4.7-Flash-Q6_K.gguf
E=C:/Users/fabia/.pilas/motores
for m in "$Q" "$G"; do
  for e in llamacpp-vulkan/b13146 llamacpp-rocm-lemonade/b1404; do
    echo "=== $e $(basename $m)"
    node estres.mjs "$e $(basename $m)" 8 2 -- $E/$e/llama-server.exe -m "$m" -ngl 99 -fa on -c 16384 -np 1 --host 127.0.0.1 --port 8091 --no-webui 2>&1 | grep -v "^\s*at "
    sleep 20
  done
done
echo "estabilidad terminada"
