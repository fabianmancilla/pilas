Basado en el skill «microsoft-office» de Nous Research (Hermes Agent, licencia MIT, ver LICENSE):
scripts/*.py (salvo office_*.py y xlsx_recalc.py), references/*.md y tests/test_*_skill.py.

Cambios de Pilas (diciembre 2026):
- Lanzador `run.mjs`: Python propio en ~/.pilas/tools con versiones fijas y SHA-256 (requirements.txt),
  solo ruedas compiladas.
- LibreOffice/poppler reemplazados por el Office instalado vía COM (`scripts/office.ps1`,
  `office_bridge.py`): `office_render.py` (PNG por página + cuadrícula), `office_tool.py`
  (campos/índice de Word, PDF, conversión de formatos viejos) y `xlsx_recalc.py` (recalcula con
  Excel y lista los errores de fórmula).
- Referencias y pruebas adaptadas; `tests/test_office_bridge.py` nuevo.
