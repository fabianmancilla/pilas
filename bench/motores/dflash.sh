#!/usr/bin/env bash
# DFlash2 para Qwen3.8-27B en ROCm: profundidad mayor, calidad contra la base ROCm y estabilidad bajo carga.
cd "$(dirname "$0")"
E=C:/Users/fabia/.pilas/motores; L=C:/Users/fabia/.lmstudio/models; B=C:/Users/fabia/.pilas/modelos/borradores
Q27=$L/netprojects/Qwen3.8-27B-super-adapter-GGUF/Qwen3.8-27B-super-adapter-Q4_K_M.gguf
R=$E/llamacpp-rocm-lemonade/b1404/llama-server.exe
D="-md $B/Qwen3.8-27B-DFlash2-Q8_0.gguf --spec-type draft-dflash2 -ngld 99"
c() { timeout 900 node spec.mjs "$@" 2>&1 | tail -3; sleep 5; }
LOGPROBS=1 c "rocm Qwen3.8-27B spec=none lp" -- $R -m $Q27 -ngl 99 -fa on -c 8192 -np 1 --spec-type none
for n in 10 14; do c "rocm Qwen3.8-27B dflash2 n=$n" -- $R -m $Q27 $D --spec-draft-n-max $n -ngl 99 -fa on -c 8192 -np 1; done
for n in 7 10 14; do echo "== base ROCm vs dflash2 n=$n"; node comparar.mjs "rocm Qwen3.8-27B spec=none lp" "rocm Qwen3.8-27B dflash2 n=$n" | grep -E "^prompt|eligió"; done
echo "== estabilidad DFlash2 (8 min, cortes, 2 reinicios)"
N=$(node -p "const f=require('fs').readFileSync('spec.jsonl','utf8').trim().split('\n').map(JSON.parse).filter(r=>/rocm Qwen3.8-27B dflash2/.test(r.nombre));const m=r=>r.resultados.reduce((a,x)=>a+x.tg,0)/r.resultados.length;f.sort((a,b)=>m(b)-m(a))[0].nombre.split('n=')[1]")
echo "mejor n=$N"
timeout 900 node estres.mjs "rocm Qwen3.8-27B DFlash2 n=$N" 8 2 -- $R -m $Q27 $D --spec-draft-n-max $N -ngl 99 -fa on -c 16384 -np 1 --host 127.0.0.1 --port 8091 --no-webui 2>&1 | grep -E "peticiones\"|fallas\"|recupero|mediana|commitLibre|eventos|FALLAS"
echo "== fin"
