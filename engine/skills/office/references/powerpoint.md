# PowerPoint (.pptx)

Helper names below run as `node "<skill dir>/run.mjs" <helper> …` (see SKILL.md).

Create, inspect, and edit PowerPoint (.pptx) presentations using the
python-pptx library. Five helper scripts cover deck creation from a JSON
spec, structured read-back, in-place edits, template-driven brand decks,
and slide rendering — all offline, no PowerPoint installation required.

## When to Use

- The user asks to build a slide deck, report presentation, or pitch deck.
- You need to extract text, notes, tables, chart data, or images from a
  .pptx someone shared.
- You need to update an existing deck: replace text, refresh or patch
  chart data, swap a logo, duplicate/remove/reorder slides, set
  backgrounds, footers, hyperlinks, or speaker notes.
- You must produce an on-brand deck from a company .pptx template.
- Do NOT use this for .ppt (legacy binary) files — convert them first with
  `run office_tool convert old.ppt` (uses the installed PowerPoint).

## How to Run

All helpers take `--help`, print JSON to stdout, and exit non-zero on
failure. `run X` = `node "<skill dir>/run.mjs" X` (see SKILL.md):

```bash
run pptx_create deck.json out.pptx
run pptx_read deck.pptx --outline      # full JSON outline
run pptx_read deck.pptx --notes        # speaker notes
run pptx_read deck.pptx --images ./img # export pictures
run pptx_edit deck.pptx --replace-text "Old Corp" "New Corp"
run pptx_edit deck.pptx --chart-data update.json
run pptx_edit deck.pptx --duplicate-slide 2
run pptx_edit deck.pptx --remove-slide 3 --move-slide 2 0
run pptx_from_template brand.pptx out.pptx --values vals.json
run office_render deck.pptx --grid      # slide PNGs + overview
```

Author JSON specs with `write`; inspect script output and generated
JSON with `read`.

## Quick Reference

| Task | Command |
|---|---|
| New deck from spec | `pptx_create spec.json out.pptx` |
| 16:9 vs 4:3 | `"slide_size": "16:9"` or `"4:3"` in the spec |
| Outline as JSON | `pptx_read deck.pptx --outline` |
| Export images | `pptx_read deck.pptx --images DIR` |
| Replace text | `pptx_edit deck.pptx --replace-text OLD NEW` |
| Replace chart data | `pptx_edit deck.pptx --chart-data spec.json` |
| Patch one series | same flag, spec with `"ops"` (see below) |
| Swap picture | `pptx_edit deck.pptx --swap-image N NAME new.png` |
| Duplicate slide | `pptx_edit deck.pptx --duplicate-slide N` |
| Remove slide | `pptx_edit deck.pptx --remove-slide N` |
| Reorder slide | `pptx_edit deck.pptx --move-slide FROM TO` |
| Slide background | `pptx_edit deck.pptx --set-background N RRGGBB` |
| Hyperlink runs | `pptx_edit deck.pptx --hyperlink N TEXT URL` |
| Slide number on | `pptx_edit deck.pptx --enable-slide-number N` |
| Footer text | `pptx_edit deck.pptx --set-footer N TEXT` |
| Set notes | `pptx_edit deck.pptx --set-notes N TEXT` |
| Append notes | `pptx_edit deck.pptx --append-notes N TEXT` |
| Fill template | `pptx_from_template tpl.pptx out.pptx --values v.json` |
| Render slide PNGs | `office_render deck.pptx --grid [--out DIR]` |

## Procedure

### 1. Create a deck

Write a JSON spec (see `pptx_create --help` for the full format), then
run `pptx_create`. Per slide you can set: `layout` (title,
title_content, section, two_content, title_only, blank), `title`,
`subtitle`, `bullets` (strings, or dicts with `level` 0-4, `size` pt,
`bold`, `italic`, `font`, `color` hex, `link` URL for a hyperlink),
`background` (solid hex), `footer` (text; enables the layout's footer
placeholder), `slide_number` (true; enables the layout's slide-number
placeholder), `images` (path + left/top/width/height in inches), `tables`
(`rows` as list-of-lists), `shapes` (rectangle, rounded_rectangle, oval,
diamond, right_arrow, chevron, with `fill` hex + optional `text`),
`charts` (bar, bar_h, line, pie with `categories` + `series`), and
`notes` (speaker notes).

### 2. Read a deck

`pptx_read deck.pptx --outline` returns slide size, layout inventory,
and per slide: layout name, all shape texts, table cells, image inventory
(filename/ext/bytes), chart categories/series/values, and speaker notes.
Use `--images DIR` to dump embedded pictures to files, then
`read` an exported image if you need to see its content (vision models only).

### 3. Edit a deck

`pptx_edit` combines operations in one pass; use `--output` to keep the
original. Text replacement scans slide shapes, table cells, and notes.
Image swap retargets the picture's relationship id so position and size
are preserved. Slide removal drops the relationship and the `<p:sldId>`
entry; reorder moves the `<p:sldId>` element within `<p:sldIdLst>`
(python-pptx has no public API for either — the script does the XML-level
work). `--duplicate-slide N` appends an independent deep copy of slide N:
shape XML plus image/media/hyperlink relationships are cloned and rIds
remapped, so editing the copy never touches the original. Chart slides
are refused (see Pitfalls). `--set-notes`/`--append-notes` edit speaker
notes; `--set-background`, `--hyperlink`, `--enable-slide-number`, and
`--set-footer` handle deck polish.

Chart updates take a JSON spec via `--chart-data`. Full replace:
`{"slide": 0, "chart": 0, "categories": [...], "series": {...}}`. For
surgical edits, pass `"ops"` instead — a list of
`{"op": "update_series", "name": ..., "values": [...]}`,
`add_series`, `remove_series`, `rename_category` (`from`/`to` or
`index`), and `set_title`. python-pptx can only swap a chart's entire
dataset (`replace_data`), so ops are implemented as read-existing →
modify → replace; the per-part UX is a wrapper, and any chart data not
expressible as categories + numeric series will be normalized by the
round-trip.

### 4. Build from a template

`pptx_from_template` opens a brand .pptx, replaces every
`{{token}}` from a values JSON across slides/tables/notes, and can append
new slides that use the template's own layouts (by layout name or index)
so they inherit the master's fonts and colors. Tip: to start from a
template with zero slides, delete existing ones afterward with
`pptx_edit --remove-slide`.

### 5. Visual verification

`run office_render deck.pptx --grid` makes the installed PowerPoint export
a PDF and rasterizes one PNG per slide plus `grid.png` (all slides as
thumbnails). Output JSON lists the paths — `read` grid.png first (one image
for the whole deck), then single slides where something looks off. Without
Office it exits 0 with `{"rendered": false}`; fall back to the JSON outline
from `pptx_read`, which verifies content and structure, just not visuals.

## Pitfalls

- **Run splitting**: PowerPoint fragments paragraph text into runs at
  spell-check and edit boundaries. `--replace-text` first merges adjacent
  runs whose formatting is identical, so matches split across such runs
  are replaced with formatting fully preserved. Only when a match spans
  *genuinely differently-formatted* runs is the paragraph rewritten with
  the first run's formatting — verify those slides after replacement.
- **Chart slides cannot be duplicated**: each chart relationship embeds a
  separate XLSX workbook part; cloning that graph reliably is not
  supported, so `--duplicate-slide` refuses chart slides cleanly instead
  of corrupting the deck. Rebuild the chart on a new slide instead.
  External-hyperlink and image/media rels are carried over; layout and
  notes rels are recreated fresh.
- **Chart ops are a wrapper**: python-pptx replaces the whole dataset;
  `"ops"` round-trips existing plot data through `replace_data`, and
  changing chart *type* is not possible.
- **Reordering is XML-level**: python-pptx has no supported reorder API.
  `--move-slide` manipulates `<p:sldIdLst>` directly; safe for ordinary
  decks but re-read the deck afterward to confirm.
- **Copying slides between decks is unsupported** — duplication works
  only within one deck, where layouts and masters are shared.
- Footer/slide-number enablement copies the placeholder from the slide's
  layout; on layouts without those placeholders, `--set-footer` fails
  with a clear message (add a textbox instead).
- Hyperlinks apply to whole runs; `--hyperlink` links every run
  containing the given text on that slide.
- The default python-pptx template is 4:3; the create script sets 16:9
  unless the spec says otherwise. Custom templates keep their own size.
- Layout indexes vary by template. For brand templates, list layout names
  first: `pptx_read template.pptx --outline` (`layouts_available`).
- `slide.shapes.title` is None on blank layouts — the create script
  handles this, but remember it when writing ad-hoc python-pptx code.
- Always pass `encoding="utf-8"` when writing spec files; tokens like
  `{{city}}` may be filled with non-ASCII values.

## Verification

1. After any create/edit, run `pptx_read OUT.pptx --outline` and check
   slide count, texts, tables, notes, and chart values match intent.
2. `--images DIR` then file-size check confirms pictures embedded.
3. `pptx_check deck.pptx` — the installed PowerPoint measures where every
   text really lands and lists overflow / overlap / off_slide issues. Fix
   them all (works without seeing images).
4. Render with `office_render deck.pptx --grid` and look at the PNGs —
   this catches overlapping shapes, truncated text, and color problems the
   outline cannot. If you cannot view images, rely on the outline.
