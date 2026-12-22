// Dónde cabe un menú junto a su control (src/ui/place.ts): node scripts/ui/lugar-test.ts
import assert from "node:assert/strict";
import { placeBy } from "../../src/ui/place.ts";

const clip = { left: 300, top: 0, right: 1000, bottom: 800 };
const host = (left: number, top: number) => ({ left, top, right: left + 24, bottom: top + 24 });
const inside = (r: { left: number }, w: number) => r.left >= clip.left + 8 && r.left + w <= clip.right - 8;

// Con lugar, se queda donde se pidió.
let r = placeBy(host(400, 20), 220, 90, clip, { left: 400, below: true });
assert.deepEqual([r.left, r.below, r.maxH], [400, true, null]);
// El «···» del encabezado, pegado a la orilla derecha: crece hacia la izquierda, a ras de su botón.
r = placeBy(host(960, 20), 220, 90, clip, { left: 960, below: true });
assert.equal(r.left, 984 - 220);
assert.ok(inside(r, 220));
// A la izquierda, al revés; y en medio de un panel angosto, corrido hasta caber.
assert.equal(placeBy(host(320, 20), 220, 90, clip, { left: 124, below: true }).left, 320);
assert.ok(inside(placeBy(host(980, 20), 680, 90, clip, { left: 980, below: true }), 680));
// Sin lugar abajo se abre arriba; si no cabe entero en ningún lado, donde hay más, con su propio desplazamiento.
assert.equal(placeBy(host(400, 740), 220, 90, clip, { left: 400, below: true }).below, false);
assert.equal(placeBy(host(400, 20), 220, 90, clip, { left: 400, below: false }).below, true);
r = placeBy(host(400, 500), 220, 900, clip, { left: 400, below: true });
assert.deepEqual([r.below, r.maxH], [false, 500 - 6 - 8]);
// Más ancho que el panel: se limita.
assert.equal(placeBy(host(400, 20), 900, 90, clip, { left: 400, below: true }).maxW, 684);
console.log("ok: los menús caben junto a su control");
