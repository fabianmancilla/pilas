# Equipo: agentes y modelos (propuesta, 10 dic)

Aprobada por el usuario (10 dic: «me gusta todo, los precios no son necesarios»). Pedido del usuario (10 dic): «crear agentes y probarlos, seleccionar más modelos, detectar realmente los locales que hay (que corran sin LM Studio), que al darlos de alta optimice sus parámetros GLM-5.4, conectarnos al CLI de Claude Code para correr modelos de Claude, quitar de la lista modelos que no usamos». Maqueta: `pilas-diseno\Equipo v1.html`.

## Principio

Una sola vista para **quién hace el trabajo**: los agentes (qué hacen, con qué instrucciones y permisos) y los modelos (con qué cabeza). Se crea, se prueba y se ajusta en el mismo lugar, sin ir a archivos.

## Navegación

| Opción | A favor | En contra |
|---|---|---|
| Secciones dentro de Ajustes | ya existe | Ajustes es una página larga; probar un agente necesita espacio y volver seguido |
| Pestañas en Ajustes (General · Modelos · Agentes) | todo lo configurable junto | los agentes no son un ajuste: se crean, se prueban, tienen historial |
| **Vista «Equipo» en el menú (abajo, con Rutinas y Ajustes), pestañas Agentes · Modelos** ✅ | objeto de primera clase como Rutinas; lista → detalle igual que Proyecto → Tarea | una entrada más en el menú |
| Agentes por proyecto (pestaña del proyecto) | contexto del proyecto | la mayoría valen en todos; se cubre con «Vale en» |

Recomendación: «Equipo». Los modelos predeterminado y barato pasan de Ajustes › Modelos a Equipo › Modelos (Ajustes conserva un enlace).

## Agentes

- **Lista**: «Agente nuevo» arriba (una frase → GLM-5.4 escribe el borrador; o «Empezar en blanco»), luego «Tuyos» y «De serie» (General, Explorar, Planear: se personalizan haciendo tu copia). Cada fila: nombre, cuándo usarlo, modelo, qué puede hacer y su última prueba (o «sin probar»).
- **Detalle**: dos columnas que se desplazan por su cuenta: **Definición** (cuándo usarlo · instrucciones con tokens · modelo · pensamiento · qué puede hacer: Solo mirar / Editar archivos / Todo, con herramientas una por una · límite de pasos · vale en) y **Probar** (tarea de prueba, dónde —siempre una copia—, hasta 3 modelos para comparar, resultado por modelo con tiempo, costo, pasos, hallazgos y lo que intentó y no podía; «Usar este modelo»; pruebas anteriores con la versión de instrucciones).
- Guardar escribe `~/.pilas/agent/agents/<nombre>.md` (o `.pi/agents/` del proyecto) en el formato de pi-subagents; el modelo principal lo puede llamar desde la siguiente tarea y también se elige como «quién lo hace» en una tarea.
- Sin modales: borrador y cambios se marcan «sin guardar» en el encabezado; Eliminar con Deshacer.

## Modelos

- Arriba: predeterminado y barato, cuántos aparecen en los selectores, «Ver ocultos».
- Por proveedor (z.ai · Claude Code · En este equipo · Otros sin conectar), cada fila con interruptor (aparece o no en todos los selectores, subagentes incluidos = `enabledModels`), contexto, velocidad medida (locales) y uso en 30 días para decidir qué ocultar. Sin precios (decisión del usuario, 10 dic). Lo que no se puede usar dice por qué («no está en tu plan»), sin interruptor.
- **Claude Code**: Opus · Sonnet · Haiku. Elegirlo hace que la tarea entera la haga el CLI oficial (`claude -p` en stream-json), con sus pasos, permisos y costo en la conversación de Pilas. No se usa Claude como modelo dentro de Pi.
- **En este equipo**: los GGUF encontrados (`~/.lmstudio/models`, `~/.cache/huggingface`, `~/.pilas/models`, `D:\LLMs` si está conectado). «Dar de alta» en la misma fila: leer el archivo (arquitectura, contexto, herramientas, imágenes) → GLM-5.4 lee su ficha (temperatura y demás recomendados, avisos) → Pilas mide 2–4 configuraciones en tu equipo (contexto, caché, capas en GPU; descarta lo que no cabe) → una tarea corta con herramientas → «Queda así…» con «Dar de alta» o «Ajustar a mano». Corren con un llama.cpp propio de Pilas (versión fija, se pregunta antes de descargarlo), arrancan al usarse, se apagan a los 10 min y respetan «uno pesado a la vez».
- **Otros proveedores**: «Conectar» explica `login.cmd <proveedor>`; sus modelos llegan ocultos.

## Fases

1. ✅ (10 dic) Modelos: lista, interruptores, predeterminado/barato, uso en 30 días y «Conectar» (abre una consola con `auth login`; la llave la pega el usuario).
2. Agentes: lista, editor, borrador con GLM-5.4 y banco de pruebas.
3. Locales sin LM Studio: detección, llama.cpp propio, dar de alta con medición.
4. Claude Code como quien hace la tarea.
