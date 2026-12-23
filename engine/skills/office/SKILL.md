---
name: office
description: Úsalo cuando haya que crear, editar o revisar un archivo de PowerPoint, Excel o Word, o sacarle PDF o imágenes. Lo arma y lo comprueba con el Office instalado. No para solo leer datos de un .csv ni para escribir un texto que no va en un archivo de Office.
---

# Office files

Small CLIs (python-pptx, openpyxl, python-docx) build and edit the files; the user's
installed Microsoft Office (macros off) does what those libraries cannot: recalculate
formulas, fill Word fields/TOC, export PDF, render pages, measure slide layout.
- Windows: Office by COM, hidden, always closed afterwards.
- Mac: Microsoft Excel/Word/PowerPoint for Mac by AppleScript, on a copy; only what Pilas opened
  is closed. Each step needs its own app (`xlsx_recalc` → Excel, `office_tool fields` → Word,
  `pptx_check` → PowerPoint). The first use asks the user to allow Pilas to control that app.

## Run

Every helper: `node "<this skill's dir>/run.mjs" <helper> [args]` — below written `run <helper>`.
Use the absolute path of this skill's folder. `run --list` lists helpers; each has `--help`.
The first call prepares a private Python (~1 min, once). Helpers print JSON; exit ≠ 0 = failed.

## Procedure

1. Read the reference for the format before working (they list every spec field and flag):
   `references/powerpoint.md`, `references/excel.md`, `references/word.md`
   (Excel row/column shifting: `references/restructuring.md`; Word review XML:
   `references/revisions-and-comments.md`).
2. New file: write a JSON spec with `write` as `<output>.spec.json` next to the output (keep it:
   editing the spec and re-running regenerates the file), then `run pptx_create|xlsx_create|docx_create spec out`.
   Existing file: `*_read` first, then `*_edit` (writes in place unless you pass an output path).
   Brand look: build from the user's template (`pptx_from_template`, `docx_template`) when one exists.
3. Check before saying it's done:
   - PowerPoint: `run pptx_check deck.pptx` (PowerPoint measures the real layout) → fix every issue
     (overflow, overlap, off_slide) in the spec and rebuild until `issues` is empty. If you can see
     images, also `run office_render deck.pptx --grid` and `read` the grid.png (contrast, charts).
   - Excel with formulas: `run xlsx_recalc book.xlsx` → fix every cell in `errors`, re-run until empty.
   - Word with TOC, page numbers or fields: `run office_tool fields doc.docx`; render if layout matters.
4. Tell the user the output path. Legacy `.ppt/.xls/.doc`: `run office_tool convert old.xls` first.

## Pitfalls

- Never unzip and edit the XML, never `write` over an Office file: always the helpers.
- A file open in the user's Office can't be saved: ask them to close it, then retry.
- No Office, or (Mac) not the app that step needs: create/edit still work; the helper says what is
  missing (`checked`/`recalculated`/`rendered: false`, or an `error`). Tell the user, don't retry.
- `"permission": "automation"` in an error: macOS blocked control of Office. Give the user the steps
  in `error` (System Settings › Privacy & Security › Automation) and retry after they allow it.
- Mac `pptx_check`: shapes in `unmeasured` were not measured (unknown, not OK): render and look,
  or keep that text short.
- python-pptx cannot create SmartArt or animations (existing ones are kept untouched).
- Text in Word/PowerPoint is split into runs: replace helpers merge equal-format runs first.
- Spec files are UTF-8 JSON; sizes in inches, colors `RRGGBB`.
