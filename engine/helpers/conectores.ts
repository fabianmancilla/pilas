/**
 * Conectores (Ajustes › Conectores): la lista, probarlos, agregar, traer los de otros programas e iniciar sesión.
 * La lista y las reglas viven en engine/lib/conectores.ts. Nunca devuelve llaves: solo los nombres de las variables.
 *
 *   {"op":"list"}                                       → {servers:[View], errors:[…]}      no se conecta
 *   {"op":"check","name?":"linear"}                     → {checks:[{name,state,tools,error?}]}
 *   {"op":"add","name":"…","url":"…","token?":"…"}      ó "command":"npx -y x","env?":{K:V}   · "projects?":[id]
 *   {"op":"scope","name":"…","projects?":[id]}          dónde vale; sin `projects`, en todos
 *   {"op":"enable","name":"…","on":true} · {"op":"remove","name":"…"} · {"op":"logout","name":"…"}
 *   {"op":"found"}                                      → {found:[{from,project?,folder?,name,where,why?}]}
 *   {"op":"bring","names":["linear"],"projects?":{"linear":[id]}} → {brought:[…]}
 *   {"op":"login","name":"…"}  ← {"event":"auth_url","url":"…"} … {"ok":true,"tools":12}    cerrar stdin cancela
 *
 * Lo lanza Rust (connectors.rs) con PI_CODING_AGENT_DIR.
 */
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { connect, convert, type Entry, literal, loadAll, others, piMcp, remove, save, type ServerConfig, shown, splitCommand, toName, validName } from "../lib/conectores.ts";
import { mcpReadOnly } from "../lib/policy.ts";
import { leave } from "../lib/helper-exit.ts";

const CHECK_MS = 25_000;
const LOGIN_MS = 10 * 60_000;
const reply = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);
const text = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 600);

const agentDir = getAgentDir();
const load = () => loadAll(agentDir);
const ids = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map(String).filter(Boolean) : undefined);
const view = (e: Entry) => ({
  name: e.name,
  kind: e.config.url ? "web" : "local",
  where: shown(e.config),
  enabled: e.config.enabled !== false,
  projects: e.config.projects,
  secrets: [...Object.keys(e.config.headers ?? {}), ...Object.keys(e.config.env ?? {})],
});

async function check(e: Entry) {
  const base = { name: e.name, tools: [] as unknown[] };
  if (e.config.enabled === false) return { ...base, state: "off" };
  const c = await connect(e, homedir());
  let late: NodeJS.Timeout | undefined;
  try {
    await Promise.race([c.getClient(), new Promise((_, no) => (late = setTimeout(() => no(new Error(`no contestó en ${CHECK_MS / 1000} s`)), CHECK_MS)))]);
    return { ...base, state: "ok", signedIn: !!c.oauthUrl, tools: c.tools.map((t) => ({ name: t.name, title: t.title ?? (t.annotations?.title as string) ?? t.name, about: (t.description ?? "").trim().split("\n")[0].slice(0, 200), readOnly: mcpReadOnly(t.name, t.annotations?.readOnlyHint === true) })) };
  } catch (err) {
    return c.state === "needs-auth" ? { ...base, state: "auth" } : { ...base, state: "error", error: (c.error ?? text(err)).slice(0, 600) };
  } finally {
    clearTimeout(late);
    await Promise.race([c.close(), new Promise((ok) => setTimeout(ok, 3_000))]);
  }
}

async function one(name: unknown): Promise<Entry> {
  const e = (await load()).servers.find((s) => s.name === name);
  if (!e) throw new Error(`no hay un conector «${name}»`);
  return e;
}

async function main() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const first = await lines.next();
  const input = JSON.parse((first.done ? "" : first.value) || "{}") as Record<string, any>;
  const pi = await piMcp();

  switch (input.op) {
    case "list": {
      const { servers, errors } = await load();
      return reply({ servers: servers.map(view), errors });
    }
    case "check": {
      const { servers } = await load();
      return reply({ checks: await Promise.all(servers.filter((s) => !input.name || s.name === input.name).map(check)) });
    }
    case "add": {
      const name = toName(String(input.name ?? ""));
      if (!name) throw new Error("ponle un nombre");
      if (!validName(name)) throw new Error(`«${name}» no se puede usar como nombre`);
      if ((await load()).servers.some((s) => s.name === name)) throw new Error(`ya hay un conector «${name}». Si es otra cuenta, ponle otro nombre`);
      let config: ServerConfig;
      if (input.url) {
        const url = URL.canParse(String(input.url).trim()) ? new URL(String(input.url).trim()) : null;
        const here = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
        if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && here))) throw new Error("la dirección tiene que empezar con https://");
        const token = String(input.token ?? "").trim().replace(/^Bearer\s+/i, "");
        config = { url: url.href, ...(token ? { headers: { Authorization: `Bearer ${literal(token)}` } } : {}) };
      } else {
        const [command, ...args] = splitCommand(String(input.command ?? ""));
        if (!command) throw new Error("escribe el comando que lo arranca");
        const env = Object.entries(input.env ?? {}).map(([k, v]) => [k, literal(String(v))]);
        config = { command, ...(args.length ? { args } : {}), ...(env.length ? { env: Object.fromEntries(env) } : {}) };
      }
      await save(agentDir, name, { ...config, projects: ids(input.projects) });
      return reply({ ok: true, name });
    }
    case "scope": {
      const e = await one(input.name);
      await save(agentDir, e.name, { ...e.config, projects: ids(input.projects) });
      return reply({ ok: true });
    }
    case "enable": {
      const e = await one(input.name);
      const { enabled: _, ...rest } = e.config;
      await save(agentDir, e.name, input.on ? rest : { ...rest, enabled: false });
      return reply({ ok: true });
    }
    case "remove": {
      const e = await one(input.name);
      if (e.config.url) new pi.McpOAuthCredentialStore().remove(e.name, e.config.url);
      await remove(agentDir, e.name);
      return reply({ ok: true });
    }
    case "logout": {
      const e = await one(input.name);
      if (e.config.url) new pi.McpOAuthCredentialStore().remove(e.name, e.config.url);
      return reply({ ok: true });
    }
    case "found": {
      const have = new Set((await load()).servers.map((s) => s.name));
      return reply({
        found: others()
          .filter((o) => !have.has(o.name))
          .map((o) => {
            const c = convert(o.raw);
            const base = { from: o.from, project: o.project, folder: o.folder, name: o.name };
            return typeof c === "string" ? { ...base, where: "", why: c } : { ...base, where: shown(c) };
          }),
      });
    }
    case "bring": {
      const have = new Set((await load()).servers.map((s) => s.name));
      const brought: string[] = [];
      for (const o of others()) {
        const c = convert(o.raw);
        if (!input.names?.includes(o.name) || have.has(o.name) || typeof c === "string") continue;
        // Uno de un solo proyecto sin decir cuál es aquí: en ninguno, hasta que lo elijas.
        await save(agentDir, o.name, { ...c, projects: ids(input.projects?.[o.name]) ?? (o.project ? [] : undefined) });
        brought.push(o.name);
      }
      return reply({ ok: true, brought });
    }
    case "login": {
      const e = await one(input.name);
      const stop = new AbortController();
      // Rust cierra stdin: Cancelar en la ventana, o Pilas se cerró.
      void (async () => {
        while (!(await lines.next()).done);
        stop.abort();
      })();
      const c = await connect(e, homedir());
      try {
        // Conectarse primero dice si de verdad hace falta, y con qué permisos.
        await c.getClient().catch(() => undefined);
        if (c.state !== "connected") {
          if (c.state !== "needs-auth" || !c.oauthUrl) throw new Error(c.error ?? "no se pudo conectar");
          await pi.signInMcpServer({
            serverUrl: c.oauthUrl,
            store: new pi.McpOAuthCredentialStore().forServer(e.name, c.oauthUrl),
            settings: c.oauthSettings(),
            challenge: c.challenge,
            prompt: {
              showAuthorizationUrl: (url: URL) => reply({ event: "auth_url", url: url.href }),
              // Pegar la dirección final no hace falta: el navegador está en esta misma computadora.
              promptForRedirectUrl: (signal: AbortSignal) => new Promise((ok) => signal.addEventListener("abort", () => ok(undefined), { once: true })),
            },
            signal: AbortSignal.any([stop.signal, AbortSignal.timeout(LOGIN_MS)]),
          });
          await c.reconnect();
        }
        return reply({ ok: true, tools: c.tools.length });
      } catch (err) {
        if (stop.signal.aborted) throw new Error("Se canceló el inicio de sesión.");
        throw err;
      } finally {
        await c.close();
      }
    }
    default:
      throw new Error("operación inválida");
  }
}

main().then(
  () => leave(0),
  (err) => {
    reply({ error: text(err) });
    leave(1);
  },
);
