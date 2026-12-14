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
  propio en `~/.pilas/tools/office-py-<huella>/` (o `$PILAS_HOME/tools/`; Windows `Scripts/python.exe`, Mac
  `bin/python3`; uv se busca en el PATH y en `~/.local/bin`, `~/.cargo/bin`, `/opt/homebrew/bin`,
  `/usr/local/bin` porque la app abierta desde Finder no hereda el PATH) (versiones con SHA-256 en `requirements.txt`; ver
  AUDITORIA › Archivos de Office). Cambiar una versión: editar `requirements.in`, regenerar con
  `uv pip compile requirements.in --generate-hashes --python-version 3.12 --python-platform x86_64-pc-windows-msvc --exclude-newer <fecha de hace 4 semanas> --no-header --no-annotate -o requirements.txt`,
  revisar origen y correr las pruebas. uv anota los SHA-256 de **todas** las ruedas de cada versión, no solo
  las de Windows: el mismo archivo instala en Mac (verificado el 12 dic: lxml, pillow y pypdfium2 traen sus
  ruedas `macosx` arm64 y x86_64 en el archivo).
- Windows: el Office instalado se usa por COM desde `scripts/office.ps1` (instancia propia, invisible, macros
  desactivadas, siempre se cierra; contratos en `~/.pilas/tools/office-com/` para matar huérfanas).
- macOS: Microsoft Office para Mac por AppleScript desde `scripts/office_mac.py` (ver «macOS» abajo).
- La vista previa muestra las páginas (docs/UX-VISTA-PREVIA.md §11).

## Pruebas

74 pruebas (las de Nous adaptadas + `tests/test_office_bridge.py`: índice de Word, render de los tres
formatos, conversión, errores sin dejar procesos, `pptx_check`, ejes de gráficas, barrido de huérfanas).
Más `tests/test_office_mac.py` (el puente de Mac: texto de los AppleScript, detección, sandbox, errores y el
flujo completo contra un osascript falso). Necesitan pytest, que no va en el entorno del skill:

```bash
cd engine/skills/office
uv venv -q --python 3.12 .venv-pruebas   # fuera del repo si prefieres
PY=.venv-pruebas/Scripts/python.exe      # en Mac: PY=.venv-pruebas/bin/python3
uv pip install -q --python $PY --require-hashes --only-binary :all: --no-deps -r requirements.txt
uv pip install -q --python $PY --only-binary :all: pytest==8.4.2
PYTHONDONTWRITEBYTECODE=1 $PY -m pytest tests -q -p no:cacheprovider
```

En Mac las pruebas **nunca** manejan el Office real salvo que se pida con `PILAS_OFFICE_MAC_LIVE=1`
(`tests/conftest.py`): sin eso corren como si no hubiera Office, porque el Office real abre diálogos de
permisos de macOS.

## Arreglos a lo heredado (12 dic)

- `pptx_create` a 16:9 dejaba títulos y cuerpos en las 3/4 izquierdas (la plantilla base es 4:3): ahora
  estira los marcadores de posición de cada diseño.
- `xlsx_create`: openpyxl 3.1 escribe los ejes como borrados y Excel dibujaba la gráfica sin meses ni
  escala; ahora quedan visibles. Gráficas con `width`/`height` (cm).
- Pie de página «Página X de Y» (antes en inglés).

## macOS (decisión de Fabian, 12 dic)

Crear y editar es el mismo Python que en Windows. Lo que en Windows hace Office por COM, en Mac lo hace el
Microsoft Office para Mac instalado por AppleScript (`scripts/office_mac.py`), con el mismo JSON:

| Operación | App de Mac | Qué le pide Pilas |
| --- | --- | --- |
| `xlsx_recalc` | Excel | `calculate full` y guardar; Python lista las celdas con error |
| `office_tool fields` | Word | `update field` de todos los campos (el índice es un campo), páginas con `compute statistics`; el número de índices se cuenta en el `.docx` guardado |
| `office_tool pdf`, `office_render` | la del archivo | guardar como PDF; pypdfium2 (ya en `requirements.txt`) lo dibuja a PNG, sin permisos ni nada que instalar |
| `office_tool convert` | la del archivo | guardar como `.xlsx/.docx/.pptx` |
| `pptx_check` | PowerPoint | posición de cada forma y caja del texto que mide PowerPoint |

**Cómo se porta con el Office del usuario** (en Mac hay una sola instancia, la suya):
- Trabaja sobre una **copia** con nombre único (`pilas-<id>.xlsx`); el archivo del usuario solo se reescribe al
  final y si todo salió bien. Si el usuario tiene abierto un archivo con ese nombre, se le pide cerrarlo.
- Cierra **solo lo que abrió**, por ese nombre único (nunca `active workbook/document/presentation`: con
  documentos del usuario abiertos cerraría uno suyo). Office se cierra solo si no estaba abierto y no le
  quedan documentos. Si se agota el tiempo y Office no estaba abierto antes, se mata la instancia que abrió.
- Macros apagadas (`automation security` = force disable), sin alertas, sin actualizar vínculos; los ajustes
  que cambia en Excel se restauran al terminar. No se activa la app (`launch`), pero una ventana puede verse
  un momento: Office para Mac no tiene modo invisible por AppleScript.
- Las rutas van como argumentos de osascript (`on run argv`), nunca dentro del texto del script.
- Lo que el diccionario de una versión podría no tener (macros en Word/PowerPoint, alertas de Word, índices,
  páginas) va en `run script` dentro de `try`: si falla, falta ese dato, no la operación.

**Sandbox.** Office para Mac está en sandbox: abrir o guardar fuera de su contenedor muestra «Conceder acceso
a archivos» por archivo, y con un PDF nuevo hay que conceder también la carpeta. Microsoft documenta que las
apps de Office 2016+ en sandbox «no tienen acceso a archivos externos» y que cada archivo pide permiso la
primera vez ([GrantAccessToMultipleFiles](https://learn.microsoft.com/en-us/office/vba/office-mac/grantaccesstomultiplefiles));
las carpetas a las que Office llega sin preguntar son su contenedor y el contenedor compartido
`~/Library/Group Containers/UBF8T346G9.Office` (respuestas de Microsoft en
[Q&A 5859699](https://learn.microsoft.com/en-us/answers/questions/5859699/how-to-bypass-macos-sandboxing-for-excel-vba-scrip)
y [Q&A 4986152](https://learn.microsoft.com/en-us/answers/questions/4986152/the-dreaded-grant-file-access-in-powerpoint),
esta última justo para AppleScript; otros puentes de AppleScript hacen lo mismo, p. ej.
[word-mcp-live #29](https://github.com/ykarapazar/word-mcp-live/pull/29)). **Elegido**: copiar a
`~/Library/Group Containers/UBF8T346G9.Office/Pilas/<id>/`, que Office lo trabaje ahí, copiar el resultado de
vuelta y borrar la carpeta (siempre). Se descartó el contenedor propio de cada app (`~/Library/Containers/
com.microsoft.Excel/Data`): uno por app y con la misma protección.

El costo: desde macOS 15 un proceso sin sandbox que toca el contenedor de otra app pide «Pilas quiere acceder
a datos de otras apps» (permiso *App Data*;
[explicación](https://github.com/manaflow-ai/cmux/issues/5146)). Medido en esta Mac (macOS 27.2) el 12 dic:
crear `…/UBF8T346G9.Office/Pilas` desde un proceso de la terminal sin ese permiso da `Operation not
permitted`. Es **una** autorización por app (no una por archivo), pero va atada a la firma: con las
compilaciones de desarrollo sin firmar puede volver a pedirse. Si se rechazó, el helper lo dice; se arregla
dando a Pilas «Acceso total al disco» en Ajustes del Sistema › Privacidad y seguridad, o con
`PILAS_OFFICE_STAGING=<carpeta>` en otra carpeta (Office pedirá «Conceder acceso» para esa carpeta).

**Permisos que verá el usuario** (una vez cada uno): «Pilas quiere acceder a datos de otras apps» (o la
Terminal, si corre los helpers a mano) y «Pilas quiere controlar Microsoft Excel» (Automatización; uno por app
de Office). Si se negó el segundo, osascript falla con -1743 y el helper responde con
`"permission": "automation"` y los pasos (Ajustes del Sistema › Privacidad y seguridad › Automatización).

**Qué mide `pptx_check` en Mac.** Las mismas tres revisiones que en Windows (desborde, encimado, fuera de la
diapositiva) con las mismas tolerancias (`find_issues`, copia de la regla de `office.ps1`): PowerPoint da
`left position/top/width/height` de cada forma y `bound left/top/width/height` del `text range` de su `text
frame`, y python-pptx pone nombres y textos. Diferencia con Windows: allá se mide con `TextFrame2`, aquí con el
`text frame` clásico (el de AppleScript). Lo que PowerPoint no mida (una forma sin posición, un texto sin caja)
**no se da por bueno**: sale en `"unmeasured"` y el modelo debe dibujarlo o acortarlo. Igual que en Windows,
no se mide el texto dentro de grupos, tablas ni SmartArt.

**Qué está verificado y qué no** (12 dic). Verificado en el diccionario real de Excel 16.118
(`/Applications/Microsoft Excel.app/Contents/Resources/Excel.sdef`, leído como archivo): `open workbook … update
links … read only … add to mru`, `calculate full`, `save workbook as … file format` (`PDF file format`, `Excel XML
file format`), `automation security`/`msoAutomationSecurityForceDisable`, `display alerts`, `enable events`,
`page setup object`, `fit to pages wide/tall`, `page orientation`; y la clase `text range` con `bound
left/top/width/height` (`Excel.sdef:7527-7537`, suite de texto compartida de Office). Word y PowerPoint no
están en esta Mac: sus términos vienen de documentación y scripts publicados (`save as … file format format
PDF`, `update field`, `compute statistics … statistic pages`, `save … in … as save as PDF`, `left position`,
`text range of text frame`). **Ningún AppleScript se ha ejecutado ni compilado**: la primera corrida real es la
prueba manual de abajo. Riesgos conocidos: una versión de PowerPoint mandó «guardar como PDF» a la impresora
([apple.stackexchange 350221](https://apple.stackexchange.com/questions/350221/powerpoints-save-as-pdf-in-applescript-results-in-print-job));
algunas versiones de Excel exportaban un PDF por hoja (el puente los junta en uno).

### Prueba manual en Mac (con Office real)

Antes: `git checkout f4-office-mac`; en la Mac de Fabian solo está Excel.

1. **Excel (esta Mac).** En la Terminal:
   ```bash
   cd engine/skills/office
   printf '%s' '{"sheets":[{"name":"R","rows":[[2],[0]],"cells":{"A3":{"formula":"A1/A2"},"A4":{"formula":"SUM(A1:A2)"}}}]}' > ~/Desktop/prueba.spec.json
   node run.mjs xlsx_create ~/Desktop/prueba.spec.json ~/Desktop/prueba.xlsx
   node run.mjs xlsx_recalc ~/Desktop/prueba.xlsx
   ```
   Diálogos esperados: «Terminal quiere acceder a datos de otras apps» → **Permitir**; «Terminal quiere
   controlar Microsoft Excel» → **Permitir**. Resultado esperado: `"recalculated": true`, `"formula_cells": 2`
   y `"errors": [{"cell": "R!A3", "value": "#DIV/0!", …}]`; Excel se cierra solo si no estaba abierto.
   Luego `node run.mjs office_render ~/Desktop/prueba.xlsx --out ~/Desktop/prueba-png` → `"rendered": true` y
   un `page-1.png`. Para negar a propósito: Ajustes del Sistema › Privacidad y seguridad › Automatización →
   apagar Excel para Terminal y repetir `xlsx_recalc`: debe salir el error con `"permission": "automation"`.
   Todo junto: `PILAS_OFFICE_MAC_LIVE=1 $PY -m pytest tests -q -p no:cacheprovider` (corre las de Excel).
2. **Desde Pilas.** Pedirle «hazme un Excel con ventas de enero a marzo y un margen con fórmula, y revisa
   que no tenga errores». Los mismos diálogos, ahora con «Pilas»; y la vista previa del `.xlsx` debe dibujarse.
3. **Word y PowerPoint (en una Mac que los tenga).** `docx_create` con un `{"type": "toc"}` y luego
   `node run.mjs office_tool fields informe.docx` → `"tables_of_contents": 1`, `"pages" ≥ 2`; `pptx_create`
   de una portada con una forma encima del subtítulo y `node run.mjs pptx_check deck.pptx` → un `overlap` en la
   diapositiva 1 y `"unmeasured": []`; `office_tool pdf`/`convert` de un `.doc` y un `.ppt`. Si sale «esta versión
   de … no entendió el script», copiar el error: es un término del diccionario que cambió.
4. **Sin la app.** En esta Mac, `node run.mjs pptx_check deck.pptx` → `"checked": false`, `"reason": "Microsoft
   PowerPoint is not installed"` y la guía «Esto necesita Microsoft PowerPoint para Mac…».

Para ver el AppleScript que se manda: `$PY -c "import sys; sys.path.insert(0,'scripts'); import office_mac;
print(office_mac.build_script('excel','recalc'))"`.

## Límites

- Sin Office instalado, crear y leer funcionan; revisar visualmente, recalcular y llenar índices no
  (los helpers lo dicen y salen con 0). En Mac cuenta la app de cada paso: con solo Excel se recalcula, pero
  `pptx_check` dice que falta PowerPoint.
- Sin `uv` no se puede armar el Python (el lanzador lo dice).
- python-pptx no crea SmartArt ni animaciones (los que ya existen se conservan).
- Un archivo abierto en el Office del usuario no se puede guardar: el helper pide cerrarlo.
