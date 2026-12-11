#!/usr/bin/env bash
# Variantes de Qwen4-35B-A3B (unsloth): velocidad con MTP n=2 en ROCm, salida greedy contra la actual,
# estabilidad bajo carga y banco del agente (1 semilla).
cd "$(dirname "$0")"
E=C:/Users/fabia/.pilas/motores; M=C:/Users/fabia/.lmstudio/models/unsloth/Qwen4-35B-A3B-GGUF
R=$E/llamacpp-rocm-lemonade/b1404/llama-server.exe
q() { echo "$M/Qwen4-35B-A3B-$1-00001-of-00002.gguf"; }
c() { timeout 900 node spec.mjs "$@" 2>&1 | tail -3; sleep 5; }
MTP="-ngl 99 -fa on -c 8192 -np 1 --spec-type draft-mtp --spec-draft-n-max 2"

echo "== velocidad y salida (greedy, MTP n=2, ROCm)"
for v in UD-IQ3_XXS UD-IQ3_S UD-IQ4_XS; do LOGPROBS=1 c "rocm Qwen4 $v mtp2" -- $R -m $(q $v) $MTP; done
echo "== IQ4_XS con el engram en la CPU"
LOGPROBS=1 c "rocm Qwen4 UD-IQ4_XS mtp2 engram-cpu" -- $R -m $(q UD-IQ4_XS) $MTP -ot "per_layer_token_embd=CPU"
for v in UD-IQ3_S UD-IQ4_XS; do echo "-- $v contra IQ3_XXS"; node comparar.mjs "rocm Qwen4 UD-IQ3_XXS mtp2" "rocm Qwen4 $v mtp2" | grep -E "^prompt|eligió"; done

echo "== estabilidad (8 min, cortes, 2 reinicios)"
for v in UD-IQ3_S UD-IQ4_XS; do
  timeout 900 node estres.mjs "rocm Qwen4 $v MTP" 8 2 -- $R -m $(q $v) -ngl 99 -fa on -c 16384 -np 1 --spec-type draft-mtp --spec-draft-n-max 2 --host 127.0.0.1 --port 8091 --no-webui 2>&1 | grep -E "peticiones\"|fallas\"|recupero|arranques|mediana|commitLibre|eventos|FALLAS"
  sleep 10
done

echo "== banco del agente"
cd C:/Users/fabia/dev/pilas && node bench/agente/correr.mjs bench/agente/qwen4.json --salida bench/agente/resultados-qwen4.jsonl
node bench/agente/resumen.mjs bench/agente/resultados-qwen4.jsonl
echo "== fin"
