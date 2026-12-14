/**
 * Claude Code al día (src-tauri/src/claude_update.rs): se revisa una vez por sesión de Pilas (Rust pregunta
 * la última versión a lo más una vez al día y, si el CLI cambió, a qué modelo apunta cada alias) y el
 * aviso de Equipo › Modelos ofrece «Actualizar Claude Code». Nunca se actualiza solo.
 */
import { useEffect, useSyncExternalStore } from "react";
import { claudeUpdate, claudeUpdateCheck, type ClaudeUpdateInfo } from "./api";
import type { ClaudeUpdateRun } from "./claude-update-text";
import { currentModels, reloadModels } from "./models";
import { setClaudeNames } from "./workers";

type State = { info: ClaudeUpdateInfo | null; run: ClaudeUpdateRun };
let state: State = { info: null, run: { state: "idle" } };
let checking: Promise<void> | null = null;
const listeners = new Set<() => void>();
const set = (s: Partial<State>) => {
  state = { ...state, ...s };
  listeners.forEach((l) => l());
};

/** Los nombres con versión cambiaron (CLI nuevo): los selectores se vuelven a pintar. */
function applyNames(names: Record<string, string> | undefined) {
  if (!names || !Object.keys(names).length || JSON.stringify(names) === JSON.stringify(currentModels()?.claudeNames ?? null)) return;
  setClaudeNames(names);
  void reloadModels();
}

/** Una vez por sesión (o `force`). Sin Claude Code, con un Rust de antes o sin red: silencio. */
export function checkClaudeUpdate(force = false): Promise<void> {
  if (checking && !force) return checking;
  checking = claudeUpdateCheck()
    .then((info) => {
      set({ info });
      applyNames(info.claudeNames);
    })
    .catch(() => undefined);
  return checking;
}

export async function runClaudeUpdate() {
  if (state.run.state === "running") return;
  set({ run: { state: "running" } });
  try {
    const result = await claudeUpdate();
    set({ info: result.info, run: { state: "done", result } });
    applyNames(result.info.claudeNames);
  } catch (e) {
    set({ run: { state: "error", error: String(e).replace(/^Error: /, "") } });
  }
}

export function useClaudeUpdate(): State {
  useEffect(() => {
    void checkClaudeUpdate();
  }, []);
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => state,
  );
}
