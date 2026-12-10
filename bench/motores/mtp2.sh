#!/usr/bin/env bash
# Experimentos sin descargas: versión del MTP de Qwen4, barrido de profundidad MTP, n-gramas en GLM,
# y MTP bajo carga (cortes, reinicios, prompt de ~6.7K con -c 16384).
cd "$(dirname "$0")"
E=C:/Users/fabia/.pilas/motores; L=C:/Users/fabia/.lmstudio/models
Q27=$L/netprojects/Qwen3.8-27B-super-adapter-GGUF/Qwen3.8-27B-super-adapter-Q4_K_M.gguf
Q4=$L/unsloth/Qwen4-35B-A3B-GGUF/Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf
GLM=$L/lmstudio-community/GLM-4.7-Flash-GGUF/GLM-4.7-Flash-Q6_K.gguf
V=$E/llamacpp-vulkan/b13146/llama-server.exe; R=$E/llamacpp-rocm-lemonade/b1404/llama-server.exe
c() { timeout 900 node spec.mjs "$@" 2>&1 | tail -3; sleep 5; }

echo "== hash del shard 1 de Qwen4 (5dd9d1b3… = MTP antiguo 4-dic; baf836c6… = MTP 7-dic)"
certutil -hashfile "$(cygpath -w $Q4)" SHA256 | sed -n 2p

echo "== Qwen4 ROCm: profundidad MTP"
for n in 1 2 4; do c "rocm Qwen4-35B mtp n=$n" -- $R -m $Q4 -ngl 99 -fa on -c 8192 -np 1 --spec-type draft-mtp --spec-draft-n-max $n; done
echo "== Qwen3.8-27B Vulkan: profundidad MTP"
for n in 2 4 5; do c "vulkan Qwen3.8-27B mtp n=$n" -- $V -m $Q27 -ngl 99 -fa on -c 8192 -np 1 --spec-type draft-mtp --spec-draft-n-max $n; done

echo "== GLM-4.7-Flash ROCm: n-gramas (sin modelo borrador)"
LOGPROBS=1 c "rocm GLM spec=none lp" -- $R -m $GLM -ngl 99 -fa on -c 8192 -np 1 --spec-type none
c "rocm GLM spec=ngram-mod" -- $R -m $GLM -ngl 99 -fa on -c 8192 -np 1 --spec-type ngram-mod --spec-ngram-mod-n-match 24 --spec-ngram-mod-n-min 48 --spec-ngram-mod-n-max 64
node comparar.mjs "rocm GLM spec=none lp" "rocm GLM spec=ngram-mod" | grep -E "^prompt|eligió"
echo "== Qwen4 ROCm: MTP + n-gramas"
c "rocm Qwen4-35B mtp+ngram" -- $R -m $Q4 -ngl 99 -fa on -c 8192 -np 1 --spec-type draft-mtp,ngram-mod --spec-draft-n-max 3
node comparar.mjs "rocm Qwen4-35B spec=draft-mtp" "rocm Qwen4-35B mtp+ngram" | grep -E "^prompt"

echo "== Estabilidad con MTP (8 min, cortes, 2 reinicios)"
timeout 900 node estres.mjs "rocm Qwen4-35B MTP" 8 2 -- $R -m $Q4 -ngl 99 -fa on -c 16384 -np 1 --spec-type draft-mtp --host 127.0.0.1 --port 8091 --no-webui 2>&1 | grep -E "peticiones\"|fallas\"|recupero|arranques|mediana|commitLibre|eventos|FALLAS"
sleep 10
timeout 900 node estres.mjs "vulkan Qwen3.8-27B MTP" 8 2 -- $V -m $Q27 -ngl 99 -fa on -c 16384 -np 1 --spec-type draft-mtp --host 127.0.0.1 --port 8091 --no-webui 2>&1 | grep -E "peticiones\"|fallas\"|recupero|arranques|mediana|commitLibre|eventos|FALLAS"
echo "== fin"
