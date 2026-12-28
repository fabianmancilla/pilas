/**
 * Devolverle el ratón a la ventana (docs/UX-VISTA-PREVIA.md §15). En macOS, si un marco se traba o se quita
 * mientras tiene un evento del ratón, WebKit deja de entregar los demás a TODA la ventana: nada responde a los
 * clics. Eso solo se quita volviendo a cargar la página, así que aquí se confirma que de verdad pasa, se guarda
 * dónde estabas y lo que escribías, y al volver se deja igual. El motor y las tareas no se enteran.
 */
import { navState, restoreNav, type NavState } from "../nav";
import { MouseWatch } from "../ui/work/frameWatch";
import { previewMouse, previewRescue } from "./api";
import { drafts } from "./drafts";

const KEY = "pilas:rescate";
/** Lo guardado solo vale para la recarga que sigue. */
const FRESH = 30_000;
const RETRY = 400;

type Saved = { at: number; nav: NavState; drafts: Array<[string, string]>; stopped: string[] };

/** Los prototipos que dejaron la ventana sin ratón: al volver aparecen detenidos, para que no la traben otra vez. */
const stopped = new Set<string>();
export const isStopped = (url: string) => stopped.has(url);
export const letRun = (url: string) => void stopped.delete(url);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let checking = false;
/** Lo que se pidió revisar mientras ya se revisaba. */
let next: (() => Promise<void>) | null = null;

/**
 * ¿La ventana sigue atendiendo al ratón? Si en tres vistazos seguidos no, la vuelve a cargar. `culprit`: el
 * prototipo trabado, si se sabe. `still`: si deja de cumplirse, ya no hay nada que revisar.
 */
export async function checkMouse(culprit?: string, still: () => boolean = () => true): Promise<void> {
  if (checking) return void (next = () => checkMouse(culprit, still));
  checking = true;
  try {
    const watch = new MouseWatch();
    for (;;) {
      const answer = await previewMouse().catch(() => "unknown" as const);
      if (!still()) return;
      if (watch.saw(answer)) break;
      if (answer !== "blocked") return;
      await sleep(RETRY);
    }
    if (culprit) stopped.add(culprit);
    const saved: Saved = { at: Date.now(), nav: navState(), drafts: [...drafts], stopped: [...stopped] };
    sessionStorage.setItem(KEY, JSON.stringify(saved));
    await previewRescue();
  } catch {
    // Sin dónde guardar o sin quién recargue: se queda como estaba.
  } finally {
    checking = false;
    const again = next;
    next = null;
    void again?.();
  }
}

/** Al abrir la ventana, antes de pintarla: si viene de un rescate, todo como estaba. Devuelve si fue así. */
export function comeBack(): boolean {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return false;
    sessionStorage.removeItem(KEY);
    const s = JSON.parse(raw) as Saved;
    if (Date.now() - s.at > FRESH) return false;
    s.drafts.forEach(([id, text]) => drafts.set(id, text));
    s.stopped.forEach((url) => stopped.add(url));
    restoreNav(s.nav);
    return true;
  } catch {
    return false;
  }
}
