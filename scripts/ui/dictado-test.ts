/**
 * Dictado sin ventana (src/work/dictado.ts): con un micrófono simulado (getUserMedia y Web Audio falsos) y
 * un Rust falso, el botón pasa por grabando → transcribiendo → el texto aparece en la caja, sin enviarse.
 *   node scripts/ui/dictado-test.ts
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

// dictado.ts importa sin extensión (como Vite).
registerHooks({ resolve: resolveTs });
const { Dictador, insertAt, isDictadoKey, pickMic, errorLegible, clock, atajoLabel, FALTA_DESCARGA } = await import("../../src/work/dictado.ts");
type Vista = import("../../src/work/dictado.ts").Vista;
type Transcripcion = import("../../src/work/dictado.ts").Transcripcion;

let n = 0;
async function caso(nombre: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    n++;
  } catch (e) {
    console.error(`✗ ${nombre}`);
    throw e;
  }
}

/** Un micrófono y un AudioContext falsos: `feed()` hace lo que haría el audio real cada 4096 muestras. */
function fakeAudio(rate = 48000) {
  const log: string[] = [];
  let proc: ((e: { inputBuffer: { getChannelData(c: number): Float32Array } }) => void) | null = null;
  const track = { stop: () => log.push("track.stop") };
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  const ctx = {
    sampleRate: rate,
    destination: "salida",
    createMediaStreamSource: () => ({ connect: () => log.push("src.connect"), disconnect: () => log.push("src.disconnect") }),
    createScriptProcessor: () => {
      const node = {
        set onaudioprocess(f: typeof proc) {
          proc = f;
        },
        get onaudioprocess() {
          return proc;
        },
        connect: (to: unknown) => log.push(`node.connect:${to}`),
        disconnect: () => log.push("node.disconnect"),
      };
      return node;
    },
    close: async () => void log.push("ctx.close"),
  };
  return {
    log,
    stream,
    ctx,
    feed(samples: Float32Array) {
      proc?.({ inputBuffer: { getChannelData: () => samples } });
    },
  };
}

const tone = (len: number, amp = 0.2) => Float32Array.from({ length: len }, (_, i) => Math.sin(i / 10) * amp);

function harness(opts: { rate?: number; mic?: () => Promise<MediaStream>; reply?: () => Promise<Transcripcion> } = {}) {
  const audio = fakeAudio(opts.rate);
  const vistas: Vista[] = [];
  const textos: string[] = [];
  const pedidos: { pcm: Float32Array; rate: number }[] = [];
  let falta = 0;
  let clockMs = 1000;
  let resolve!: (t: Transcripcion) => void;
  let reject!: (e: unknown) => void;
  const d = new Dictador(
    {
      getUserMedia: opts.mic ?? (async () => audio.stream),
      audioContext: () => audio.ctx,
      transcribir: (pcm, rate) => {
        pedidos.push({ pcm, rate });
        return opts.reply ? opts.reply() : new Promise((res, rej) => ((resolve = res), (reject = rej)));
      },
      now: () => clockMs,
    },
    (v) => vistas.push(v),
    (t) => textos.push(t),
    () => falta++,
    false,
  );
  return {
    d,
    audio,
    vistas,
    textos,
    pedidos,
    get falta() {
      return falta;
    },
    tick(ms: number) {
      clockMs += ms;
    },
    resolve: (t: Transcripcion) => resolve(t),
    reject: (e: unknown) => reject(e),
  };
}

const fases = (vs: Vista[]) => vs.map((v) => v.fase).filter((f, i, a) => f !== a[i - 1]);
const flush = () => new Promise((r) => setTimeout(r, 0));

await caso("grabando → transcribiendo → el texto aparece en la caja sin enviarse", async () => {
  const h = harness();
  // La caja (Task.tsx/Home.tsx): ya tiene texto y el cursor quedó después de «Revisa». La única salida del
  // dictado es `onTexto` (insertar): no hay camino para enviar.
  const box = { value: "Revisa  y avísame", selectionStart: 7, selectionEnd: 7 };
  const onTexto = (t: string) => {
    const r = insertAt(box.value, box.selectionStart, box.selectionEnd, t);
    box.value = r.value;
    box.selectionStart = box.selectionEnd = r.caret;
  };
  const d = new Dictador(
    { getUserMedia: async () => h.audio.stream, audioContext: () => h.audio.ctx, transcribir: (pcm, rate) => (h.pedidos.push({ pcm, rate }), Promise.resolve({ texto: " el archivo de configuración ", audioSeg: 0.17, tardoSeg: 1.1, gpu: true })), now: () => 0 },
    (v) => h.vistas.push(v),
    onTexto,
  );
  await d.start();
  assert.equal(d.fase, "grabando");
  assert.ok(h.audio.log.includes("node.connect:salida"), "conectado a la salida (si no, Chromium no entrega audio)");
  h.audio.feed(tone(4096));
  h.audio.feed(tone(4096));
  await d.stop();
  assert.deepEqual(fases(h.vistas), ["preparando", "grabando", "transcribiendo", "inactivo"]);
  assert.equal(box.value, "Revisa el archivo de configuración y avísame");
  assert.equal(box.selectionStart, "Revisa el archivo de configuración".length, "el cursor queda después de lo dictado");
  assert.equal(h.pedidos[0].pcm.length, 8192);
});

await caso("estados intermedios: nivel, reloj, transcribiendo y la limpieza del micrófono", async () => {
  const h = harness();
  await h.d.start();
  assert.deepEqual(fases(h.vistas), ["preparando", "grabando"]);
  h.tick(2500);
  h.audio.feed(tone(4096, 0.3));
  const v = h.vistas.at(-1)!;
  assert.ok(v.nivel > 0.3 && v.nivel <= 1, `nivel ${v.nivel}`);
  assert.equal(clock(v.segundos), "0:02");
  h.audio.feed(new Float32Array(4096));
  assert.equal(h.vistas.at(-1)!.nivel, 0, "en silencio el nivel baja a 0");
  const parar = h.d.stop();
  assert.equal(h.d.fase, "transcribiendo");
  assert.deepEqual(h.textos, [], "mientras transcribe, nada en la caja");
  for (const x of ["track.stop", "ctx.close", "node.disconnect", "src.disconnect"]) assert.ok(h.audio.log.includes(x), `${x} al parar`);
  // Lo que llega después de parar no se graba.
  h.audio.feed(tone(4096));
  assert.equal(h.pedidos.length, 1);
  assert.equal(h.pedidos[0].pcm.length, 8192);
  assert.equal(h.pedidos[0].rate, 48000, "la tasa del AudioContext viaja a Rust");
  h.resolve({ texto: "Hola Pilas", audioSeg: 2.5, tardoSeg: 1, gpu: true });
  await parar;
  assert.deepEqual(h.textos, ["Hola Pilas"]);
  assert.equal(h.d.fase, "inactivo");
});

await caso("Esc tira lo grabado: ni transcribe ni escribe", async () => {
  const h = harness();
  await h.d.start();
  h.audio.feed(tone(4096));
  h.d.cancel();
  assert.equal(h.d.fase, "inactivo");
  assert.equal(h.pedidos.length, 0);
  assert.ok(h.audio.log.includes("track.stop"));
  // Cancelar mientras transcribe: el texto que llegue tarde se descarta.
  await h.d.start();
  h.audio.feed(tone(4096));
  const p = h.d.stop();
  h.d.cancel();
  h.resolve({ texto: "tarde", audioSeg: 1, tardoSeg: 1, gpu: true });
  await p;
  assert.deepEqual(h.textos, []);
  assert.equal(h.d.fase, "inactivo");
});

await caso("sin permiso del micrófono: error legible por sistema", async () => {
  const denied = Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
  const h = harness({ mic: () => Promise.reject(denied) });
  await h.d.start();
  assert.equal(h.d.fase, "error");
  assert.match(h.vistas.at(-1)!.error!, /Configuración › Privacidad y seguridad › Micrófono/);
  assert.match(errorLegible(denied, true), /Ajustes del Sistema › Privacidad y seguridad › Micrófono/);
  assert.equal(errorLegible(Object.assign(new Error(""), { name: "NotFoundError" }), false), "No encontré ningún micrófono conectado.");
  h.d.clear();
  assert.equal(h.d.fase, "inactivo");
});

await caso("falta bajar el modelo: avisa para ofrecer la descarga", async () => {
  const h = harness({ reply: () => Promise.reject(FALTA_DESCARGA) });
  await h.d.start();
  h.audio.feed(tone(4096));
  await h.d.stop();
  assert.equal(h.falta, 1);
  assert.equal(h.d.fase, "inactivo");
  assert.deepEqual(h.textos, []);
});

await caso("no se entendió nada: no escribe y lo dice", async () => {
  const h = harness({ reply: async () => ({ texto: "  ", audioSeg: 1, tardoSeg: 1, gpu: true }) });
  await h.d.start();
  h.audio.feed(tone(4096));
  await h.d.stop();
  assert.deepEqual(h.textos, []);
  assert.equal(h.d.fase, "error");
  assert.match(h.vistas.at(-1)!.error!, /No se entendió/);
});

await caso("Rust falla: el error de Rust, tal cual", async () => {
  const h = harness({ reply: () => Promise.reject("el motor de dictado falló (exit status: 3)") });
  await h.d.start();
  h.audio.feed(tone(4096));
  await h.d.stop();
  assert.equal(h.vistas.at(-1)!.error, "el motor de dictado falló (exit status: 3)");
});

await caso("insertar donde está el cursor, sin borrar lo escrito", () => {
  assert.deepEqual(insertAt("", 0, 0, "Hola"), { value: "Hola", caret: 4 });
  assert.deepEqual(insertAt("Ya tengo esto", 13, 13, "Hola Pilas."), { value: "Ya tengo esto Hola Pilas.", caret: 25 });
  assert.deepEqual(insertAt("Ya tengo esto ", 14, 14, "Hola"), { value: "Ya tengo esto Hola", caret: 18 });
  assert.deepEqual(insertAt("antes después", 5, 5, "medio"), { value: "antes medio después", caret: 11 });
  assert.deepEqual(insertAt("Revisa X.", 7, 8, "el archivo"), { value: "Revisa el archivo.", caret: 17 }, "reemplaza solo lo seleccionado");
  assert.equal(insertAt("abc", 99, 99, "x").value, "abc x", "un cursor fuera de rango va al final");
});

await caso("atajo: Ctrl+Mayús+M en Windows, ⇧⌘M en Mac", () => {
  const k = (o: Partial<{ key: string; code: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }>) => ({ key: "M", code: "KeyM", ctrlKey: false, metaKey: false, shiftKey: true, altKey: false, ...o });
  assert.equal(isDictadoKey(k({ ctrlKey: true }), false), true);
  assert.equal(isDictadoKey(k({ metaKey: true }), false), false, "en Windows la tecla Win no cuenta");
  assert.equal(isDictadoKey(k({ metaKey: true }), true), true);
  assert.equal(isDictadoKey(k({ metaKey: true, shiftKey: false, key: "m" }), true), false, "⌘M solo minimiza");
  assert.equal(isDictadoKey(k({ ctrlKey: true, altKey: true }), false), false);
  assert.equal(atajoLabel(false), "Ctrl Mayús M");
  assert.equal(atajoLabel(true), "⇧⌘M");
});

await caso("a qué caja le toca el atajo", () => {
  const box = (id: number) => ({ id }) as unknown as Element;
  const mic = (id: number, o: { busy?: boolean; focus?: number } = {}) => ({ id, owns: (el: Element | null) => el === box(id) || (el as unknown as { id: number } | null)?.id === id, busy: () => !!o.busy, lastFocus: () => o.focus ?? 0 });
  const a = mic(1, { focus: 10 });
  const b = mic(2, { focus: 20 });
  assert.equal(pickMic([a, b], box(1))?.id, 1, "la del foco");
  assert.equal(pickMic([a, b], null)?.id, 2, "sin foco en una caja: la última que lo tuvo");
  assert.equal(pickMic([a, mic(2, { busy: true })], box(1))?.id, 2, "la que está grabando, para pararla");
  assert.equal(pickMic([mic(3)], null)?.id, 3, "la única");
  assert.equal(pickMic([mic(3), mic(4)], null), null, "ninguna clara: nada");
});

console.log(`✔ dictado: ${n} casos`);
