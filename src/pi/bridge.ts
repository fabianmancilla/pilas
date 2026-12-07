import { Channel, invoke } from "@tauri-apps/api/core";

/** Evento de sesión de Pi tal cual llega por stdout (ver docs/json.md de Pi). */
export type PiEvent = { type: string; [key: string]: any };

/** Lo que manda el backend Rust por el Channel (src-tauri/src/pi.rs → BridgeEvent). */
export type BridgeEvent =
  | { kind: "started"; pid: number; cwd: string; agentDir: string }
  | { kind: "event"; data: PiEvent }
  | { kind: "stderr"; line: string }
  | { kind: "exited"; code: number | null };

export type StartInfo = { pid: number; cwd: string; agentDir: string; extensions: string[] };

export type RpcResponse<T = any> = {
  id: string;
  type: "response";
  command: string;
  success: boolean;
  data?: T;
  error?: string;
};

export type PiModel = {
  id: string;
  name?: string;
  provider: string;
  contextWindow?: number;
  reasoning?: boolean;
};

export function startPi(onEvent: (ev: BridgeEvent) => void, cwd?: string): Promise<StartInfo> {
  const channel = new Channel<BridgeEvent>();
  channel.onmessage = onEvent;
  return invoke<StartInfo>("pi_start", { onEvent: channel, cwd: cwd || null });
}

export function stopPi(): Promise<void> {
  return invoke("pi_stop");
}

/** Comando RPC de Pi (sin `id`; Rust lo asigna y correlaciona la respuesta). */
export function rpc<T = any>(command: Record<string, unknown>, timeoutMs?: number): Promise<RpcResponse<T>> {
  return invoke<RpcResponse<T>>("pi_request", { command, timeoutMs: timeoutMs ?? null });
}

/** Texto plano de un contenido de mensaje/resultado de Pi. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("");
  }
  if (content && typeof content === "object" && "content" in content) {
    return textOf((content as { content: unknown }).content);
  }
  return "";
}
