#!/usr/bin/env python3
"""Check a .pptx layout with the real PowerPoint engine: text overflowing its box, overlapping text, things off the slide.

Works for every model (no need to see images): PowerPoint opens the deck hidden and measures
where each text really lands. Fix every issue, re-run until "issues" is empty.
Mac (PowerPoint for Mac via AppleScript): same checks; any text PowerPoint could not measure is
listed in "unmeasured" (unknown, not OK: render it and look, or shorten it).

Usage:
  pptx_check.py deck.pptx

Output JSON:
  {"ok": true, "checked": true, "slides": 5, "issues": [
     {"slide": 1, "kind": "overlap", "shapes": ["Subtitle 2", "Rounded Rectangle 4"], "text": [...], "detail": "..."},
     {"slide": 3, "kind": "overflow", "shape": "Content Placeholder 2", "text": "...", "detail": "..."},
     {"slide": 4, "kind": "off_slide", "shape": "Table 3", "detail": "..."}]}
Typical fixes: shorter text or fewer bullets, smaller "size", move/resize the shape ("left/top/width/height"),
split the slide in two. Without PowerPoint: {"ok": true, "checked": false} (exit 0).
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from office_bridge import missing_reason, office_available, run_office


def main(argv=None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description="Check a .pptx layout with PowerPoint (overflow, overlap, off-slide).",
                                 epilog=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--timeout", type=int, default=180)
    args = ap.parse_args(argv)
    src = Path(args.file).resolve()
    if not src.exists():
        print(json.dumps({"ok": False, "error": f"no such file: {src}"}), file=sys.stderr)
        return 1
    if not office_available("powerpoint"):
        out = {"ok": True, "checked": False, "reason": missing_reason("powerpoint").replace("Microsoft Office", "Microsoft PowerPoint")}
        if sys.platform == "darwin":
            from office_mac import missing_app_message

            out["guidance"] = missing_app_message("powerpoint", "inspect")
        print(json.dumps(out, ensure_ascii=False))
        return 0
    if sys.platform == "darwin":
        from office_mac import inspect_deck

        res = inspect_deck(src, timeout=args.timeout)
        if not res.get("ok"):
            print(json.dumps(res, ensure_ascii=False), file=sys.stderr)
            return 1
        print(json.dumps({"ok": True, "checked": True, "engine": res["engine"], "slides": res.get("slides"),
                          "issues": res["issues"], "unmeasured": res["unmeasured"]}, ensure_ascii=False))
        return 0
    res = run_office("inspect", src, timeout=args.timeout)
    if not res.get("ok"):
        print(json.dumps(res, ensure_ascii=False), file=sys.stderr)
        return 1
    issues = res.get("issues") or []
    if isinstance(issues, dict):  # ConvertTo-Json flattens a one-item array
        issues = [issues]
    print(json.dumps({"ok": True, "checked": True, "slides": res.get("slides"), "issues": issues}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}), file=sys.stderr)
        sys.exit(1)
