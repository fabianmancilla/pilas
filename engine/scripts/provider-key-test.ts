// Errores de proveedor al conectar una llave (engine/lib/provider-error.ts). Sin red ni modelos.
import assert from "node:assert/strict";
import { providerError, rejectsKey } from "../lib/provider-error.ts";

const or = providerError('401 {"type":"error","error":{"type":"authentication_error","message":"User not found."}}');
assert.deepEqual(or, { status: 401, text: "User not found." });
assert.ok(rejectsKey(or), "401 = la llave no sirve");
const sinSaldo = providerError('402 {"error":{"message":"Insufficient credits"}}');
assert.equal(sinSaldo.status, 402);
assert.ok(!rejectsKey(sinSaldo), "sin saldo: la llave es buena, se queda");
assert.ok(!rejectsKey(providerError("429 Too Many Requests")), "límite: se queda");
assert.ok(rejectsKey(providerError("Incorrect API key provided: sk-...")), "sin código pero dice que la llave es mala");
assert.equal(providerError("fetch failed").status, 0);
const oa = providerError('OpenAI API error (401): {"message":"Incorrect API key provided: sk-pr***00.","type":"invalid_request_error"}');
assert.deepEqual(oa, { status: 401, text: "Incorrect API key provided: sk-pr***00." });
console.log("ok: 7 casos");
