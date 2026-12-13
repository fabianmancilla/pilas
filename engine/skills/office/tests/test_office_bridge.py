"""Pilas: the bridge with the installed Microsoft Office (office.ps1 / office_bridge.py).

What must always hold: Word fields/TOC get updated, every format renders, legacy files convert,
and no hidden Excel/Word is ever left running — not after success, not after an error, and an
orphan left by a killed caller is swept on the next call.

Windows: runs whenever Office is installed. Mac: these drive the real Office for Mac (AppleScript,
permission prompts), so they only run on request: PILAS_OFFICE_MAC_LIVE=1 (docs/OFFICE.md).
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"
sys.path.insert(0, str(SCRIPTS))
from office_bridge import PS1, _powershell, office_available, run_office  # noqa: E402

WIN = os.name == "nt"
MAC_LIVE = sys.platform == "darwin" and os.environ.get("PILAS_OFFICE_MAC_LIVE") == "1"
pytestmark = pytest.mark.skipif(not ((WIN or MAC_LIVE) and office_available()),
                                reason="Microsoft Office not installed (Mac: set PILAS_OFFICE_MAC_LIVE=1)")
windows_only = pytest.mark.skipif(not WIN, reason="Windows: COM instances and leases")


def needs(*kinds):
    # Windows: any Office (as before). Mac: the Office for Mac apps the test drives.
    return pytest.mark.skipif(not all(office_available(k) for k in kinds), reason=f"needs {', '.join(kinds)}")


def run(script, *args):
    proc = subprocess.run([sys.executable, str(SCRIPTS / script), *map(str, args)],
                          capture_output=True, text=True, encoding="utf-8", check=False)
    assert proc.returncode == 0, proc.stderr
    try:
        return json.loads(proc.stdout)
    except ValueError:
        return {"text": proc.stdout}


def pids(name):
    if not WIN:
        app = {"EXCEL": "Microsoft Excel", "WINWORD": "Microsoft Word"}[name]
        out = subprocess.run(["/usr/bin/pgrep", "-f", f"/Contents/MacOS/{app}$"], capture_output=True, text=True,
                             check=False).stdout
        return {int(p) for p in out.split()}
    out = subprocess.run(["tasklist", "/FI", f"IMAGENAME eq {name}.EXE", "/FO", "CSV", "/NH"],
                         capture_output=True, text=True, errors="replace", check=False).stdout
    return {int(l.split('","')[1]) for l in out.splitlines() if l.startswith('"')}


@pytest.fixture
def no_leftovers():
    before = {n: pids(n) for n in ("EXCEL", "WINWORD")}
    yield
    time.sleep(1)
    for n, had in before.items():
        assert pids(n) - had == set(), f"quedó un {n} corriendo"


def make_docx(path, toc=True):
    spec = {"blocks": ([{"type": "toc"}] if toc else []) + [
        {"type": "heading", "text": "Introducción", "level": 1},
        {"type": "paragraph", "text": "Hola"},
        {"type": "page_break"},
        {"type": "heading", "text": "Resultados", "level": 1},
        {"type": "paragraph", "text": "Mundo"}]}
    sp = path.with_suffix(".json")
    sp.write_text(json.dumps(spec), encoding="utf-8")
    run("docx_create.py", sp, path)


@needs("word")
def test_word_fields_fill_the_toc(tmp_path, no_leftovers):
    doc = tmp_path / "informe.docx"
    make_docx(doc)
    res = run("office_tool.py", "fields", doc)
    assert res["ok"] and res["tables_of_contents"] == 1 and res["pages"] >= 2
    text = run("docx_read.py", doc, "--text")
    body = json.dumps(text, ensure_ascii=False)
    assert "Introducción" in body and "Resultados" in body


@needs("word", "excel")
def test_render_word_and_excel(tmp_path, no_leftovers):
    doc = tmp_path / "a.docx"
    make_docx(doc, toc=False)
    r = run("office_render.py", doc, "--out", tmp_path / "w", "--width", "600")
    assert r["rendered"] and len(r["pages"]) == 2
    sp = tmp_path / "x.json"
    sp.write_text(json.dumps({"sheets": [{"name": "H", "rows": [["a", 1], ["b", 2]]}]}), encoding="utf-8")
    run("xlsx_create.py", sp, tmp_path / "x.xlsx")
    r = run("office_render.py", tmp_path / "x.xlsx", "--out", tmp_path / "e")
    assert r["rendered"] and len(r["pages"]) >= 1


@needs("word", "excel")
def test_convert_and_error_leave_nothing(tmp_path, no_leftovers):
    doc = tmp_path / "b.docx"
    make_docx(doc, toc=False)
    pdf = run_office("pdf", doc, tmp_path / "b.pdf")
    assert pdf["ok"] and Path(pdf["output"]).stat().st_size > 1000
    bad = tmp_path / "roto.xlsx"
    bad.write_bytes(b"esto no es un libro de Excel")
    res = run_office("recalc", bad)
    assert res["ok"] is False and res["error"]


@needs("powerpoint")
def test_pptx_check_finds_overlap_and_16x9_is_centered(tmp_path):
    spec = {"slides": [
        {"layout": "title", "title": "Café", "subtitle": "Donde tu energía se recarga",
         "shapes": [{"type": "rounded_rectangle", "left": 5.5, "top": 4.2, "width": 2.5, "height": 0.6, "text": "Encima"}]},
        {"layout": "title_content", "title": "Bien", "bullets": ["uno", "dos"]}]}
    sp = tmp_path / "d.json"
    sp.write_text(json.dumps(spec), encoding="utf-8")
    deck = tmp_path / "d.pptx"
    run("pptx_create.py", sp, deck)
    res = run("pptx_check.py", deck)
    assert res["checked"] and res["slides"] == 2
    kinds = {(i["slide"], i["kind"]) for i in res["issues"]}
    assert (1, "overlap") in kinds and not any(s == 2 for s, _ in kinds), res["issues"]
    from pptx import Presentation
    prs = Presentation(str(deck))
    title = prs.slides[1].shapes.title
    assert abs((title.left + title.width / 2) - prs.slide_width / 2) < prs.slide_width * 0.02
    assert title.height > 0


def test_xlsx_chart_keeps_its_axes(tmp_path):
    spec = {"sheets": [{"name": "V", "rows": [["Mes", "Ventas"], ["Ene", 3], ["Feb", 5]],
                        "charts": [{"type": "bar", "data": "B1:B3", "categories": "A2:A3", "anchor": "D2", "width": 18}]}]}
    sp = tmp_path / "c.json"
    sp.write_text(json.dumps(spec), encoding="utf-8")
    book = tmp_path / "c.xlsx"
    run("xlsx_create.py", sp, book)
    import zipfile
    xml = zipfile.ZipFile(book).read("xl/charts/chart1.xml").decode()
    import re
    assert re.findall(r'<(?:c:)?delete val="(\d)"', xml) == ["0", "0"], xml[:300]


@windows_only
def test_sweep_kills_an_orphan_of_a_dead_caller(tmp_path):
    lease_dir = Path(os.environ["USERPROFILE"]) / ".pilas" / "tools" / "office-com"
    lease_dir.mkdir(parents=True, exist_ok=True)
    # A stand-in for an orphaned Office process, and a caller that already died.
    victim = subprocess.Popen(["ping", "-n", "120", "127.0.0.1"], stdout=subprocess.DEVNULL)
    dead = subprocess.Popen(["cmd", "/c", "exit"]); dead.wait()
    start = subprocess.run([_powershell(), "-NoProfile", "-Command", f"(Get-Process -Id {victim.pid}).StartTime.ToFileTimeUtc()"],
                           capture_output=True, text=True, check=True).stdout.strip()
    lease = lease_dir / f"{victim.pid}.json"
    lease.write_text(json.dumps({"owner": dead.pid, "ownerStart": 1, "office": victim.pid,
                                 "officeStart": int(start), "app": "excel", "file": "x"}), encoding="utf-8")
    try:
        out = subprocess.run([_powershell(), "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(PS1), "-Op", "sweep"],
                             capture_output=True, text=True, check=True).stdout
        assert json.loads(out.strip().splitlines()[-1])["swept"] >= 1
        assert victim.wait(timeout=10) is not None
        assert not lease.exists()
    finally:
        if victim.poll() is None:
            victim.kill()
