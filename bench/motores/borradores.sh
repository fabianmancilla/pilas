#!/usr/bin/env bash
# Borradores descargados (orgs verificadas en HF, SHA-256 del LFS fijado): DSpark para Inkling y DFlash2 para Qwen3.8-27B.
cd "$(dirname "$0")"
B=C:/Users/fabia/.pilas/modelos/borradores; mkdir -p $B
baja() { # url destino sha256
  if [ ! -f "$2" ]; then curl -sSL --fail -o "$2.part" "$1" && mv "$2.part" "$2" || { echo "FALLÓ la descarga de $1"; return 1; }; fi
  h=$(certutil -hashfile "$(cygpath -w "$2")" SHA256 | sed -n 2p | tr -d ' \r')
  if [ "$h" = "$3" ]; then echo "ok $2 ($h)"; else echo "HASH DISTINTO en $2: $h"; rm -f "$2"; return 1; fi
}
baja https://huggingface.co/unsloth/Inkling-2-Mini-GGUF/resolve/main/Mainline_Support/dspark-Inkling-2-Mini-Q8_0.gguf_file $B/dspark-Inkling-2-Mini-Q8_0.gguf 3da00cf7c31bbe5662b3c0d373ecf782d74d32ef43990acc158ce60c2add72e0 || OKI=no
baja https://huggingface.co/z-lab/Qwen3.8-27B-DFlash2-GGUF/resolve/main/Qwen3.8-27B-DFlash2-Q8_0.gguf $B/Qwen3.8-27B-DFlash2-Q8_0.gguf c18e800daedc59ca68fd13b6a856d795746af6d399a9279ac6a277d1d422f87e || OKQ=no
powershell -NoProfile -Command "Start-MpScan -ScanType CustomScan -ScanPath '$(cygpath -w $B)'; Get-MpThreatDetection | Where-Object { \$_.InitialDetectionTime -gt (Get-Date).AddMinutes(-30) } | ForEach-Object { 'DETECCION: ' + (\$_.Resources -join '; ') }; 'escaneo de borradores terminado'"

E=C:/Users/fabia/.pilas/motores; L=C:/Users/fabia/.lmstudio/models
I=$L/mradermacher/Inkling-2-Mini-3D-Coder-i1-GGUF/Inkling-2-Mini-3D-Coder.i1-Q4_K_M.gguf
Q27=$L/netprojects/Qwen3.8-27B-super-adapter-GGUF/Qwen3.8-27B-super-adapter-Q4_K_M.gguf
V=$E/llamacpp-vulkan/b13146/llama-server.exe; R=$E/llamacpp-rocm-lemonade/b1404/llama-server.exe
c() { timeout 900 node spec.mjs "$@" 2>&1 | tail -4; sleep 5; }

if [ -z "$OKI" ]; then
  for m in "vulkan:$V" "rocm:$R"; do n=${m%%:*}; x=${m#*:}
    LOGPROBS=1 c "$n Inkling spec=none lp" -- $x -m $I -ngl 99 -fa on -c 8192 -np 1 --spec-type none
    for d in 2 3 4; do c "$n Inkling dspark n=$d" -- $x -m $I -md $B/dspark-Inkling-2-Mini-Q8_0.gguf --spec-type draft-dspark --spec-draft-n-max $d -ngld 99 -ngl 99 -fa on -c 8192 -np 1; done
    node comparar.mjs "$n Inkling spec=none lp" "$n Inkling dspark n=3" | grep -E "^prompt|eligió"
  done
fi
if [ -z "$OKQ" ]; then
  for m in "vulkan:$V" "rocm:$R"; do n=${m%%:*}; x=${m#*:}
    for d in 4 7; do c "$n Qwen3.8-27B dflash2 n=$d" -- $x -m $Q27 -md $B/Qwen3.8-27B-DFlash2-Q8_0.gguf --spec-type draft-dflash2 --spec-draft-n-max $d -ngld 99 -ngl 99 -fa on -c 8192 -np 1; done
  done
  node comparar.mjs "vulkan Qwen3.8-27B spec=none lp" "vulkan Qwen3.8-27B dflash2 n=7" | grep -E "^prompt|eligió"
fi
echo "== fin"
