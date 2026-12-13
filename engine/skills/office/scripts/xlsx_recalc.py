#!/usr/bin/env python3
"""Recalculate a workbook's formulas with the installed Microsoft Excel and report formula errors.

openpyxl never computes formulas. Excel (Windows: COM; Mac: Excel for Mac via AppleScript; macros off) opens the file,
runs a full recalculation and saves it, so cached values become readable
(`xlsx_read.py --data-only`). Then every formula cell is checked for Excel errors.

Usage:
  xlsx_recalc.py book.xlsx
  xlsx_recalc.py book.xlsx --out recalced.xlsx

Output JSON:
  {"ok": true, "recalculated": true, "output": "...", "formula_cells": 12,
   "with_cached_values": 12, "errors": [{"cell": "Hoja1!C7", "value": "#DIV/0!", "formula": "=A7/B7"}]}
Fix every entry in "errors" before you call the workbook done.
Without Excel: {"ok": true, "recalculated": false, ...} (exit 0); errors are then unknown.
If the file is open in Excel the save fails: ask the user to close it.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from office_bridge import missing_reason, office_available, run_office

EXCEL_ERRORS = ("#DIV/0!", "#N/A", "#NAME?", "#NULL!", "#NUM!", "#REF!", "#VALUE!", "#SPILL!", "#CALC!", "#GETTING_DATA")


def check(path: Path, limit: int = 50):
    from openpyxl import load_workbook

    wb_f = load_workbook(path, data_only=False)
    wb_v = load_workbook(path, data_only=True)
    formulas = cached = 0
    errors = []
    for name in wb_f.sheetnames:
        ws_f, ws_v = wb_f[name], wb_v[name]
        for row in ws_f.iter_rows():
            for cell in row:
                v = cell.value
                f = v if isinstance(v, str) and v.startswith("=") else getattr(v, "text", None)
                if not f:
                    continue
                formulas += 1
                got = ws_v[cell.coordinate].value
                if got is not None:
                    cached += 1
                if isinstance(got, str) and got.strip() in EXCEL_ERRORS and len(errors) < limit:
                    errors.append({"cell": f"{name}!{cell.coordinate}", "value": got.strip(), "formula": str(f)})
    return formulas, cached, errors


def main(argv=None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description="Recalculate .xlsx formulas with Microsoft Excel and list errors.")
    ap.add_argument("file", help="path to .xlsx file")
    ap.add_argument("--out", help="output path (default: replace input)")
    ap.add_argument("--timeout", type=int, default=180, help="seconds to wait for Excel (default 180)")
    args = ap.parse_args(argv)

    src = Path(args.file).resolve()
    if not src.exists():
        print(json.dumps({"ok": False, "error": f"no such file: {src}"}), file=sys.stderr)
        return 1
    if not office_available("excel"):
        formulas, cached, errors = check(src)
        print(json.dumps({"ok": True, "recalculated": False, "reason": missing_reason("excel").replace("Microsoft Office", "Microsoft Excel"),
                          "formula_cells": formulas, "with_cached_values": cached, "errors": errors}, ensure_ascii=False))
        return 0
    res = run_office("recalc", src, args.out, timeout=args.timeout)
    if not res.get("ok"):
        print(json.dumps(res, ensure_ascii=False), file=sys.stderr)
        return 1
    dest = Path(res.get("output") or src)
    formulas, cached, errors = check(dest)
    print(json.dumps({"ok": True, "recalculated": True, "output": str(dest), "formula_cells": formulas,
                      "with_cached_values": cached, "errors": errors}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}), file=sys.stderr)
        sys.exit(1)
