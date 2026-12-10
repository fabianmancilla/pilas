#!/usr/bin/env bash
# MTP embebido: calidad (logprobs en la divergencia) y velocidad en Qwen3.8-27B y Qwen4-35B-A3B, Vulkan y ROCm.
cd "$(dirname "$0")"
E=C:/Users/fabia/.pilas/motores; L=C:/Users/fabia/.lmstudio/models
Q27=$L/netprojects/Qwen3.8-27B-super-adapter-GGUF/Qwen3.8-27B-super-adapter-Q4_K_M.gguf
Q4=$L/unsloth/Qwen4-35B-A3B-GGUF/Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf
V=$E/llamacpp-vulkan/b13146/llama-server.exe; R=$E/llamacpp-rocm-lemonade/b1404/llama-server.exe
c() { timeout 900 node spec.mjs "$@" 2>&1 | tail -3; sleep 5; }
LOGPROBS=1 c "vulkan Qwen3.8-27B spec=none lp" -- $V -m $Q27 -ngl 99 -fa on -c 8192 -np 1 --spec-type none
c "vulkan Qwen3.8-27B spec=draft-mtp b" -- $V -m $Q27 -ngl 99 -fa on -c 8192 -np 1 --spec-type draft-mtp
echo "== 27B base(lp) vs mtp"; node comparar.mjs "vulkan Qwen3.8-27B spec=none lp" "vulkan Qwen3.8-27B spec=draft-mtp"
echo "== 27B mtp vs mtp (repetible?)"; node comparar.mjs "vulkan Qwen3.8-27B spec=draft-mtp" "vulkan Qwen3.8-27B spec=draft-mtp b"
echo "== 27B base vs base lp (repetible?)"; node comparar.mjs "vulkan Qwen3.8-27B spec=none" "vulkan Qwen3.8-27B spec=none lp"
c "rocm Qwen3.8-27B spec=draft-mtp" -- $R -m $Q27 -ngl 99 -fa on -c 8192 -np 1 --spec-type draft-mtp
for m in "vulkan:$V" "rocm:$R"; do
  n=${m%%:*}; x=${m#*:}
  LOGPROBS=1 c "$n Qwen4-35B spec=none lp" -- $x -m $Q4 -ngl 99 -fa on -c 8192 -np 1 --spec-type none
  c "$n Qwen4-35B spec=draft-mtp" -- $x -m $Q4 -ngl 99 -fa on -c 8192 -np 1 --spec-type draft-mtp
  echo "== $n Qwen4 base vs mtp"; node comparar.mjs "$n Qwen4-35B spec=none lp" "$n Qwen4-35B spec=draft-mtp"
done
echo "== fin"
