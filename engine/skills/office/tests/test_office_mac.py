"""Pilas: the bridge with Microsoft Office for Mac (AppleScript, scripts/office_mac.py).

Nothing here runs AppleScript or touches a real Office app: the scripts are checked as text, and the
whole flow (staging copy, osascript arguments, copy back, errors) runs against a fake osascript.
The live check with real Office is manual (docs/OFFICE.md › Prueba manual en Mac).
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"
sys.path.insert(0, str(SCRIPTS))
import office_mac as om  # noqa: E402

unix_only = pytest.mark.skipif(os.name == "nt", reason="the fake osascript is a Unix script")


# ── AppleScript text ─────────────────────────────────────────────────────────────────────────────

def test_literal_escapes_quotes_backslashes_and_line_breaks():
    assert om.as_literal('Informe "final"\\v2') == '"Informe \\"final\\"\\\\v2"'
    assert om.as_literal("a\nb\tc") == '"a\\nb\\tc"'
    assert "\n" not in om.as_literal("uno\ndos")


OPENERS = [(re.compile(r"^on (run|\w+\()"), "handler"), (re.compile(r"^tell application id \"[^\"]+\"$"), "tell"),
           (re.compile(r"^with timeout of \d+ seconds$"), "timeout"), (re.compile(r"^try$"), "try"),
           (re.compile(r"^repeat\b"), "repeat"), (re.compile(r"^(if|else if) .* then$"), "if")]
CLOSERS = {"end run": "handler", "end tell": "tell", "end timeout": "timeout", "end try": "try",
           "end repeat": "repeat", "end if": "if"}


def assert_balanced(script: str) -> None:
    """Every block that opens closes, in order (catches template mistakes without compiling)."""
    stack = []
    for raw in script.splitlines():
        line = raw.strip()
        if not line or line.startswith("--"):
            continue
        if re.match(r"^end (c100|str_|opt)$", line):
            assert stack.pop() == "handler", raw
            continue
        if line in CLOSERS:
            assert stack and stack.pop() == CLOSERS[line], f"{raw!r} closes {stack}"
            continue
        if line.startswith("else if "):
            continue
        for rx, kind in OPENERS:
            if rx.match(line):
                stack.append(kind)
                break
    assert stack == [], stack


def optional_sources(script: str) -> list[str]:
    """The run-script sources embedded as literals, unescaped."""
    out = []
    for lit in re.findall(r'my opt\(("(?:[^"\\]|\\.)*")', script):
        out.append(lit[1:-1].replace("\\n", "\n").replace('\\"', '"').replace("\\\\", "\\"))
    return out


@pytest.mark.parametrize("kind,op", [(k, o) for k, ops in om.OPS.items() for o in ops])
def test_every_script_is_well_formed_and_safe(kind, op):
    s = om.build_script(kind, op, timeout=90)
    app = om.APPS[kind]
    assert s.startswith("-- Pilas:") and "on run argv" in s
    assert f'tell application id "{app.bundle_id}"' in s and "with timeout of 90 seconds" in s
    assert_balanced(s)
    for src in optional_sources(s):
        assert src.startswith("on run {d}") and f'tell application id "{app.bundle_id}"' in src
        assert_balanced(src)
    # Never «active …»: with the user's own documents open it would close or save one of theirs.
    assert not re.search(r"\bactive (workbook|document|presentation)\b", s)
    # Only what Pilas opened is closed (by its unique name), and Office quits only if it wasn't running.
    assert "repeat with nm in {docName, outName, docStem}" in s
    assert f"close ({app.doc} (contents of nm)) saving no" in s
    assert "if not appWasRunning then" in s and f"if (count of {app.docs}) = 0 then quit saving no" in s
    assert "automation security" in s  # macros off
    # The paths are never part of the script text.
    assert "/Users/" not in s and "Group Containers" not in s


def test_excel_scripts_use_its_dictionary_terms():
    rec = om.build_script("excel", "recalc")
    assert "calculate full" in rec and "save doc_" in rec
    assert "open workbook workbook file name inHFS update links do not update links read only false" in rec
    assert "set automation security to msoAutomationSecurityForceDisable" in rec
    assert "set display alerts to item 1 of saved_" in rec  # restores the user's settings
    pdf = om.build_script("excel", "pdf")
    assert "read only true" in pdf and "file format PDF file format" in pdf and "fit to pages wide of ps to 1" in pdf
    assert "file format Excel XML file format" in om.build_script("excel", "convert")


def test_word_and_powerpoint_scripts():
    f = om.build_script("word", "fields")
    assert "update field (every field of doc_)" in f and "compute statistics d statistic statistic pages" in f
    assert "file format format PDF" in om.build_script("word", "pdf")
    assert "file format format document" in om.build_script("word", "convert")
    i = om.build_script("powerpoint", "inspect")
    for term in ("left position of sh", "top of sh", "bound left of tr", "bound top of tr", "bound width of tr",
                 "bound height of tr", "text range of text frame of sh"):
        assert term in i
    assert "save doc_ in outHFS as save as PDF" in om.build_script("powerpoint", "pdf")


def test_wrong_operation_is_refused():
    with pytest.raises(ValueError):
        om.build_script("excel", "fields")


def test_paths_with_quotes_and_spaces_travel_as_arguments(tmp_path):
    staged = tmp_path / 'Mi "carpeta" con espacios' / "pilas-abc123.xlsx"
    out = staged.with_name("pilas-abc123-out.xlsx")
    args = om.osascript_args(staged, out, 'Libro "Q1".xlsx')
    assert args[1] == "-"  # script on stdin
    assert args[2:] == [str(staged), str(out), 'Libro "Q1".xlsx', "pilas-abc123.xlsx", "pilas-abc123-out.xlsx", "pilas-abc123"]


# ── Detection, sandbox, errors ───────────────────────────────────────────────────────────────────

def fake_apps(root: Path, *names: str) -> Path:
    for n in names:
        (root / f"{n}.app" / "Contents").mkdir(parents=True)
        (root / f"{n}.app" / "Contents" / "Info.plist").write_text("<plist/>")
    return root


def test_detects_only_the_installed_apps(tmp_path, monkeypatch):
    monkeypatch.setenv("PILAS_OFFICE_MAC_APPS", str(fake_apps(tmp_path, "Microsoft Excel")))
    monkeypatch.delenv("PILAS_OFFICE", raising=False)
    assert om.installed("excel") == tmp_path / "Microsoft Excel.app"
    assert om.installed("word") is None and om.installed("powerpoint") is None
    assert list(om.installed_apps()) == ["excel"]
    monkeypatch.setenv("PILAS_OFFICE", "0")
    assert om.installed("excel") is None


def test_default_apps_dirs_and_kinds(monkeypatch):
    monkeypatch.delenv("PILAS_OFFICE_MAC_APPS", raising=False)
    assert Path("/Applications") in om._app_dirs()
    assert om.kind_of("a.XLSX") == "excel" and om.kind_of("b.doc") == "word" and om.kind_of("c.ppt") == "powerpoint"
    assert om.kind_of("d.pdf") is None


def test_staging_lives_in_the_office_group_container(monkeypatch):
    monkeypatch.delenv("PILAS_OFFICE_STAGING", raising=False)
    root = om.staging_root()
    assert root == Path.home() / "Library" / "Group Containers" / "UBF8T346G9.Office" / "Pilas"
    monkeypatch.setenv("PILAS_OFFICE_STAGING", "/tmp/x")
    assert om.staging_root() == Path("/tmp/x")


def test_missing_app_is_a_clear_error(tmp_path, monkeypatch):
    monkeypatch.setenv("PILAS_OFFICE_MAC_APPS", str(fake_apps(tmp_path / "apps", "Microsoft Excel")))
    deck = tmp_path / "d.pptx"
    deck.write_bytes(b"x")
    res = om.run("inspect", deck)
    assert res["ok"] is False and res["missing_app"] == "Microsoft PowerPoint"
    assert res["error"] == ("Esto necesita Microsoft PowerPoint para Mac; puedes crear y editar sin él, "
                            "pero no revisar el diseño.")
    assert om.run("fields", tmp_path / "nada.docx")["ok"] is False


def test_automation_denied_explains_where_to_allow_it():
    err = "-:1534:1580: execution error: Not authorized to send Apple events to Microsoft Excel. (-1743)\n"
    res = om.explain_error(err, "excel")
    assert res["code"] == -1743 and res["permission"] == "automation"
    assert "Privacidad y seguridad › Automatización" in res["error"] and "Microsoft Excel" in res["error"]


@pytest.mark.parametrize("stderr,code,needle", [
    ("-:10:20: execution error: open in Office (9001)", 9001, "abierto en Microsoft Word"),
    ("-:10:20: execution error: Microsoft Word got an error: AppleEvent timed out. (-1712)", -1712, "no respondió a tiempo"),
    ("-:120:131: syntax error: Expected end of line but found identifier. (-2741)", -2741, "no entendió el script"),
    ("-:1:2: execution error: User canceled. (-128)", -128, "se canceló"),
    ("-:1:2: execution error: The document is locked. (-54)", -54, "¿está abierto en Microsoft Word?"),
])
def test_other_errors(stderr, code, needle):
    res = om.explain_error(stderr, "word")
    assert res["ok"] is False and res["code"] == code and needle in res["error"], res


def test_parse_kv():
    assert om.parse_kv("pages=3\nfields=\ntables_of_contents=missing value\nx y\nsaved=1") == {
        "pages": 3, "fields": None, "tables_of_contents": None, "saved": 1}


# ── pptx_check measures → issues ─────────────────────────────────────────────────────────────────

MEASURE = "\n".join([
    "slides=2",
    "S\t1\t1\t6000\t4000\t84000\t12000\tT\t12\t6100\t4500\t30000\t5000",   # title, fine
    "S\t1\t2\t6000\t15000\t84000\t8000\tT\t40\t6100\t15200\t60000\t16000",  # text taller than its box
    "S\t1\t3\t40000\t15000\t20000\t5000\tT\t6\t41000\t16000\t10000\t4000",  # on top of shape 2's text
    "S\t1\t4\t90000\t30000\t20000\t5000",                                    # picture leaving the slide
    "S\t2\t1\t?\tT\t5\t?",                                                    # nothing measurable
    "S\t2\t2\t1000\t1000\t1000\t1000\tT\t3\t?",                               # box ok, text not measured
])


def test_measures_become_the_same_issues_as_on_windows():
    shapes = om.parse_measure(MEASURE)
    assert len(shapes) == 6 and shapes[0]["box"] == (60.0, 40.0, 840.0, 120.0)
    for s in shapes:
        s["name"], s["text"] = f"Forma {s['slide']}.{s['index']}", "Texto " * s["text_len"]
    issues, unmeasured = om.find_issues(shapes, 960.0, 540.0)
    kinds = sorted((i["slide"], i["kind"]) for i in issues)
    assert kinds == [(1, "off_slide"), (1, "overflow"), (1, "overlap")], issues
    over = next(i for i in issues if i["kind"] == "overflow")
    assert over["shape"] == "Forma 1.2" and "160 pt" in over["detail"] and over["text"].endswith("…")
    assert next(i for i in issues if i["kind"] == "overlap")["shapes"] == ["Forma 1.2", "Forma 1.3"]
    assert [(u["slide"], u["shape"]) for u in unmeasured] == [(2, "Forma 2.1"), (2, "Forma 2.2")]


# ── Whole flow with a fake osascript ─────────────────────────────────────────────────────────────

FAKE = r'''import json, os, shutil, sys
script = sys.stdin.read()
args = sys.argv[1:]
with open(os.environ["FAKE_LOG"], "a", encoding="utf-8") as f:
    f.write(json.dumps({"args": args, "script": script, "staged_exists": os.path.exists(args[1])}) + "\n")
mode = os.environ.get("FAKE_MODE", "ok")
if mode == "deny":
    sys.stderr.write("-:1534:1580: execution error: Not authorized to send Apple events to Microsoft Excel. (-1743)\n")
    sys.exit(1)
inp, out = args[1], args[2]
if mode == "parts":
    base = os.path.splitext(out)[0]
    for i in (1, 2):
        shutil.copyfile(os.environ["FAKE_PDF"], f"{base}-Hoja{i}.pdf")
elif out:
    shutil.copyfile(os.environ.get("FAKE_SRC") or inp, out)
else:
    with open(inp, "ab") as f:
        f.write(b"-recalculado")
print(os.environ.get("FAKE_STDOUT", "saved=1"))
'''


@pytest.fixture
def fake(tmp_path, monkeypatch):
    exe = tmp_path / "osascript"
    exe.write_text(f"#!{sys.executable}\n{FAKE}", encoding="utf-8")
    exe.chmod(0o755)
    monkeypatch.setenv("PILAS_OSASCRIPT", str(exe))
    monkeypatch.setenv("PILAS_OFFICE_STAGING", str(tmp_path / "staging"))
    monkeypatch.setenv("PILAS_OFFICE_MAC_APPS", str(fake_apps(tmp_path / "apps", "Microsoft Excel", "Microsoft Word", "Microsoft PowerPoint")))
    monkeypatch.setenv("FAKE_LOG", str(tmp_path / "log.jsonl"))
    monkeypatch.delenv("PILAS_OFFICE", raising=False)

    def calls():
        return [json.loads(l) for l in (tmp_path / "log.jsonl").read_text(encoding="utf-8").splitlines()]
    return calls


def one_page_pdf(path: Path) -> Path:
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument.new()
    doc.new_page(612, 792)
    doc.save(str(path))
    doc.close()
    return path


@unix_only
def test_recalc_works_on_a_copy_and_copies_back(tmp_path, fake):
    book = tmp_path / 'Mis "cuentas" 2026.xlsx'
    book.write_bytes(b"libro")
    res = om.run("recalc", book)
    assert res["ok"] and res["output"] == str(book.resolve())
    assert book.read_bytes() == b"libro-recalculado"
    call = fake()[0]
    staged = Path(call["args"][1])
    assert staged.parent.parent == tmp_path / "staging" and staged.name.startswith("pilas-") and call["staged_exists"]
    assert call["args"][3] == book.name  # guard: is the user's file open in Excel?
    assert "calculate full" in call["script"] and str(book) not in call["script"]
    assert list((tmp_path / "staging").iterdir()) == []  # the staging folder is always removed


@unix_only
def test_denied_permission_leaves_the_file_untouched(tmp_path, fake, monkeypatch):
    monkeypatch.setenv("FAKE_MODE", "deny")
    book = tmp_path / "b.xlsx"
    book.write_bytes(b"libro")
    res = om.run("recalc", book)
    assert res["ok"] is False and res["permission"] == "automation"
    assert book.read_bytes() == b"libro" and list((tmp_path / "staging").iterdir()) == []


@unix_only
def test_pdf_and_convert_land_next_to_the_input(tmp_path, fake, monkeypatch):
    doc = tmp_path / "informe.docx"
    doc.write_bytes(b"doc")
    monkeypatch.setenv("FAKE_STDOUT", "pages=7")
    res = om.run("pdf", doc)
    assert res["ok"] and res["output"] == str(doc.with_suffix(".pdf").resolve()) and res["pages"] == 7
    assert fake()[-1]["args"][3] == ""  # read-only operation: no guard
    monkeypatch.setenv("FAKE_STDOUT", "saved=1")
    res = om.run("convert", tmp_path / "informe.docx", tmp_path / "out" / "nuevo.docx")
    assert res["ok"] and (tmp_path / "out" / "nuevo.docx").read_bytes() == b"doc"


@unix_only
def test_excel_pdf_split_per_sheet_is_merged(tmp_path, fake, monkeypatch):
    monkeypatch.setenv("FAKE_MODE", "parts")
    monkeypatch.setenv("FAKE_PDF", str(one_page_pdf(tmp_path / "p.pdf")))
    book = tmp_path / "x.xlsx"
    book.write_bytes(b"libro")
    res = om.run("pdf", book, tmp_path / "x.pdf")
    import pypdfium2 as pdfium

    assert res["ok"] and len(pdfium.PdfDocument(str(tmp_path / "x.pdf"))) == 2


def run_helper(script, *args, env=None):
    proc = subprocess.run([sys.executable, str(SCRIPTS / script), *map(str, args)], capture_output=True, text=True,
                          encoding="utf-8", check=False, env={**os.environ, **(env or {})})
    return proc.returncode, proc.stdout, proc.stderr


@unix_only
@pytest.mark.skipif(sys.platform != "darwin", reason="the Mac path of the helpers")
def test_pptx_check_on_mac_names_shapes_and_reports_unmeasured(tmp_path, fake, monkeypatch):
    spec = {"slides": [{"layout": "title", "title": "Café", "subtitle": "Donde tu energía se recarga"}]}
    (tmp_path / "d.json").write_text(json.dumps(spec), encoding="utf-8")
    code, _, err = run_helper("pptx_create.py", tmp_path / "d.json", tmp_path / "d.pptx")
    assert code == 0, err
    monkeypatch.setenv("FAKE_STDOUT", "slides=1\nS\t1\t1\t6000\t4000\t84000\t12000\tT\t4\t6000\t4000\t30000\t5000\n"
                                      "S\t1\t2\t6000\t10000\t84000\t8000\tT\t27\t6000\t6000\t30000\t5000\n")
    code, out, err = run_helper("pptx_check.py", tmp_path / "d.pptx")
    assert code == 0, err
    res = json.loads(out)
    assert res["checked"] and res["engine"] == "PowerPoint para Mac" and res["slides"] == 1
    ov = [i for i in res["issues"] if i["kind"] == "overlap"]
    assert ov and ov[0]["text"] == ["Café", "Donde tu energía se recarga"], res
    assert res["unmeasured"] == []


@pytest.mark.skipif(sys.platform != "darwin", reason="the Mac path of the helpers")
def test_helpers_without_the_needed_app_say_so(tmp_path, monkeypatch):
    apps = fake_apps(tmp_path / "apps", "Microsoft Excel")
    env = {"PILAS_OFFICE_MAC_APPS": str(apps), "PILAS_OFFICE_STAGING": str(tmp_path / "s"), "PILAS_OSASCRIPT": "/bin/false",
           "PILAS_OFFICE": ""}
    spec = {"slides": [{"layout": "title", "title": "Hola"}]}
    (tmp_path / "d.json").write_text(json.dumps(spec), encoding="utf-8")
    assert run_helper("pptx_create.py", tmp_path / "d.json", tmp_path / "d.pptx", env=env)[0] == 0
    code, out, _ = run_helper("pptx_check.py", tmp_path / "d.pptx", env=env)
    res = json.loads(out)
    assert code == 0 and res["checked"] is False and res["reason"] == "Microsoft PowerPoint is not installed"
    assert "revisar el diseño" in res["guidance"]
    code, out, _ = run_helper("office_render.py", tmp_path / "d.pptx", "--out", tmp_path / "r", env=env)
    assert code == 0 and json.loads(out)["rendered"] is False


def test_toc_count_from_the_saved_docx(tmp_path):
    spec = {"blocks": [{"type": "toc"}, {"type": "heading", "text": "Uno", "level": 1}]}
    (tmp_path / "w.json").write_text(json.dumps(spec), encoding="utf-8")
    code, _, err = run_helper("docx_create.py", tmp_path / "w.json", tmp_path / "w.docx")
    assert code == 0, err
    assert om._count_tocs(tmp_path / "w.docx") == 1
