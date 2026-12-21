/**
 * Claude Code al día (src-tauri/src/claude_update.rs): se revisa una vez por sesión de Pilas (Rust pregunta
 * la última versión a lo más una vez al día) y el aviso de Equipo › Modelos ofrece «Actualizar Claude Code».
 * Nunca se actualiza solo. Los modelos no dependen de esto: claude_models.rs.
 */
import { useEffect, useSyncExternalStore } from "react";
import { claudeUpdate, claudeUpdateCheck, type ClaudeUpdateInfo } from "./api";
import type { ClaudeUpdateRun } from "./claude-update-text";

type State = { info: ClaudeUpdateInfo | null; run: ClaudeUpdateRun };
let state: State = { info: null, run: { state: "idle" } };
let checking: Promise<void> | null = null;
const listeners = new Set<() => void>();
const set = (s: Partial<State>) => {
  state = { ...state, ...s };
  listeners.forEach((l) => l());
};

/** Una vez por sesión (o `force`). Sin Claude Code, con un Rust de antes o sin red: silencio. */
export function checkClaudeUpdate(force = false): Promise<void> {
  if (checking && !force) return checking;
  checking = claudeUpdateCheck()
    .then((info) => set({ info }))
    .catch(() => undefined);
  return checking;
}

export async function runClaudeUpdate() {
  if (state.run.state === "running") return;
  set({ run: { state: "running" } });
  try {
    const result = await claudeUpdate();
    set({ info: result.info, run: { state: "done", result } });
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
