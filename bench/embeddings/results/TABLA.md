Consultas: 48 · Notas: 70

| Configuración | Dispositivo | R@1 | R@5 | MRR | Híbrido R@1 | Híbrido R@5 | Consulta (mediana) | RAM | Carga |
|---|---|---|---|---|---|---|---|---|---|
| embgemma300m-npu | NPU (FastFlowLM) | 92% | 100% | 0.950 | 73% | 94% | 239.5 ms | - MB | 0.3 s |
| embgemma300m-q4 | CPU (onnxruntime-node) | 88% | 100% | 0.931 | 71% | 96% | 17.9 ms | 321 MB | 119.9 s |
| embgemma300m-q8 | CPU (onnxruntime-node) | 88% | 100% | 0.924 | 71% | 94% | 83.8 ms | 1852 MB | 4.9 s |
| embgemma2-q4 | CPU (onnxruntime-node) | 77% | 98% | 0.857 | 71% | 92% | 25.7 ms | 574 MB | 123.7 s |
| embgemma2-q8 | CPU (onnxruntime-node) | 77% | 98% | 0.855 | 71% | 92% | 205.1 ms | 420 MB | 359.5 s |
| harrier-0.6b-q8 | CPU (onnxruntime-node) | 73% | 94% | 0.830 | 71% | 92% | 645.4 ms | 653 MB | 3.1 s |
| harrier-0.6b-q4 | CPU (onnxruntime-node) | 69% | 92% | 0.801 | 71% | 90% | 55.5 ms | 486 MB | 2.8 s |
| harrier-270m-q4 | CPU (onnxruntime-node) | 67% | 94% | 0.787 | 65% | 96% | 17 ms | 603 MB | 2.6 s |
| harrier-270m-q8 | CPU (onnxruntime-node) | 65% | 96% | 0.765 | 65% | 92% | 127.1 ms | 468 MB | 1.5 s |
| qwen3-0.6b-q8 | CPU (onnxruntime-node) | 60% | 83% | 0.718 | 69% | 92% | 50.4 ms | 902 MB | 1.3 s |
| nomic-v1.5-lmstudio | iGPU (LM Studio) | 48% | 69% | 0.557 | 52% | 81% | 12.7 ms | - MB | 0.1 s |
| BM25 (solo palabras) | CPU | 50% | 81% | 0.621 | - | - | <1 ms | - | - |
