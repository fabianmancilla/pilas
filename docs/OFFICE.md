# Archivos de Office en Pilas

Skill `office` que trae Pilas (`engine/skills/office/`). Pi lo recibe con `--skill` (`pi.rs › builtin_skills`,
`proc.rs`): en el prompt solo van su nombre y descripción (+93 tokens medidos: 4,780 → 4,873 con
glm-5-turbo); el modelo lee `SKILL.md` cuando la tarea lo pide.

## Qué hace

| Formato | Crear / editar (Python) | Lo que hace el Office instalado |
| --- | --- | --- |
| PowerPoint `.pptx` | `pptx_create` (desde un JSON), `pptx_edit`, `pptx_from_template`, `pptx_read` | `pptx_check`: mide dónde quedó cada texto (se sale de su caja, se encima, fuera de la diapositiva) — sirve a cualquier modelo, vea imágenes o no |
| Excel `.xlsx` | `xlsx_create`, `xlsx_edit`, `xlsx_restructure`, `xlsx_read`, CSV | `xlsx_recalc`: recalcula, guarda y lista cada celda con `#DIV/0!`, `#REF!`… |
| Word `.docx` | `docx_create`, `docx_edit`, `docx_template`, revisiones y comentarios | `office_tool fields`: llena índice y números de página |
| Todos | — | `office_render` (PNG por página + `grid.png`), `office_tool pdf`, `office_tool convert` (`.ppt/.xls/.doc`) |

El modelo escribe la especificación como `<salida>.spec.json` junto al archivo (se conserva: cambiarla y
volver a correr regenera el archivo).

## Cómo corre

- `node engine/skills/office/run.mjs <helper> [args]` (`--list` para verlos). La primera vez arma un Python
  propio en `~/.pilas/tools/office-py-<huella>/` (versiones con SHA-256 en `requirements.txt`; ver
  AUDITORIA › Archivos de Office). Cambiar una versión: editar `requirements.in`, regenerar con
  `uv pip compile requirements.in --generate-hashes --python-version 3.12 --python-platform x86_64-pc-windows-msvc --exclude-newer <fecha de hace 4 semanas> --no-header --no-annotate -o requirements.txt`,
  revisar origen y correr las pruebas.
- El Office instalado se usa por COM desde `scripts/office.ps1` (instancia propia, invisible, macros
  desactivadas, siempre se cierra; contratos en `~/.pilas/tools/office-com/` para matar huérfanas).
- La vista previa muestra las páginas (docs/UX-VISTA-PREVIA.md §11).

## Pruebas

74 pruebas (las de Nous adaptadas + `tests/test_office_bridge.py`: índice de Word, render de los tres
formatos, conversión, errores sin dejar procesos, `pptx_check`, ejes de gráficas, barrido de huérfanas).
Necesitan pytest, que no va en el entorno del skill:

```bash
cd engine/skills/office
uv venv -q --python 3.12 .venv-pruebas   # fuera del repo si prefieres
uv pip install -q --python .venv-pruebas/Scripts/python.exe --require-hashes --only-binary :all: --no-deps -r requirements.txt
uv pip install -q --python .venv-pruebas/Scripts/python.exe --only-binary :all: pytest==8.4.2
PYTHONDONTWRITEBYTECODE=1 .venv-pruebas/Scripts/python.exe -m pytest tests -q -p no:cacheprovider
```

## Arreglos a lo heredado (12 dic)

- `pptx_create` a 16:9 dejaba títulos y cuerpos en las 3/4 izquierdas (la plantilla base es 4:3): ahora
  estira los marcadores de posición de cada diseño.
- `xlsx_create`: openpyxl 3.1 escribe los ejes como borrados y Excel dibujaba la gráfica sin meses ni
  escala; ahora quedan visibles. Gráficas con `width`/`height` (cm).
- Pie de página «Página X de Y» (antes en inglés).

## Límites

- Sin Office instalado, crear y leer funcionan; revisar visualmente, recalcular y llenar índices no
  (los helpers lo dicen y salen con 0).
- Sin `uv` no se puede armar el Python (el lanzador lo dice).
- python-pptx no crea SmartArt ni animaciones (los que ya existen se conservan).
- Un archivo abierto en el Office del usuario no se puede guardar: el helper pide cerrarlo.
