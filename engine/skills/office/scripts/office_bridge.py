"""Puente con el Office instalado para los helpers de Python.

run_office(op, src, out=None, timeout=180) -> dict con el JSON de office.ps1.
Windows: COM por scripts/office.ps1. Si Office no responde a tiempo se mata el PowerShell y se barre la
instancia huérfana (office.ps1 -Op sweep mata la que quedó sin dueño), así nunca queda un Excel/Word invisible.
macOS: Microsoft Office para Mac por AppleScript (scripts/office_mac.py), con el mismo JSON.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
PS1 = HERE / "office.ps1"


def _powershell() -> str:
    root = os.environ.get("SystemRoot", r"C:\Windows")
    p = Path(root) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
    return str(p) if p.exists() else (shutil.which("powershell") or "powershell")


def _call(args: list[str], timeout: int) -> subprocess.CompletedProcess:
    cmd = [_powershell(), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", str(PS1), *args]
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                          timeout=timeout, check=False, creationflags=flags)


def kind_of(path: str | os.PathLike) -> str | None:
    """excel | word | powerpoint según la extensión (la misma tabla que office.ps1)."""
    from office_mac import kind_of as _kind

    return _kind(path)


def office_available(kind: str | None = None) -> bool:
    """¿Hay Office para esto? En Windows, cualquier Office (como siempre; `kind` no cambia nada).
    En macOS, la app de Office para Mac que hace falta (`kind`), o cualquiera si no se dice."""
    # PILAS_OFFICE=0: hacer como si no hubiera Office (pruebas del camino sin Office).
    if os.environ.get("PILAS_OFFICE") == "0":
        return False
    if sys.platform == "darwin":
        import office_mac

        return bool(office_mac.installed(kind)) if kind else bool(office_mac.installed_apps())
    if os.name != "nt":
        return False
    import winreg
    for prog in ("Excel.Application", "Word.Application", "PowerPoint.Application"):
        try:
            winreg.CloseKey(winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, prog + r"\CLSID"))
            return True
        except OSError:
            pass
    return False


def missing_reason(kind: str | None) -> str:
    """El «reason» de los helpers cuando falta Office (en Mac, la app concreta)."""
    if sys.platform == "darwin" and kind:
        from office_mac import APPS

        return f"{APPS[kind].name} is not installed"
    return "Microsoft Office is not installed"


def run_office(op: str, src: str | os.PathLike, out: str | os.PathLike | None = None, timeout: int = 180) -> dict:
    if sys.platform == "darwin":
        import office_mac

        return office_mac.run(op, src, out, timeout=timeout)
    if os.name != "nt":
        return {"ok": False, "error": "Office por COM solo existe en Windows"}
    args = ["-Op", op, "-In", str(Path(src).resolve())]
    if out:
        args += ["-Out", str(Path(out).resolve())]
    try:
        proc = _call(args, timeout)
    except subprocess.TimeoutExpired:
        try:
            _call(["-Op", "sweep"], 60)
        except Exception:
            pass
        return {"ok": False, "error": f"Office no respondió en {timeout} s (¿un diálogo abierto?); se cerró la instancia"}
    line = next((l for l in reversed(proc.stdout.strip().splitlines()) if l.startswith("{")), "")
    try:
        data = json.loads(line)
    except ValueError:
        data = {"ok": False, "error": (proc.stderr or proc.stdout).strip()[-600:] or f"office.ps1 salió con {proc.returncode}"}
    return data
