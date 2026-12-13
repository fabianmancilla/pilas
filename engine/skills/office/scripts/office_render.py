#!/usr/bin/env python3
"""Render any Office file (.pptx .docx .xlsx, also .pdf) to PNG pages so you can LOOK at the result.

Pipeline: the installed Microsoft Office (Windows: COM via office.ps1; Mac: AppleScript) exports a PDF, then
pypdfium2 rasterizes each page. With --grid it also writes one overview image with
every page as a thumbnail (cheapest way to check a whole deck at once).

Usage:
  office_render.py deck.pptx                    # PNGs in a temp folder
  office_render.py deck.pptx --out render/ --grid
  office_render.py report.docx --pages 1-3 --width 1200

Output JSON: {"ok": true, "pdf": "...", "pages": ["page-1.png", ...], "grid": "grid.png"}
Without Office: {"ok": true, "rendered": false, "reason": ...} (exit 0) — fall back to *_read.py.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
import tempfile
from pathlib import Path

from office_bridge import kind_of, missing_reason, office_available, run_office


def parse_pages(spec: str | None, total: int) -> list[int]:
    if not spec:
        return list(range(total))
    out: list[int] = []
    for part in spec.split(","):
        a, _, b = part.strip().partition("-")
        lo = int(a)
        hi = int(b) if b else lo
        out += [i - 1 for i in range(lo, hi + 1) if 1 <= i <= total]
    return sorted(set(out))


def rasterize(pdf: Path, out_dir: Path, width: int, pages: str | None) -> list[Path]:
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(str(pdf))
    files = []
    try:
        for i in parse_pages(pages, len(doc)):
            page = doc[i]
            w_pt, _ = page.get_size()
            img = page.render(scale=width / w_pt).to_pil()
            f = out_dir / f"page-{i + 1}.png"
            img.save(f)
            files.append(f)
            page.close()
    finally:
        doc.close()
    return files


def make_grid(files: list[Path], dest: Path, cell: int = 480) -> Path:
    from PIL import Image, ImageDraw

    cols = min(4, max(1, math.ceil(math.sqrt(len(files)))))
    thumbs = []
    for f in files:
        im = Image.open(f).convert("RGB")
        im.thumbnail((cell, cell))
        thumbs.append(im)
    th = max(t.height for t in thumbs)
    rows = math.ceil(len(thumbs) / cols)
    pad, label = 12, 22
    sheet = Image.new("RGB", (cols * (cell + pad) + pad, rows * (th + pad + label) + pad), (236, 239, 244))
    draw = ImageDraw.Draw(sheet)
    for n, t in enumerate(thumbs):
        x = pad + (n % cols) * (cell + pad)
        y = pad + (n // cols) * (th + pad + label)
        draw.text((x, y), str(n + 1), fill=(60, 66, 80))
        sheet.paste(t, (x, y + label))
    sheet.save(dest)
    return dest


def main(argv=None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description="Render an Office file to PNG pages (needs Microsoft Office).",
                                 epilog=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--out", help="folder for the PNGs (default: a new temp folder)")
    ap.add_argument("--width", type=int, default=1280, help="page width in pixels (default 1280)")
    ap.add_argument("--pages", help="e.g. 1-3,5 (default: all)")
    ap.add_argument("--grid", action="store_true", help="also write grid.png with every page")
    ap.add_argument("--timeout", type=int, default=180)
    args = ap.parse_args(argv)

    src = Path(args.file).resolve()
    if not src.exists():
        print(json.dumps({"ok": False, "error": f"no such file: {src}"}), file=sys.stderr)
        return 1
    out_dir = Path(args.out).resolve() if args.out else Path(tempfile.mkdtemp(prefix="pilas-office-"))
    out_dir.mkdir(parents=True, exist_ok=True)

    if src.suffix.lower() == ".pdf":
        pdf = src
    else:
        if not office_available(kind_of(src)):
            print(json.dumps({"ok": True, "rendered": False, "reason": missing_reason(kind_of(src)),
                              "guidance": "Check the file with the *_read.py helpers instead."}))
            return 0
        pdf = out_dir / (src.stem + ".pdf")
        res = run_office("pdf", src, pdf, timeout=args.timeout)
        if not res.get("ok"):
            print(json.dumps(res, ensure_ascii=False), file=sys.stderr)
            return 1

    files = rasterize(pdf, out_dir, args.width, args.pages)
    result = {"ok": True, "rendered": True, "pdf": str(pdf), "pages": [str(f) for f in files]}
    if args.grid and files:
        result["grid"] = str(make_grid(files, out_dir / "grid.png"))
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}), file=sys.stderr)
        sys.exit(1)
