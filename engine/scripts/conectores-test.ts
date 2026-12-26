// Conectores: una lista y una sesión para Claude Code (por el puente) y para Pi.
// node engine/scripts/conectores-test.ts
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { convert, enabledNames, findFor, fromClaude, limitedPath, limitedTo, variablesOf, literal, others, shown, splitCommand, toName, validName } from "../lib/conectores.ts";
import { answer } from "./fixtures/fake-mcp.mjs";

let bad = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (!ok) bad++;
  console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : `  · ${JSON.stringify(extra)}`}`);
};
const same = (name: string, got: unknown, want: unknown) => check(name, JSON.stringify(got) === JSON.stringify(want), got);

// ── Nombres y valores
same("nombres", [toName("Linear (Equipo)"), toName("mi-servidor"), toName("Pilas"), toName("¡!")], ["linear_equipo", "mi_servidor", "pilas_mcp", ""]);
same("nadie se hace pasar por lo de Pilas ni parte el nombre", ["pilas", "escritorio", "a__b", "A", "linear"].map(validName), [false, false, false, false, true]);
same("una llave que empieza con ! no se ejecuta, y $ es solo $", [literal("!rm -rf"), literal("a$HOME")], ["$!rm -rf", "a$$HOME"]);
same("de Claude Code: ${VAR} sigue siendo variable; $VAR y ! no", [fromClaude("Bearer ${TOKEN}", {}), fromClaude("$x${A:-b$}", {}), fromClaude("${A:-b}", { A: "1" }), fromClaude("!ls", {})], ["Bearer ${TOKEN}", "$$xb$$", "${A}", "$!ls"]);
same("el comando se parte sin shell", splitCommand(`npx -y "@x/y z" --ruta 'a b' ""`), ["npx", "-y", "@x/y z", "--ruta", "a b", ""]);
same("las llaves de un comando o una dirección no se enseñan", [shown({ command: "x", args: ["postgresql://u:clave@h:5/b", "--api-key", "abc", "--token=abc", "--dir", "/a"] }), shown({ url: "https://h/mcp?key=abc" })], ["x postgresql://u:•••@h:5/b --api-key ••• --token=••• --dir /a", "https://h/mcp"]);
check("SSE se explica", /SSE/.test(String(convert({ type: "sse", url: "https://x/sse" }))));

const dir = mkdtempSync(join(tmpdir(), "pilas-conectores-"));
const agentDir = join(dir, "agent");
mkdirSync(agentDir);
const here = import.meta.dirname;
const FAKE = join(here, "fixtures/fake-mcp.mjs");
const notas = join(dir, "notas.txt");
const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };

mkdirSync(join(dir, "home"));
writeFileSync(join(dir, "home/.claude.json"), JSON.stringify({ mcpServers: { "mi-linear": { type: "http", url: "https://x/mcp" } }, projects: { "/a": { mcpServers: { "mi-linear": { url: "https://otro" }, local: { command: "x" } } }, "/b": { mcpServers: { local: { command: "x" } } } } }));
same("los que ya tienes: el mismo en dos proyectos una vez, y otra cuenta con el nombre de su proyecto", others(join(dir, "home"), "darwin").map((o) => [o.from, o.folder, o.name]), [["Claude Code", undefined, "mi_linear"], ["Claude Code", "/a", "mi_linear_a"], ["Claude Code", "/a", "local"]]);

const helper = (input: object) => {
  const r = spawnSync(process.execPath, [join(here, "../helpers/conectores.ts")], { input: JSON.stringify(input), env, encoding: "utf8" });
  return JSON.parse(r.stdout.trim().split("\n").pop() || `{"error":${JSON.stringify(r.stderr.slice(-400))}}`);
};

// ── Un servidor web con inicio de sesión (OAuth: registro, autorización con PKCE, código, token)
const body = async (req: IncomingMessage) => {
  let b = "";
  for await (const c of req) b += c;
  return b;
};
let token = "";
let challenge = "";
let logins = 0;
const web = createServer(async (req, res) => {
  const base = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
  const url = new URL(req.url!, base);
  const json = (v: unknown, status = 200, headers = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(v));
  if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return json({ resource: `${base}/mcp`, authorization_servers: [base] });
  if (url.pathname.startsWith("/.well-known/")) return json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
  if (url.pathname === "/register") return json({ ...JSON.parse(await body(req)), client_id: "cliente" }, 201);
  if (url.pathname === "/authorize") {
    challenge = url.searchParams.get("code_challenge")!;
    const back = new URL(url.searchParams.get("redirect_uri")!);
    back.searchParams.set("code", "codigo");
    back.searchParams.set("state", url.searchParams.get("state") ?? "");
    return res.writeHead(302, { location: back.href }).end();
  }
  if (url.pathname === "/token") {
    const p = new URLSearchParams(await body(req));
    if (createHash("sha256").update(p.get("code_verifier") ?? "").digest("base64url") !== challenge) return json({ error: "invalid_grant" }, 400);
    token = `t${++logins}`;
    return json({ access_token: token, token_type: "Bearer", expires_in: 3600, refresh_token: "r" });
  }
  if (!token || req.headers.authorization !== `Bearer ${token}`) return json({ error: "invalid_token" }, 401, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
  if (req.method !== "POST") return res.writeHead(405).end();
  const m = JSON.parse(await body(req));
  if (m.id === undefined) return res.writeHead(202).end();
  answer(m.method, m.params ?? {}, (result: unknown) => json({ jsonrpc: "2.0", id: m.id, result }));
});
await new Promise<void>((ok) => web.listen(0, "127.0.0.1", ok));
const webUrl = `http://127.0.0.1:${(web.address() as AddressInfo).port}/mcp`;

/** El ayudante sin bloquear (el servidor de arriba corre en este mismo proceso). */
const ask = (input: object, onEvent: (e: any) => void = () => {}) =>
  new Promise<any>((ok) => {
    const p = spawn(process.execPath, [join(here, "../helpers/conectores.ts")], { env, stdio: ["pipe", "pipe", "inherit"] });
    let last: any;
    createInterface({ input: p.stdout }).on("line", (l) => {
      const v = JSON.parse(l);
      if (v.event) onEvent(v);
      else last = v;
    });
    p.on("close", () => ok(last));
    p.stdin.write(`${JSON.stringify(input)}\n`);
  });

/** Claude Code hablándole al puente. */
function bridge(name: string, cc: string) {
  const p = spawn(process.execPath, [join(here, "../workers/conector-mcp.ts"), name], { env: { ...env, PILAS_CC_URL: cc }, stdio: ["pipe", "pipe", "inherit"] });
  let seq = 0;
  const waiting = new Map<number, (v: any) => void>();
  createInterface({ input: p.stdout }).on("line", (l) => {
    const m = JSON.parse(l);
    waiting.get(m.id)?.(m.result ?? m.error);
  });
  const send = (m: object) => p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  return {
    call: (method: string, params: object = {}) => new Promise<any>((ok) => (waiting.set(++seq, ok), send({ id: seq, method, params }))),
    notify: (method: string, params: object) => send({ method, params }),
    last: () => seq,
    close: () => new Promise<number | null>((ok) => (p.on("exit", ok), p.stdin.end())),
  };
}
const told: any[] = [];
const pilas = createServer(async (req, res) => (told.push(JSON.parse(await body(req))), res.end("{}")));
await new Promise<void>((ok) => pilas.listen(0, "127.0.0.1", ok));
const cc = `http://127.0.0.1:${(pilas.address() as AddressInfo).port}/x`;

try {
  // ── Agregar, probar, apagar
  check("agregar uno local", helper({ op: "add", name: "Notas", command: `"${process.execPath}" "${FAKE}"`, env: { NOTAS_FILE: notas, NOTAS_KEY: "$ecreta" } }).ok);
  if (process.platform !== "win32") same("solo tú lees el archivo", (statSync(join(agentDir, "mcp.json")).mode & 0o777).toString(8), "600");
  const list = helper({ op: "list" });
  check("la lista no enseña llaves, solo sus nombres", list.servers[0].secrets.join() === "NOTAS_FILE,NOTAS_KEY" && !JSON.stringify(list).includes("ecreta"), list);
  check("dos con el mismo nombre no", /ya hay/.test(helper({ op: "add", name: "notas", command: "x" }).error));
  check("ni una dirección sin https", /https/.test(helper({ op: "add", name: "w", url: "http://ejemplo.com/mcp" }).error));
  const ok = helper({ op: "check" }).checks[0];
  same("probarlo dice qué trae y qué solo lee", [ok.state, ok.tools.map((t: any) => [t.name, t.readOnly])], ["ok", [["ver_nota", true], ["crear-nota", false], ["lento", false]]]);
  helper({ op: "add", name: "roto", command: `"${process.execPath}" "${FAKE}"`, env: { FAKE_MCP_DIE: "1" } });
  const broken = helper({ op: "check", name: "roto" }).checks[0];
  check("si no arranca, dice por qué", broken.state === "error" && /falta la llave/.test(broken.error), broken);
  same("encendidos", enabledNames(agentDir), ["notas", "roto"]);
  helper({ op: "enable", name: "roto", on: false });
  same("apagado, Claude Code ya no lo recibe", enabledNames(agentDir), ["notas"]);
  same("y conserva lo suyo", Object.keys(JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8")).mcpServers.roto.env), ["FAKE_MCP_DIE"]);

  // ── En qué proyectos vale
  const file = (p: string) => JSON.parse(readFileSync(p, "utf8")).mcpServers;
  helper({ op: "add", name: "Cobranza", command: `"${process.execPath}" "${FAKE}"`, env: { NOTAS_KEY: "llave" }, projects: ["tienda"] });
  same("uno de un proyecto: solo ahí; ni en otro, ni en General, ni sin proyecto", ["tienda", "blog", "general", undefined].map((p) => enabledNames(agentDir, p).includes("cobranza")), [true, false, false, false]);
  check("y no está en el archivo que Pi lee solo", !file(join(agentDir, "mcp.json")).cobranza && !!file(limitedPath(agentDir)).cobranza);
  if (process.platform !== "win32") same("también ese archivo solo lo lees tú", (statSync(limitedPath(agentDir)).mode & 0o777).toString(8), "600");
  same("la lista dice dónde", helper({ op: "list" }).servers.map((s: any) => [s.name, s.projects ?? "todos"]), [["notas", "todos"], ["roto", "todos"], ["cobranza", ["tienda"]]]);
  check("el mismo nombre no se repite, aunque sea de otro proyecto", /otra cuenta/.test(helper({ op: "add", name: "cobranza", command: "x", projects: ["blog"] }).error));
  helper({ op: "scope", name: "cobranza", projects: ["tienda", "general"] });
  same("General se marca como cualquiera", ["tienda", "blog", "general"].map((p) => enabledNames(agentDir, p).includes("cobranza")), [true, false, true]);
  helper({ op: "enable", name: "cobranza", on: false });
  same("apagado, en ninguno, y no olvida dónde valía", [enabledNames(agentDir, "tienda").includes("cobranza"), helper({ op: "list" }).servers.at(-1).projects], [false, ["tienda", "general"]]);
  helper({ op: "enable", name: "cobranza", on: true });
  helper({ op: "scope", name: "cobranza", projects: [] });
  same("sin ninguno marcado, en ninguno", ["tienda", "general", undefined].map((p) => enabledNames(agentDir, p).includes("cobranza")), [false, false, false]);
  helper({ op: "scope", name: "cobranza" });
  same("de vuelta en todos, con sus llaves", [enabledNames(agentDir, "blog").includes("cobranza"), file(join(agentDir, "mcp.json")).cobranza.env, file(limitedPath(agentDir)).cobranza ?? "fuera"], [true, { NOTAS_KEY: "llave" }, "fuera"]);
  helper({ op: "scope", name: "cobranza", projects: ["tienda"] });
  check("el guardián lo recibe sin la lista de proyectos", !("projects" in limitedTo(agentDir, "tienda")[0].config));
  same("el puente tampoco lo abre desde otro proyecto", [!!(await findFor(agentDir, "cobranza", "tienda")), !!(await findFor(agentDir, "cobranza", "blog")), !!(await findFor(agentDir, "cobranza"))], [true, false, false]);
  writeFileSync(limitedPath(agentDir), JSON.stringify({ mcpServers: { ...file(limitedPath(agentDir)), suelto: { command: "x", env: { A: "${TOKEN_A}", B: "$$no $TOKEN_B" } } } }));
  same("escrito a mano sin decir dónde: en ninguno", [enabledNames(agentDir, "tienda").includes("suelto"), helper({ op: "list" }).servers.find((s: any) => s.name === "suelto").projects], [false, []]);
  same("las variables que menciona", variablesOf(agentDir, "suelto"), ["TOKEN_A", "TOKEN_B"]);
  helper({ op: "remove", name: "suelto" });

  // ── Traer uno que allá es de un solo proyecto
  const home = { ...env, HOME: join(dir, "home"), USERPROFILE: join(dir, "home") };
  const bring = (input: object) => JSON.parse(spawnSync(process.execPath, [join(here, "../helpers/conectores.ts")], { input: JSON.stringify(input), env: home, encoding: "utf8" }).stdout.trim());
  bring({ op: "bring", names: ["mi_linear", "mi_linear_a", "local"], projects: { mi_linear_a: ["tienda"] } });
  same("sigue siendo de uno; si no se sabe cuál es aquí, de ninguno", helper({ op: "list" }).servers.filter((s: any) => /linear|local/.test(s.name)).map((s: any) => [s.name, s.projects ?? "todos"]), [["mi_linear", "todos"], ["mi_linear_a", ["tienda"]], ["local", []]]);
  for (const name of ["mi_linear", "mi_linear_a", "local"]) helper({ op: "remove", name });

  // ── Pi de verdad, con el guardián: qué conectores ve según el proyecto
  {
    let seen = "";
    const llm = createServer(async (req, res) => {
      seen = await body(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (o: object) => res.write(`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "m", ...o })}\n\n`);
      chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] });
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((ok) => llm.listen(0, "127.0.0.1", ok));
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { falso: { baseUrl: `http://127.0.0.1:${(llm.address() as AddressInfo).port}/v1`, api: "openai-completions", apiKey: "x", models: [{ id: "m" }] } } }));
    const cli = join(here, "../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
    const ask = (project?: string) =>
      new Promise<string[]>((done) => {
        seen = "";
        const { PILAS_PROJECT_ID: _, ...clean } = env as NodeJS.ProcessEnv;
        const p = spawn(process.execPath, [cli, "-p", "hola", "--model", "falso/m", "--no-session", "-e", join(here, "../guard/index.ts")], { env: { ...clean, PI_SKIP_VERSION_CHECK: "1", ...(project ? { PILAS_PROJECT_ID: project } : {}) }, cwd: dir, stdio: ["ignore", "ignore", process.env.VERBOSE ? "inherit" : "ignore"] });
        p.on("close", () => done(["notas", "cobranza"].filter((n) => seen.includes(`mcp__${n} `))));
      });
    same("Pi en su proyecto: los dos", await ask("tienda"), ["notas", "cobranza"]);
    same("en otro: solo el de todos", await ask("blog"), ["notas"]);
    same("sin proyecto: solo el de todos", await ask(), ["notas"]);
    llm.close();
  }
  helper({ op: "remove", name: "cobranza" });
  same("quitarlo lo borra de los dos archivos", [file(join(agentDir, "mcp.json")).cobranza ?? 0, file(limitedPath(agentDir)).cobranza ?? 0], [0, 0]);

  // ── El puente
  const b = bridge("notas", cc);
  const hi = await b.call("initialize", { protocolVersion: "2025-06-18" });
  check("el puente pasa las instrucciones", hi.instructions === "Notas del usuario." && hi.serverInfo.name === "notas", hi);
  same("las mismas herramientas", (await b.call("tools/list")).tools.map((t: any) => t.name), ["ver_nota", "crear-nota", "lento"]);
  same("y Pilas ya sabe cuáles solo leen", told[0], { server: "notas", tools: [{ name: "ver_nota", readOnly: true }, { name: "crear-nota", readOnly: false }, { name: "lento", readOnly: false }] });
  same("usa la llave tal cual", (await b.call("tools/call", { name: "crear-nota", arguments: { texto: "hola" } })).content[0].text, "guardada con $ecreta");
  same("lee", (await b.call("tools/call", { name: "ver_nota" })).content[0].text, "hola\n");
  const slow = b.call("tools/call", { name: "lento" });
  b.notify("notifications/cancelled", { requestId: b.last() });
  check("detener corta la llamada", (await slow).isError === true);
  same("cerrar Claude cierra el puente", await b.close(), 0);

  // ── Una sesión para los dos
  check("agregar uno web", (await ask({ op: "add", name: "Web", url: webUrl })).ok);
  same("pide iniciar sesión", (await ask({ op: "check", name: "web" })).checks[0].state, "auth");
  const early = bridge("web", cc);
  await early.call("initialize", {});
  same("sin sesión no trae herramientas, y Pilas lo sabe", [(await early.call("tools/list")).tools.length, told.at(-1).problem], [0, "auth"]);
  check("si Claude insiste, le dice qué pedirte", /Ajustes › Conectores/.test((await early.call("tools/call", { name: "ver_nota" })).content[0].text));
  await early.close();
  const signed = await ask({ op: "login", name: "web" }, (e) => e.event === "auth_url" && void fetch(e.url).then((r) => r.text()));
  same("iniciar sesión en el navegador", signed, { ok: true, tools: 3 });
  const after = bridge("web", cc);
  await after.call("initialize", {});
  same("Claude Code entra con esa sesión", (await after.call("tools/list")).tools.length, 3);
  await after.close();
  const cli = join(here, "../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
  const pi = await new Promise<string>((done) => {
    let t = "";
    const p = spawn(process.execPath, [cli, "mcp", "list", "--json"], { env, cwd: dir, stdio: ["ignore", "pipe", "inherit"] });
    p.stdout.on("data", (d) => (t += d));
    p.on("close", () => done(t));
  });
  check("y Pi también, sin volver a pedirla", logins === 1 && /"web"[\s\S]*?"state":\s*"connected"/.test(pi), { logins, pi: pi.slice(0, 600) });
  // Otra cuenta del mismo servicio: misma dirección, otro nombre, otra sesión.
  await ask({ op: "add", name: "Web tienda", url: webUrl, projects: ["tienda"] });
  same("otra cuenta del mismo servicio pide su propia sesión", (await ask({ op: "check" })).checks.filter((c: any) => /^web/.test(c.name)).map((c: any) => [c.name, c.state]), [["web", "ok"], ["web_tienda", "auth"]]);
  await ask({ op: "login", name: "web_tienda" }, (e) => e.event === "auth_url" && void fetch(e.url).then((r) => r.text()));
  same("con su llave aparte", [logins, new Set(Object.values(JSON.parse(readFileSync(join(agentDir, "mcp-auth.json"), "utf8")) as object).map((v) => JSON.stringify(v))).size], [2, 2]);
  await ask({ op: "remove", name: "web_tienda" });
  check("quitar una no cierra la otra", readFileSync(join(agentDir, "mcp-auth.json"), "utf8").includes('"t1"'));
  await ask({ op: "logout", name: "web" });
  same("cerrar sesión vuelve a pedirla", (await ask({ op: "check", name: "web" })).checks[0].state, "auth");
  helper({ op: "remove", name: "web" });
  same("quitarlo", helper({ op: "list" }).servers.map((s: any) => s.name), ["notas", "roto"]);
} finally {
  web.close();
  pilas.close();
  rmSync(dir, { recursive: true, force: true });
}
if (bad) process.exit(1);
