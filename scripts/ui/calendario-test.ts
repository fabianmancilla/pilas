// Elegir un día (src/ui/calendar.ts): node scripts/ui/calendario-test.ts
import assert from "node:assert/strict";
import { addDays, addMonths, dayWord, nextMonday, weeksOf } from "../../src/ui/calendar.ts";

assert.equal(addDays("2026-12-31", 1), "2027-01-01");
assert.equal(addMonths("2027-01-31", 1), "2027-02-28");
assert.equal(addMonths("2026-12-22", 1), "2027-01-22");
assert.equal(nextMonday("2026-12-22"), "2026-12-28");
assert.equal(nextMonday("2026-12-28"), "2027-01-04", "un lunes, el que sigue");
const dic = weeksOf("2026-12-22");
assert.deepEqual([dic.length, dic[0][0], dic.at(-1)![6]], [5, "2026-11-30", "2027-01-03"]);
assert.deepEqual([weeksOf("2027-02-10").length, weeksOf("2027-02-10")[0][0]], [4, "2027-02-01"], "febrero que empieza en lunes: cuatro semanas");
assert.equal(weeksOf("2026-08-01").length, 6);
assert.deepEqual(["2026-12-22", "2026-12-23", "2026-12-21", "2026-12-24", "2027-01-04"].map((d) => dayWord(d, "2026-12-22")), ["hoy", "mañana", "ayer", "jue 24 dic", "lun 4 ene 2027"]);
console.log("ok: calendario");
