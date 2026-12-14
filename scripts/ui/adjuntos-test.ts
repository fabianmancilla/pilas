/**
 * Adjuntos en la caja (src/work/attachments.ts y la llamada a Rust de src/work/api.ts): pegar una captura y
 * elegir un PDF → chips con sus topes → al mandar, la invocación a Rust lleva los dos en base64; sin
 * adjuntos, la invocación es la de siempre. Y el bloque que escribe Rust se lee de vuelta como chips.
 *   node scripts/ui/adjuntos-test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });

// La ventana de Tauri, simulada: cada `invoke` queda anotado (como lo recibe Rust).
const calls: { cmd: string; args: any }[] = [];
(globalThis as any).window = {
  __TAURI_INTERNALS__: {
    invoke: async (cmd: string, args: any) => {
      calls.push({ cmd, args });
      return cmd === "task_quick_start" || cmd === "task_run" ? { run: {}, task: {} } : {};
    },
    transformCallback: () => 1,
  },
};

const A = await import("../../src/work/attachments.ts");
const api = await import("../../src/work/api.ts");

let n = 0;
const caso = (nombre: string, fn: () => void | Promise<void>) =>
  Promise.resolve()
    .then(fn)
    .then(() => void n++)
    .catch((e) => {
      console.error(`✗ ${nombre}`);
      throw e;
    });

const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==", "base64"));
const PDF = new TextEncoder().encode("%PDF-1.7 ventas");

/** Un portapapeles como el de WKWebView / WebView2 al pegar una captura (o texto). */
function clipboard(files: File[], text = "") {
  return {
    getData: (t: string) => (t === "text/plain" ? text : ""),
    files: files as unknown as FileList,
    items: files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f })) as unknown as DataTransferItemList,
  };
}

await caso("el bloque de Rust (attachments.rs) es el mismo que lee la ventana", () => {
  const rs = readFileSync(new URL("../../src-tauri/src/attachments.rs", import.meta.url), "utf8");
  const konst = (name: string) => JSON.parse(new RegExp(`pub const ${name}: &str = (".*?");`).exec(rs)![1]);
  assert.equal(konst("HEAD"), A.HEAD);
  // Las notas que agrega Rust se quitan del texto que ves.
  const msg = `Hola\n\n${konst("HEAD")}\n- /x/a.png\n${konst("NOTE_BLIND")}`;
  assert.deepEqual(A.splitAttachments(msg), { text: "Hola", files: [{ path: "/x/a.png", name: "a.png", image: true }] });
  assert.equal(A.splitAttachments(`Hola\n\n${konst("HEAD")}\n- /x/a.png\n${konst("NOTE_SEEN")}`).text, "Hola");
});

await caso("pegar una captura: archivo, sin el texto; si el portapapeles trae texto, se pega el texto", () => {
  const shot = new File([PNG], "image.png", { type: "image/png" });
  assert.deepEqual(A.pastedFiles(clipboard([shot])), [shot]);
  // Copiar una celda de Excel o un párrafo de Word también trae una imagen: va el texto, como siempre.
  assert.deepEqual(A.pastedFiles(clipboard([shot], "Ventas 2026")), []);
  assert.deepEqual(A.pastedFiles(clipboard([])), []);
  assert.deepEqual(A.pastedFiles(null), []);
  // WebView que solo da `items` (sin `files`).
  const onlyItems = { ...clipboard([shot]), files: [] as unknown as FileList };
  assert.deepEqual(A.pastedFiles(onlyItems), [shot]);
  assert.equal(A.draftName(shot, new Date(2026, 11, 14, 9, 5, 7)), "captura-2026-12-14-090507.png");
  assert.equal(A.draftName(new File([PDF], "Informe.pdf", { type: "application/pdf" })), "Informe.pdf");
});

await caso("chips: imagen y PDF; topes de tamaño y cantidad (los de Rust)", () => {
  const shot = new File([PNG], "image.png", { type: "image/png" });
  const pdf = new File([PDF], "ventas.pdf", { type: "application/pdf" });
  const { list, error } = A.addDrafts([], [shot, pdf], (f) => `blob:${f.name}`);
  assert.equal(error, undefined);
  assert.deepEqual(list.map((d) => [d.image, d.url ?? null, d.size]), [[true, "blob:image.png", PNG.length], [false, null, PDF.length]]);
  assert.match(list[0].name, /^captura-\d{4}-\d{2}-\d{2}-\d{6}\.png$/);
  const big = { name: "video.mov", type: "video/quicktime", size: A.MAX_FILE + 1 } as File;
  assert.match(A.addDrafts([], [big]).error!, /video\.mov: pesa más de 25 MB/);
  const many = Array.from({ length: 12 }, (_, i) => new File(["x"], `${i}.txt`));
  const r = A.addDrafts([], many);
  assert.equal(r.list.length, A.MAX_COUNT);
  assert.match(r.error!, /hasta 10 adjuntos por mensaje \(2 no entraron\)/);
});

await caso("enviar: la invocación a Rust lleva los adjuntos en base64; sin adjuntos, la de siempre", async () => {
  const shot = new File([PNG], "image.png", { type: "image/png" });
  const pdf = new File([PDF], "ventas.pdf", { type: "application/pdf" });
  const files = await A.toPayload(A.addDrafts([], [shot, pdf]).list);
  calls.length = 0;
  await api.runPrompt("r1", "¿Qué dice?", "prompt", files);
  await api.runPrompt("r1", "sin nada");
  await api.quickStart({ message: "", projectId: "general", attachments: files });
  await api.taskRun({ taskId: "t1", message: "va", attachments: files });
  await api.createTask({ title: "Para después" }, files);
  await api.createTask({ title: "Sin adjuntos" });
  const [withFiles, plain, quick, run, created, createdPlain] = calls;
  assert.equal(withFiles.cmd, "run_prompt");
  assert.deepEqual(withFiles.args.attachments.map((a: any) => [a.name.replace(/\d/g, "0"), Buffer.from(a.data, "base64").toString("latin1")]), [
    ["captura-0000-00-00-000000.png", Buffer.from(PNG).toString("latin1")],
    ["ventas.pdf", "%PDF-1.7 ventas"],
  ]);
  assert.deepEqual(plain.args, { runId: "r1", message: "sin nada", mode: "prompt" });
  assert.equal(quick.cmd, "task_quick_start");
  assert.equal(quick.args.input.attachments.length, 2);
  assert.equal(run.args.input.attachments.length, 2);
  assert.equal(created.cmd, "task_create");
  assert.equal(created.args.attachments.length, 2);
  assert.deepEqual(createdPlain.args, { task: { title: "Sin adjuntos" } });
});

await caso("el mensaje ya mandado se ve como texto + chips (también dentro de las notas)", () => {
  const msg = `¿Qué dice?\n\n${A.HEAD}\n- C:\\Users\\yo\\.pilas\\adjuntos\\t1\\captura.png\n- /Users/yo/.pilas/adjuntos/t1/ventas (2).xlsx\n(Las imágenes también van en este mensaje.)`;
  const s = A.splitAttachments(msg);
  assert.equal(s.text, "¿Qué dice?");
  assert.deepEqual(s.files.map((f) => [f.name, f.image]), [["captura.png", true], ["ventas (2).xlsx", false]]);
  // Tarea del backlog: el bloque va en las notas, dentro del primer mensaje.
  const first = `Tarea: Revisar\nNotas:\nmira esto\n\n${A.HEAD}\n- /p/a.pdf\n\nTrabaja en esta tarea.`;
  assert.deepEqual(A.splitAttachments(first), { text: "Tarea: Revisar\nNotas:\nmira esto\n\nTrabaja en esta tarea.", files: [{ path: "/p/a.pdf", name: "a.pdf", image: false }] });
  assert.deepEqual(A.splitAttachments("sin adjuntos"), { text: "sin adjuntos", files: [] });
  assert.equal(A.shortWithAttachments(msg), "¿Qué dice? (+2 adjuntos)");
  assert.equal(A.shortWithAttachments(`${A.HEAD}\n- /p/a.pdf`), "(1 adjunto: a.pdf)");
});

await caso("modelos sin visión: se avisa antes de mandar", () => {
  const catalog = { defaultModel: "zai/glm-5-turbo", models: [{ provider: "zai", id: "glm-5-turbo", images: false }, { provider: "zai", id: "glm-5v", images: true }] } as any;
  assert.equal(A.seesImages("zai/glm-5-turbo", catalog), false);
  assert.equal(A.seesImages("", catalog), false); // el predeterminado
  assert.equal(A.seesImages("zai/glm-5v", catalog), true);
  assert.equal(A.seesImages("claude-code/haiku", catalog), true);
  assert.equal(A.seesImages("codex-cli/gpt-5", catalog), true);
  assert.equal(A.seesImages("agente/revisor", catalog), true); // no se sabe: Rust vuelve a preguntar
  assert.equal(A.seesImages("zai/glm-5-turbo", null), true);
});

console.log(`✔ adjuntos: ${n} casos`);
