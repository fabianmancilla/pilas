#!/usr/bin/env bash
# Strata: parar y volver a lanzar 2 veces (tiempo hasta responder) y una petición tras cada arranque.
export STRATA_DATA_DIR='C:\Users\fabia\.pilas\motores\strata-data'
S=~/.pilas/motores/strata-control/0.1.78/bin/strata.cmd
cd ~/.pilas/motores/strata-control/0.1.78/bin
for i in 1 2; do
  ./strata.cmd launch --stop > /dev/null 2>&1
  sleep 5
  t=$(date +%s)
  ./strata.cmd launch --family qwen4-35b-a3b --model UD-IQ3_XXS --model-path 'C:\Users\fabia\.pilas\motores\strata-data\models\q4-iq3' --context 16k --parallel 1 --kv int8 --vision off --mtp off --drafting off --tune skip --access local --port 8092 --no-api-key --yes --no-tui > /dev/null 2>&1
  ok=$(curl -s -m 120 http://127.0.0.1:8092/v1/chat/completions -H 'content-type: application/json' -d '{"model":"qwen4-35b-a3b-ud-iq3_xxs","messages":[{"role":"user","content":"di ok"}],"max_tokens":20}' | grep -c '"choices"')
  echo "reinicio $i: listo y respondiendo en $(( $(date +%s) - t )) s (respuesta: $ok)"
done
./strata.cmd launch --stop 2>&1 | tail -2
