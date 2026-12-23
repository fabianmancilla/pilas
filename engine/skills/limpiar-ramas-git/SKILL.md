---
name: limpiar-ramas-git
description: Úsalo cuando pidan limpiar o revisar ramas, worktrees o copias de un repositorio para saber qué ya se unió y qué falta salvar. Lo clasifica, respalda y borra solo lo aprobado. No para liberar disco en general ni para deshacer commits.
---

# Limpiar ramas y worktrees sin perder trabajo

Primero mirar, luego respaldar, luego preguntar y al final borrar. Nada se borra antes de que el usuario vea la lista.

## 1. Mirar

```
git fetch --all --prune
git symbolic-ref --short refs/remotes/origin/HEAD
git worktree list --porcelain
git for-each-ref refs/heads --format="%(refname:short) | %(upstream:short) %(upstream:track) | %(committerdate:short) | %(objectname:short)"
git stash list
```

La segunda dice la base, por ejemplo `origin/main`. Compara siempre contra ella y no contra la `main` local, que puede estar atrasada.

De cada rama:
- `git merge-base --is-ancestor <rama> <base>`: salida 0, ya está adentro.
- Si no, pudo unirse aplastada: `git cherry <base> <rama>` con todo en `-`, o `gh pr list --state merged --head <rama> --json number,headRefOid` con el mismo commit que la punta de la rama. Si la rama tiene commits de más, **no** está completa.
- `git log --oneline <base>..<rama>`: lo que se perdería.

De cada worktree: `git -C <carpeta> status --short --ignored`. Los cambios sin guardar, los archivos nuevos y los ignorados que no se vuelven a generar (`.env`, bases locales) solo existen ahí. Si es una copia completa y no un worktree, revisa también sus ramas y su `stash`.

## 2. Enseñar

Una tabla: qué es · última fecha · ya unida, y cómo se comprobó · qué tiene que no está en otro lado · propuesta. Tres grupos: se puede borrar, hay que salvar algo, se queda. Lo que no se pudo comprobar se queda.

## 3. Respaldar lo que se va a borrar

```
git bundle create <carpeta-de-respaldo>/<repo>-<fecha>.bundle --branches --tags
git bundle verify <carpeta-de-respaldo>/<repo>-<fecha>.bundle
```

El bundle no lleva lo que no tiene commit: `git -C <worktree> diff HEAD --binary > <archivo>.patch` y copia aparte los archivos nuevos e ignorados que importen. Un `.env` tiene llaves: que no quede en una carpeta compartida.

## 4. Borrar solo lo aprobado

- `git worktree remove <carpeta>`, sin `--force`. Si se niega, es que hay algo sin guardar: vuelve a mirar.
- `git branch -d <rama>`. Si dice que no está unida y comprobaste que entró aplastada con el mismo commit, `-D`.
- `git worktree prune` si la carpeta ya no existía.
- Las ramas de GitHub son de todos: `git push origin --delete <rama>` solo si lo pidió.

## 5. Comprobar

`git worktree list`, `git branch` y cuánto espacio se liberó. Da la ruta del respaldo y cómo regresar algo: `git fetch <archivo>.bundle <rama>:<rama>`.

## Trampas

- Nunca `rm -rf` a un worktree: deja el registro roto y se lleva lo que no tenía commit.
- Una rama abierta en otro worktree no se borra: primero el worktree.
- El `stash` es de todo el repositorio, no de una carpeta.
- En Windows, una carpeta con un programa abierto adentro no se deja borrar: ciérralo y repite.
