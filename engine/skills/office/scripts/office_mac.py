"""Puente con Microsoft Office para Mac (AppleScript por osascript): lo que en Windows hace office.ps1 por COM.

run(op, src, out=None, timeout=180) -> dict con la misma forma que el JSON de office.ps1.

Cómo trabaja (docs/OFFICE.md › macOS):
- Office para Mac está en sandbox: abrir o guardar fuera de su contenedor dispara «Conceder acceso» por
  archivo. Por eso se copia el archivo a una carpeta propia dentro del contenedor compartido de Office
  (~/Library/Group Containers/UBF8T346G9.Office/Pilas/<id>/), Office trabaja ahí y el resultado se copia de
  vuelta; la carpeta se borra siempre. El archivo del usuario solo se toca si todo salió bien.
- Office para Mac es una sola instancia (la del usuario): nunca se cierra un documento que no abrimos
  (se identifica por un nombre único), los ajustes que se cambian (alertas, eventos, macros) se restauran,
  y Office solo se cierra si no estaba abierto antes y no le quedan documentos.
- Macros desactivadas (automation security = force disable) y sin alertas.
- Las rutas viajan como argumentos de osascript (on run argv), nunca dentro del texto del script.
- El primer uso pide «Pilas quiere controlar Microsoft Excel» (permiso de Automatización): si se negó,
  osascript falla con -1743 y se devuelven los pasos para darlo.
"""
from __future__ import annotations

import os
import re
import shutil
import signal
import subprocess
import time
import uuid
import zipfile
from dataclasses import dataclass
from pathlib import Path
from string import Template


@dataclass(frozen=True)
class OfficeApp:
    name: str        # «Microsoft Excel»: nombre del .app y del ejecutable
    bundle_id: str
    doc: str         # clase de documento en su diccionario (workbook, document, presentation)
    docs: str        # su plural


APPS = {
    "excel": OfficeApp("Microsoft Excel", "com.microsoft.Excel", "workbook", "workbooks"),
    "word": OfficeApp("Microsoft Word", "com.microsoft.Word", "document", "documents"),
    "powerpoint": OfficeApp("Microsoft PowerPoint", "com.microsoft.Powerpoint", "presentation", "presentations"),
}

KIND_BY_EXT = {
    **dict.fromkeys((".xlsx", ".xlsm", ".xls", ".csv"), "excel"),
    **dict.fromkeys((".docx", ".docm", ".doc", ".rtf", ".odt"), "word"),
    **dict.fromkeys((".pptx", ".pptm", ".ppt", ".odp"), "powerpoint"),
}
OPS = {"excel": ("recalc", "pdf", "convert"), "word": ("fields", "pdf", "convert"),
       "powerpoint": ("inspect", "pdf", "convert")}
CONVERT_EXT = {"excel": ".xlsx", "word": ".docx", "powerpoint": ".pptx"}

# Contenedor compartido de las apps de Office (application group del equipo UBF8T346G9 de Microsoft).
OFFICE_GROUP = Path.home() / "Library" / "Group Containers" / "UBF8T346G9.Office"
OPEN_IN_OFFICE = 9001  # número de error propio: el archivo ya está abierto en Office

# Lo que dice el modelo/usuario cuando falta la app, por operación.
WITHOUT = {
    "recalc": "recalcular fórmulas", "fields": "llenar índices y campos", "inspect": "revisar el diseño",
    "pdf": "exportar a PDF ni dibujar las páginas", "convert": "convertir formatos viejos",
}


def kind_of(path: str | os.PathLike) -> str | None:
    return KIND_BY_EXT.get(Path(path).suffix.lower())


def _app_dirs() -> list[Path]:
    # PILAS_OFFICE_MAC_APPS (rutas separadas por «:»): solo para pruebas.
    env = os.environ.get("PILAS_OFFICE_MAC_APPS")
    if env is not None:
        return [Path(p) for p in env.split(os.pathsep) if p]
    return [Path("/Applications"), Path.home() / "Applications"]


def installed(kind: str) -> Path | None:
    """Ruta del .app si está instalado (solo mira la carpeta: no abre la app ni pide permisos)."""
    if os.environ.get("PILAS_OFFICE") == "0":
        return None
    for d in _app_dirs():
        app = d / f"{APPS[kind].name}.app"
        if (app / "Contents" / "Info.plist").is_file():
            return app
    return None


def installed_apps() -> dict[str, str]:
    return {k: str(p) for k in APPS if (p := installed(k))}


def missing_app_message(kind: str, op: str) -> str:
    name = APPS[kind].name
    return (f"Esto necesita {name} para Mac; puedes crear y editar sin él, "
            f"pero no {WITHOUT.get(op, 'usar Office')}.")


def staging_root() -> Path:
    # PILAS_OFFICE_STAGING: otra carpeta (pruebas). Por omisión, dentro del contenedor de Office.
    env = os.environ.get("PILAS_OFFICE_STAGING")
    return Path(env) if env else OFFICE_GROUP / "Pilas"


# ── Generación de AppleScript ─────────────────────────────────────────────────────────────────────

def as_literal(text: str) -> str:
    """Texto como literal de AppleScript en una línea: entre comillas, con \\ " y saltos escapados."""
    esc = text.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t")
    return '"' + esc + '"'


def _optional(bid: str, body: str) -> str:
    """Un script que se compila al correr (run script): si el diccionario de esta versión de Office no
    tiene un término, falla solo ese ajuste y no todo el script."""
    return as_literal(f'on run {{d}}\ntell application id "{bid}"\n{body}\nend tell\nend run')


_PROLOGUE = Template('''-- Pilas: $what (generado por office_mac.py; las rutas llegan como argumentos)
on run argv
	set inPosix to item 1 of argv
	set outPosix to item 2 of argv
	set guardName to item 3 of argv
	set docName to item 4 of argv
	set outName to item 5 of argv
	set docStem to item 6 of argv
	set inHFS to (POSIX file inPosix) as text
	set inAlias to (POSIX file inPosix) as alias
	if outPosix is not "" then set outHFS to (POSIX file outPosix) as text
	set appWasRunning to application id "$bid" is running
	set out_ to ""
	set errMsg_ to ""
	set errNum_ to 0
	set doc_ to missing value
	set saved_ to missing value
	tell application id "$bid"
		if not appWasRunning then launch
		with timeout of $timeout seconds
			try
				if guardName is not "" then
					if (name of $docs) contains guardName then error "open in Office" number $guard
				end if
$setup
$open
$body
			on error m number n
				set errMsg_ to m
				set errNum_ to n
			end try
			-- Se cierra solo lo que abrimos: por su nombre único (tras «guardar como» puede llevar el nuevo).
			if doc_ is not missing value then
				try
					close doc_ saving no
				end try
			end if
			repeat with nm in {docName, outName, docStem}
				if (contents of nm) is not "" then
					try
						close ($doc (contents of nm)) saving no
					end try
				end if
			end repeat
$restore
			if not appWasRunning then
				try
					if (count of $docs) = 0 then quit saving no
				end try
			end if
		end timeout
	end tell
	if errNum_ is not 0 then error errMsg_ number errNum_
	return out_
end run

-- Puntos con 2 decimales como entero (centésimas): sin separador decimal que dependa del idioma.
on c100(x)
	return ((round (x * 100) rounding as taught in school) as integer) as text
end c100

-- Texto de un valor que puede faltar (missing value → "").
on str_(x)
	if x is missing value then return ""
	return x as text
end str_

-- Un ajuste opcional compilado al correr; missing value si esta versión no lo entiende.
on opt(src, d)
	try
		return run script src with parameters {d}
	on error
		return missing value
	end try
end opt
''')


def _indent(block: str, n: int = 4) -> str:
    return "\n".join(("\t" * n + line) if line else line for line in block.strip("\n").splitlines())


def _excel(op: str) -> dict[str, str]:
    setup = '''set saved_ to {display alerts, enable events, automation security}
set display alerts to false
set enable events to false
set automation security to msoAutomationSecurityForceDisable'''
    restore = '''if saved_ is not missing value then
	try
		set display alerts to item 1 of saved_
		set enable events to item 2 of saved_
		set automation security to item 3 of saved_
	end try
end if'''
    ro = "true" if op == "pdf" else "false"
    open_ = f'''set doc_ to open workbook workbook file name inHFS update links do not update links read only {ro} ignore read only recommended true add to mru false
if doc_ is missing value then set doc_ to workbook docName'''
    if op == "recalc":
        body = '''calculate full
if outPosix is "" then
	save doc_
else
	save workbook as doc_ filename outHFS file format Excel XML file format
end if
set out_ to "saved=1"'''
    elif op == "pdf":
        # Para verla: cada hoja a lo ancho de una página, horizontal (igual que office.ps1). No se guarda.
        body = '''repeat with i from 1 to (count of worksheets of doc_)
	try
		set ps to page setup object of worksheet i of doc_
		try
			set page orientation of ps to landscape
		end try
		try
			set zoom of ps to false
		end try
		try
			set fit to pages wide of ps to 1
		end try
		try
			set fit to pages tall of ps to false
		end try
	end try
end repeat
save workbook as doc_ filename outHFS file format PDF file format
set out_ to "saved=1"'''
    else:
        body = '''save workbook as doc_ filename outHFS file format Excel XML file format
set out_ to "saved=1"'''
    return {"setup": setup, "open": open_, "body": body, "restore": restore}


def _find_doc(doc: str) -> str:
    # El documento que abrimos, por su nombre único (nunca «active ...»: podría ser uno del usuario).
    return f'''open inAlias
try
	set doc_ to {doc} docName
on error
	set doc_ to {doc} docStem
end try'''


def _security(bid: str) -> tuple[str, str]:
    setup = (f'set saved_ to my opt({_optional(bid, "set o to automation security" + chr(10) + "set automation security to msoAutomationSecurityForceDisable" + chr(10) + "return o")}, missing value)')
    restore = (f'if saved_ is not missing value then my opt({_optional(bid, "set automation security to d")}, saved_)')
    return setup, restore


def _word(op: str) -> dict[str, str]:
    bid = APPS["word"].bundle_id
    setup, restore = _security(bid)
    setup += "\n" + f'my opt({_optional(bid, "set display alerts to alerts none")}, missing value)'
    pages = f'set pg to my opt({_optional(bid, "repaginate d" + chr(10) + "return compute statistics d statistic statistic pages")}, doc_)'
    if op == "fields":
        body = f'''try
	update field (every field of doc_)
end try
set tc to my opt({_optional(bid, "set n to 0" + chr(10) + "repeat with t in (tables of contents of d)" + chr(10) + "update t" + chr(10) + "set n to n + 1" + chr(10) + "end repeat" + chr(10) + "return n")}, doc_)
set nf to my opt({_optional(bid, "return count of fields of d")}, doc_)
{pages}
if outPosix is "" then
	save doc_
else
	save as doc_ file name outHFS file format format document
end if
set out_ to "pages=" & my str_(pg) & linefeed & "fields=" & my str_(nf) & linefeed & "tables_of_contents=" & my str_(tc)'''
    elif op == "pdf":
        body = f'''save as doc_ file name outHFS file format format PDF
{pages}
set out_ to "pages=" & my str_(pg)'''
    else:
        body = '''save as doc_ file name outHFS file format format document
set out_ to "saved=1"'''
    return {"setup": setup, "open": _find_doc("document"), "body": body, "restore": restore}


def _powerpoint(op: str) -> dict[str, str]:
    bid = APPS["powerpoint"].bundle_id
    setup, restore = _security(bid)
    if op == "inspect":
        # Una línea por forma: S, diapositiva, forma, caja (left top width height) y, si tiene texto, T +
        # largo + la caja que mide PowerPoint para el texto (bound left/top/width/height). «?» = no se pudo.
        body = '''set nslides to count of slides of doc_
set out_ to "slides=" & nslides
repeat with si from 1 to nslides
	set sl to slide si of doc_
	repeat with shi from 1 to (count of shapes of sl)
		set sh to shape shi of sl
		set line_ to "S" & tab & si & tab & shi
		try
			set line_ to line_ & tab & my c100(left position of sh) & tab & my c100(top of sh) & tab & my c100(width of sh) & tab & my c100(height of sh)
		on error
			set line_ to line_ & tab & "?"
		end try
		set tr to missing value
		try
			set tr to text range of text frame of sh
		end try
		if tr is not missing value then
			set tl to 0
			try
				set tl to length of ((content of tr) as text)
			end try
			if tl > 0 then
				try
					set line_ to line_ & tab & "T" & tab & tl & tab & my c100(bound left of tr) & tab & my c100(bound top of tr) & tab & my c100(bound width of tr) & tab & my c100(bound height of tr)
				on error
					set line_ to line_ & tab & "T" & tab & tl & tab & "?"
				end try
			end if
		end if
		set out_ to out_ & linefeed & line_
	end repeat
end repeat'''
    elif op == "pdf":
        body = '''save doc_ in outHFS as save as PDF
set out_ to "slides=" & (count of slides of doc_)'''
    else:
        body = '''save doc_ in outHFS as save as Open XML presentation
set out_ to "saved=1"'''
    return {"setup": setup, "open": _find_doc("presentation"), "body": body, "restore": restore}


def build_script(kind: str, op: str, timeout: int = 180) -> str:
    if op not in OPS[kind]:
        raise ValueError(f"la operación {op} no aplica a {APPS[kind].name}")
    parts = {"excel": _excel, "word": _word, "powerpoint": _powerpoint}[kind](op)
    app = APPS[kind]
    return _PROLOGUE.substitute(
        what=f"{op} con {app.name}", bid=app.bundle_id, doc=app.doc, docs=app.docs, timeout=int(timeout), guard=OPEN_IN_OFFICE,
        setup=_indent(parts["setup"]), open=_indent(parts["open"]), body=_indent(parts["body"]),
        restore=_indent(parts["restore"], 3))


# ── Salida y errores ──────────────────────────────────────────────────────────────────────────────

def parse_kv(stdout: str) -> dict:
    """«pages=3\\nfields=2» → {"pages": 3, "fields": 2}; «missing value» → None."""
    out: dict = {}
    for line in stdout.splitlines():
        k, sep, v = line.strip().partition("=")
        if not sep or not re.fullmatch(r"[a-z_]+", k):
            continue
        v = v.strip()
        out[k] = int(v) if re.fullmatch(r"-?\d+", v) else (None if v in ("", "missing value") else v)
    return out


_ERR = re.compile(r"\((-?\d+)\)\s*$")


def error_code(stderr: str) -> int | None:
    for line in reversed(stderr.strip().splitlines()):
        m = _ERR.search(line.strip())
        if m:
            return int(m.group(1))
    return None


def explain_error(stderr: str, kind: str) -> dict:
    """El error de osascript como un mensaje que se pueda seguir (y su código)."""
    name = APPS[kind].name
    code = error_code(stderr)
    raw = stderr.strip().splitlines()[-1].strip() if stderr.strip() else "osascript falló sin mensaje"
    # «script:12:40: execution error: Mensaje (-1743)» → «Mensaje»
    msg = re.sub(r"^.*?(execution|syntax) error:\s*", "", raw)
    msg = _ERR.sub("", msg).strip() or raw
    res: dict = {"ok": False, "code": code}
    if code in (-1743, -1744):
        res["permission"] = "automation"
        res["error"] = (f"macOS no dejó que Pilas controle {name} (permiso de Automatización). Abre Ajustes del "
                        f"Sistema › Privacidad y seguridad › Automatización, busca Pilas (o la Terminal, si lo "
                        f"corriste a mano) y activa «{name}»; luego vuelve a intentar.")
    elif code == OPEN_IN_OFFICE:
        res["error"] = f"el archivo está abierto en {name}: ciérralo y vuelve a intentar"
    elif code == -1712:
        res["error"] = f"{name} no respondió a tiempo (¿un diálogo abierto en {name}?)"
    elif code == -128:
        res["error"] = f"se canceló en {name} (¿se rechazó un diálogo de permiso?)"
    elif code in (-10814, -600, -10810, -10660):
        res["error"] = f"no pude abrir {name} ({msg})"
    elif code in (-2740, -2741, -2753) or " syntax error:" in raw:
        res["error"] = (f"esta versión de {name} no entendió el script de Pilas ({msg}); "
                        "avisa a quien mantiene Pilas con la versión de Office")
    else:
        res["error"] = msg
        if re.search(r"locked|in use|read-only|bloquead|en uso|solo lectura", msg, re.I):
            res["error"] += f" (¿está abierto en {name}? ciérralo y vuelve a intentar)"
    return res


# ── Procesos de Office (para el tiempo agotado) ───────────────────────────────────────────────────

def _pids(app: Path, kind: str) -> set[int]:
    exe = str(app / "Contents" / "MacOS" / APPS[kind].name)
    pattern = "^" + re.sub(r"([.^$*+?()\[\]{}|\\])", r"\\\1", exe)
    r = subprocess.run(["/usr/bin/pgrep", "-f", pattern], capture_output=True, text=True, check=False)
    return {int(p) for p in r.stdout.split() if p.isdigit()}


def _kill_new(app: Path, kind: str, before: set[int]) -> None:
    """Tiempo agotado: si Office no estaba abierto antes, se cierra la instancia que abrimos (como el
    barrido de office.ps1). Si ya estaba abierto, es la del usuario y no se toca."""
    if before:
        return
    new = _pids(app, kind)
    for sig in (signal.SIGTERM, signal.SIGKILL):
        for pid in new:
            try:
                os.kill(pid, sig)
            except OSError:
                pass
        deadline = time.time() + 5
        while time.time() < deadline and _pids(app, kind) & new:
            time.sleep(0.2)
        new &= _pids(app, kind)
        if not new:
            return


# ── Operación completa ────────────────────────────────────────────────────────────────────────────

def _merge_pdfs(parts: list[Path], dest: Path) -> None:
    import pypdfium2 as pdfium

    pdf = pdfium.PdfDocument.new()
    try:
        for p in parts:
            src = pdfium.PdfDocument(str(p))
            try:
                pdf.import_pages(src)
            finally:
                src.close()
        pdf.save(str(dest))
    finally:
        pdf.close()


def _count_tocs(docx: Path) -> int | None:
    try:
        xml = zipfile.ZipFile(docx).read("word/document.xml").decode("utf-8", "replace")
    except (OSError, KeyError, zipfile.BadZipFile):
        return None
    return len(re.findall(r"<w:instrText[^>]*>\s*TOC\b", xml)) + len(re.findall(r'w:instr="\s*TOC\b', xml))


def _osascript() -> str:
    return os.environ.get("PILAS_OSASCRIPT") or "/usr/bin/osascript"


def osascript_args(staged: Path, staged_out: Path | None, guard: str) -> list[str]:
    """osascript lee el script de stdin («-»); las rutas van como argumentos (item 1…6 de argv)."""
    return [_osascript(), "-", str(staged), str(staged_out or ""), guard, staged.name,
            staged_out.name if staged_out else "", staged.stem]


def run(op: str, src: str | os.PathLike, out: str | os.PathLike | None = None, timeout: int = 180) -> dict:
    src = Path(src).resolve()
    if not src.is_file():
        return {"ok": False, "op": op, "error": f"no existe: {src}"}
    kind = kind_of(src)
    if not kind:
        return {"ok": False, "op": op, "input": str(src), "error": f"formato no soportado: {src.suffix}"}
    if op not in OPS[kind]:
        return {"ok": False, "op": op, "input": str(src), "error": f"la operación {op} no aplica a {APPS[kind].name}"}
    app = installed(kind)
    if not app:
        return {"ok": False, "op": op, "input": str(src), "missing_app": APPS[kind].name,
                "error": missing_app_message(kind, op)}

    root = staging_root()
    if not os.environ.get("PILAS_OFFICE_STAGING") and not OFFICE_GROUP.is_dir():
        return {"ok": False, "op": op, "input": str(src),
                "error": f"abre {APPS[kind].name} una vez (crea su carpeta en ~/Library/Group Containers) y vuelve a intentar"}
    tag = uuid.uuid4().hex[:12]
    work = root / tag
    try:
        work.mkdir(parents=True, exist_ok=False)
    except OSError as e:
        return {"ok": False, "op": op, "input": str(src),
                "error": (f"macOS no dejó escribir en la carpeta de Office ({root}): {e}. Si preguntó si Pilas puede "
                          "acceder a datos de otras apps, contesta Permitir y vuelve a intentar.")}
    final_out = Path(out).resolve() if out else None
    if op == "pdf":
        final_out = final_out or src.with_suffix(".pdf")
    elif op == "convert":
        final_out = final_out or src.with_suffix(CONVERT_EXT[kind])
    staged = work / f"pilas-{tag}{src.suffix.lower()}"
    if op == "pdf":
        staged_out = work / f"pilas-{tag}.pdf"
    elif final_out is not None:
        staged_out = work / f"pilas-{tag}-out{final_out.suffix.lower()}"
    else:
        staged_out = None
    # Si se reescribe el archivo del usuario y lo tiene abierto en Office, se le pide cerrarlo (como en Windows).
    guard = src.name if op in ("recalc", "fields") and final_out is None else ""
    try:
        shutil.copy2(src, staged)
        script = build_script(kind, op, timeout)
        before = _pids(app, kind)
        args = osascript_args(staged, staged_out, guard)
        try:
            proc = subprocess.run(args, input=script, capture_output=True, text=True, encoding="utf-8",
                                  errors="replace", timeout=timeout + 20, check=False)
        except subprocess.TimeoutExpired:
            _kill_new(app, kind, before)
            return {"ok": False, "op": op, "input": str(src),
                    "error": f"{APPS[kind].name} no respondió en {timeout} s (¿un diálogo abierto?)"}
        if proc.returncode != 0:
            return {"op": op, "input": str(src), **explain_error(proc.stderr or proc.stdout, kind)}
        data = parse_kv(proc.stdout)
        result: dict = {"ok": True, "op": op, "input": str(src)}
        if op == "inspect":
            result["measure"] = proc.stdout
            result["slides"] = data.get("slides")
            return result
        if op == "pdf" and not staged_out.exists():
            # Algunas versiones de Excel para Mac exportan un PDF por hoja: se juntan en uno.
            parts = sorted(p for p in work.glob("*.pdf"))
            if not parts:
                return {"ok": False, "op": op, "input": str(src), "error": f"{APPS[kind].name} no dejó el PDF"}
            _merge_pdfs(parts, staged_out)
        produced = staged_out if staged_out is not None else staged
        dest = final_out or src
        if not produced.exists():
            return {"ok": False, "op": op, "input": str(src), "error": f"{APPS[kind].name} no guardó el archivo"}
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(produced, dest)
        result["output"] = str(dest)
        for k in ("pages", "fields", "tables_of_contents", "slides"):
            if k in data:
                result[k] = data[k]
        if op == "fields" and result.get("tables_of_contents") is None:
            result["tables_of_contents"] = _count_tocs(dest)
        return result
    finally:
        shutil.rmtree(work, ignore_errors=True)


# ── pptx_check: medidas de PowerPoint → problemas (misma regla que office.ps1) ────────────────────

def parse_measure(stdout: str) -> list[dict]:
    """Las líneas «S …» de la operación inspect como formas medidas (en puntos)."""
    shapes = []
    for line in stdout.splitlines():
        f = line.rstrip("\n").split("\t")
        if not f or f[0] != "S" or len(f) < 4:
            continue
        rec: dict = {"slide": int(f[1]), "index": int(f[2]), "box": None, "text_len": 0, "text_box": None,
                     "text_measured": True}
        rest = f[3:]
        if rest and rest[0] != "?" and len(rest) >= 4:
            rec["box"] = tuple(int(x) / 100 for x in rest[:4])
            rest = rest[4:]
        elif rest and rest[0] == "?":
            rest = rest[1:]
        if rest and rest[0] == "T":
            rec["text_len"] = int(rest[1])
            if len(rest) >= 6 and rest[2] != "?":
                rec["text_box"] = tuple(int(x) / 100 for x in rest[2:6])
            else:
                rec["text_measured"] = False
        shapes.append(rec)
    return shapes


def find_issues(shapes: list[dict], slide_w: float, slide_h: float) -> tuple[list[dict], list[dict]]:
    """Desbordes, encimados y fuera de la diapositiva con las mismas tolerancias que office.ps1.
    Cada forma trae "name" y "text" (de python-pptx). Devuelve (issues, unmeasured)."""
    issues: list[dict] = []
    unmeasured: list[dict] = []
    by_slide: dict[int, list[dict]] = {}
    for s in shapes:
        by_slide.setdefault(s["slide"], []).append(s)
    for slide, items in sorted(by_slide.items()):
        boxes = []
        for s in items:
            label = s.get("name") or f"shape {s['index']}"
            if s["box"] is None:
                unmeasured.append({"slide": slide, "shape": label, "detail": "PowerPoint no dio la posición de la forma"})
                continue
            left, top, width, height = s["box"]
            if left < -2 or top < -2 or left + width > slide_w + 2 or top + height > slide_h + 2:
                if not (width >= slide_w and height >= slide_h):
                    issues.append({"slide": slide, "kind": "off_slide", "shape": label, "detail": "sale de la diapositiva"})
            if not s["text_len"]:
                continue
            text = re.sub(r"\s+", " ", s.get("text") or "").strip()
            if len(text) > 40:
                text = text[:40] + "…"
            if not s["text_measured"] or s["text_box"] is None:
                unmeasured.append({"slide": slide, "shape": label, "text": text,
                                   "detail": "PowerPoint para Mac no midió este texto: no se sabe si se sale de la caja"})
                continue
            bl, bt, bw, bh = s["text_box"]
            if bt + bh > top + height + 3 or bt < top - 3:
                issues.append({"slide": slide, "kind": "overflow", "shape": label, "text": text,
                               "detail": f"el texto mide {bh:.0f} pt de alto y la caja {height:.0f} pt"})
            if bt + bh > slide_h + 2 or bl + bw > slide_w + 2:
                issues.append({"slide": slide, "kind": "off_slide", "shape": label, "text": text,
                               "detail": "el texto sale de la diapositiva"})
            boxes.append({"name": label, "text": text, "l": bl, "t": bt, "r": bl + bw, "b": bt + bh})
        for i in range(len(boxes)):
            for j in range(i + 1, len(boxes)):
                a, c = boxes[i], boxes[j]
                w = min(a["r"], c["r"]) - max(a["l"], c["l"])
                h = min(a["b"], c["b"]) - max(a["t"], c["t"])
                if w > 4 and h > 4:
                    issues.append({"slide": slide, "kind": "overlap", "shapes": [a["name"], c["name"]],
                                   "text": [a["text"], c["text"]], "detail": f"textos encimados {w:.0f}×{h:.0f} pt"})
    return issues, unmeasured


def inspect_deck(src: str | os.PathLike, timeout: int = 180) -> dict:
    """pptx_check en Mac: PowerPoint mide (inspect) y python-pptx pone nombres y textos."""
    res = run("inspect", src, timeout=timeout)
    if not res.get("ok"):
        return res
    from pptx import Presentation

    prs = Presentation(str(src))
    sw, sh = prs.slide_width / 12700, prs.slide_height / 12700
    shapes = parse_measure(res.pop("measure", ""))
    for s in shapes:
        try:
            shp = prs.slides[s["slide"] - 1].shapes[s["index"] - 1]
        except IndexError:
            continue
        s["name"] = shp.name
        s["text"] = shp.text_frame.text if shp.has_text_frame else ""
    issues, unmeasured = find_issues(shapes, sw, sh)
    res.update({"slides": res.get("slides") or len(prs.slides), "slide_size_pt": [sw, sh], "issues": issues,
                "unmeasured": unmeasured, "engine": "PowerPoint para Mac"})
    return res
