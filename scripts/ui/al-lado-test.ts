// Dos conversaciones al lado (src/nav.ts).
// node scripts/ui/al-lado-test.ts
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const nav = await import("../../src/nav.ts");
const { activeTask, closeBeside, currentRoute, focusPane, goBack, justArrived, navigate, noteBesideShown, openBeside, pressPane } = nav;

let bad = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (!ok) bad++;
  console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : `  · ${JSON.stringify(extra)}`}`);
};
const left = () => (currentRoute() as { id?: string }).id ?? currentRoute().kind;

openBeside("a");
check("sin ninguna abierta, se abre normal", left() === "a" && activeTask() === "a", currentRoute());
openBeside("a");
check("no se pone al lado de sí misma", activeTask() === "a");
openBeside("b");
check("mientras no quepa, la que cuenta es la de la izquierda", left() === "a" && activeTask() === "a");
noteBesideShown(true);
check("al lado y a la vista: es la que usas", left() === "a" && activeTask() === "b");
focusPane("main");
check("tocar la otra la vuelve la que usas", activeTask() === "a");
navigate({ kind: "task", id: "b", focus: "need" });
check("ir a la que ya está al lado la usa ahí, sin mover la izquierda", left() === "a" && activeTask() === "b");
navigate({ kind: "task", id: "c" });
check("abrir otra desde el menú cambia la izquierda y pasa a usarse", left() === "c" && activeTask() === "c");
focusPane("beside");
navigate({ kind: "task", id: "c" });
check("elegir la de la izquierda cuando usas la otra: vuelve a ella", left() === "c" && activeTask() === "c");
goBack();
check("atrás regresa la de la izquierda", left() === "a");
navigate({ kind: "home" });
check("en Inicio no hay conversación en uso", activeTask() === null);
navigate({ kind: "task", id: "b" });
check("desde Inicio, la que esperaba al lado se abre sola", left() === "b" && activeTask() === "b");
openBeside("d");
noteBesideShown(true);
pressPane("main");
check("un clic que te trae a la otra se distingue, una vez", justArrived({ detail: 1 }) && !justArrived({ detail: 1 }));
pressPane("main");
check("si ya la usabas, no", !justArrived({ detail: 1 }));
pressPane("beside");
check("con el teclado tampoco", !justArrived({ detail: 0 }));
closeBeside();
check("quitarla deja la izquierda", left() === "b" && activeTask() === "b");

if (bad) process.exit(1);
