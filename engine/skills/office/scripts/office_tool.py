#!/usr/bin/env python3
"""Ask the installed Microsoft Office to do what the Python libraries cannot.

  office_tool.py fields  report.docx [--out x.docx]   update every field + table of contents, save (Word)
  office_tool.py pdf     file.docx|xlsx|pptx [--out x.pdf]
  office_tool.py convert old.doc|.xls|.ppt [--out new.docx|.xlsx|.pptx]   legacy -> modern format

Office runs hidden in its own instance with macros disabled and is always closed afterwards.
Prints the JSON from office.ps1, e.g. {"ok": true, "output": "...", "pages": 7, "tables_of_contents": 1}.
For Excel formulas use xlsx_recalc.py; to look at the result use office_render.py.
"""
from __future__ import annotations

import argparse
import json
import sys

from office_bridge import office_available, run_office


def main(argv=None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("op", choices=["fields", "pdf", "convert"])
    ap.add_argument("file")
    ap.add_argument("--out")
    ap.add_argument("--timeout", type=int, default=180)
    args = ap.parse_args(argv)
    if not office_available():
        print(json.dumps({"ok": False, "error": "Microsoft Office is not installed"}), file=sys.stderr)
        return 1
    res = run_office(args.op, args.file, args.out, timeout=args.timeout)
    print(json.dumps(res, ensure_ascii=False), file=sys.stdout if res.get("ok") else sys.stderr)
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
