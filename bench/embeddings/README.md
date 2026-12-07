# Mini benchmark de embeddings (memoria de Pilas)

Pregunta: ¿qué modelo de embeddings usar para recuperar notas de memoria (español + términos técnicos) y en qué hardware?

- `dataset.json`: 70 notas estilo Pilas, 12 de ellas distractores deliberados, y 48 consultas parafraseadas; algunas mezclan inglés.
- `bench.mjs`: transformers.js 4.3.2 + onnxruntime-node 1.30 en CPU, que es el mismo runtime que tendría la extensión de memoria dentro de Pi. También mide servidores OpenAI-compatible (LM Studio y FastFlowLM en la NPU).
- Métricas: **R@1** (la nota correcta sale primero), **R@5** (sale entre las 5 primeras), **MRR**. "Híbrido" = fusión RRF con BM25.
- Las latencias son por texto (lote de 1), en caliente, en el Ryzen AI Max+ 392. La columna "Carga" incluye descargas cuando el modelo no estaba en caché, así que no es comparable entre filas.

## Resultado (7 dic 2026)

Ver `results/TABLA.md`; el detalle de cada modelo, incluidos los fallos por consulta, está en `results/<clave>.json`.

**Ganador: `embeddinggemma-300m` q4 en CPU dentro del proceso.** 88% R@1, 100% R@5, ~18 ms por consulta, ~320 MB de RAM.

- La NPU (FastFlowLM 1.0.14, mismo modelo en Q4) da 92% R@1, la misma calidad dentro del ruido (2 consultas de 48). Pero tarda **~270 ms por texto**, con o sin lotes, y el proceso `flm` ocupa ~1 GB. Hoy no conviene: es 15 veces más lenta que la CPU y requiere otro servicio.
- harrier-oss-v1 (el mejor bajo 1B en MTEB) quedó en 65–73%. Qwen3-Embedding-0.6B quedó en 60%. EmbeddingGemma 2 quedó en 77%: es Apache 2.0, por si la licencia importa.
- nomic-embed-text v1.5 (LM Studio) quedó en 48%, peor que BM25 (50%).
- La fusión RRF con BM25 **empeora** a los modelos buenos (de 88% a 71%). Usar solo los embeddings y dejar BM25 como respaldo cuando el modelo no esté disponible.
- Las versiones q8 (MatMulInteger) son mucho más lentas en esta CPU que las q4 (MatMulNBits), sin ganar calidad.

Limitaciones: el conjunto es pequeño y lo escribió la misma persona que diseñó las consultas. Diferencias menores a ~5 puntos son ruido. Hay que repetir la prueba con notas reales cuando la memoria tenga uso.

## Repetir

```sh
npm install
node bench.mjs all        # todas las configuraciones de CPU, cada una en su proceso
node bench.mjs report     # tabla
# NPU: flm serve embed-gemma:300m --port 52625 ; node bench.mjs embgemma300m-npu
# LM Studio: lms load text-embedding-nomic-embed-text-v1.5 ; node bench.mjs nomic-v1.5-lmstudio
```

Los modelos se guardan en `~/.pilas/models/hf` (variable `PILAS_MODELS_DIR`).
