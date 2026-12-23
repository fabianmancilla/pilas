---
name: pull-request
description: Úsalo cuando pidan subir un cambio a GitHub, abrir un pull request, ver por qué falla su revisión automática (CI) o unirlo. Revisa lo que va, lo abre con gh y sigue el resultado. No para guardar un commit local ni para desplegar.
---

# Pull request, de la rama a unido

Necesita `gh` con sesión (`gh auth status`). Si no la hay, pídele al usuario que corra `gh auth login`.

## Abrir

1. Las reglas del repositorio mandan: lee `CONTRIBUTING.md`, `AGENTS.md` o `CLAUDE.md` si existen. La rama base no siempre es `main`: `gh repo view --json defaultBranchRef,visibility`.
2. `git fetch origin` y compara contra `origin/<base>`, nunca contra la copia local, que puede estar atrasada: `git diff --stat origin/<base>...HEAD`.
3. Lee el cambio completo antes de subirlo. Fuera: llaves, rutas y datos personales, archivos que no son de esto, texto de prueba. Si `visibility` es `PUBLIC`, lo subido se queda a la vista aunque después se borre.
4. Corre lo que corre su revisión automática (`.github/workflows/`), al menos tipos y pruebas.
5. `git push -u origin HEAD`.
6. Escribe la descripción en un archivo temporal y úsalo: `gh pr create --base <base> --title "<qué cambia>" --body-file <archivo>`. Di qué cambia, por qué y cómo se probó; si hay plantilla en `.github/`, síguela. `--draft` si todavía no está listo.

## Seguir la revisión

7. `gh pr checks <número> --watch --interval 30`. Recién subido puede decir que no hay revisiones: espera unos segundos.
8. Si falla: `gh run list --branch <rama> --limit 3` y `gh run view <id> --log-failed`. Busca el **primer** error, no el último.
9. ¿Es del cambio? Mira si `origin/<base>` falla igual. Un trabajo `cancelled` sin pasos no es una falla del código: `gh run rerun <id> --failed`.

## Unir (solo si el usuario lo pidió)

10. `gh pr view <número> --json state,mergeable,mergeStateStatus,reviewDecision,headRefOid`. Debe estar en verde, sin conflictos y con las aprobaciones que pida.
11. Une justo lo que revisaste: `gh pr merge <número> --squash --match-head-commit <headRefOid>`. Usa `--merge` o `--rebase` si así lo hace el repositorio (`git log --oneline origin/<base>`).
12. Confirma: `gh pr view <número> --json state,mergeCommit`. Unido no es lo mismo que desplegado: no digas que ya está en producción sin comprobarlo.

## Trampas

- No juntes `git push` y `gh pr merge` en un comando: se uniría antes de que corra la revisión.
- Nada de `--admin` ni `git push --force` en una rama de otros. En la tuya, `--force-with-lease`.
- Con conflictos, trae la base a la rama (`git merge origin/<base>`), resuelve, prueba y sube. No elijas un lado sin leerlos.
