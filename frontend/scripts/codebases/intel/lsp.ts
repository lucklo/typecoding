// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Minimal stdio JSON-RPC client for language servers (design-data §2.2). No
 * dependency: Content-Length framing over the child's stdin/stdout, incrementing
 * ids, per-request timers. Used for languages without a SCIP indexer
 * (swift/zig via sourcekit-lsp/zls) and for VALIDATION (gopls hover as ground
 * truth for the Go prototype).
 *
 * Servers send requests back (gopls: `workspace/configuration`,
 * `client/registerCapability`, `window/workDoneProgress/create`); leaving them
 * unanswered stalls the server, so every server→client request gets a generic
 * reply: `workspace/configuration` → `[initializationOptions]` per item,
 * everything else → `null`. Notifications (`$/progress`, `window/logMessage`)
 * are forwarded to `onNotification` when provided.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export type LspClientOptions = {
  cmd: string;
  args?: string[];
  cwd: string;
  rootUri: string;
  env?: Record<string, string>;
  initializationOptions?: unknown;
  /** client capabilities merged over the defaults */
  capabilities?: Record<string, unknown>;
  stderr?: (line: string) => void;
  onNotification?: (method: string, params: unknown) => void;
  defaultTimeoutMs?: number;
};

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
};

type RpcMessage = {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

/** Encode one JSON-RPC message with Content-Length framing. */
export function frame(msg: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

/**
 * Incremental Content-Length de-framer. Feed chunks; get whole messages.
 * Tolerates extra headers (`Content-Type`) and messages split across chunks.
 */
export class FrameParser {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const out: unknown[] = [];
    for (;;) {
      const headerEnd = this.buf.indexOf("\r\n\r\n");
      if (headerEnd < 0) break;
      const header = this.buf.subarray(0, headerEnd).toString("ascii");
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (m?.[1] === undefined) {
        throw new Error(`LSP frame without Content-Length: ${header}`);
      }
      const len = Number(m[1]);
      const start = headerEnd + 4;
      if (this.buf.length < start + len) break;
      const body = this.buf.subarray(start, start + len).toString("utf8");
      this.buf = this.buf.subarray(start + len);
      out.push(JSON.parse(body));
    }
    return out;
  }
}

export class LspClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly parser = new FrameParser();
  private closed = false;
  private exitPromise: Promise<void>;
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly opts: LspClientOptions;
  /** the server's `initialize` result (capabilities, e.g. the semantic-token
   *  legend zls advertises); set by `spawn` before `initialized` is sent */
  initializeResult: unknown = undefined;

  private constructor(
    proc: ChildProcessWithoutNullStreams,
    opts: LspClientOptions,
  ) {
    this.proc = proc;
    this.opts = opts;
    this.exitPromise = new Promise((resolve) => {
      proc.once("exit", () => resolve());
    });
    proc.stdin.on("error", () => {
      this.closed = true;
    });
    proc.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    let errBuf = "";
    proc.stderr.on("data", (chunk: Buffer) => {
      errBuf += chunk.toString("utf8");
      let nl = errBuf.indexOf("\n");
      while (nl >= 0) {
        opts.stderr?.(errBuf.slice(0, nl));
        errBuf = errBuf.slice(nl + 1);
        nl = errBuf.indexOf("\n");
      }
    });
    proc.once("exit", (code) => {
      this.closed = true;
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`LSP server exited (code ${String(code)}) before replying to #${id}`));
      }
      this.pending.clear();
    });
  }

  /** spawn + initialize + initialized */
  static async spawn(opts: LspClientOptions): Promise<LspClient> {
    const proc = spawn(opts.cmd, opts.args ?? [], {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const client = new LspClient(proc, opts);
    const spawnError = new Promise<never>((_, reject) => {
      proc.once("error", (e) => reject(new Error(`LSP spawn failed: ${e.message}`)));
    });
    const init = client.request("initialize", {
      processId: process.pid,
      rootUri: opts.rootUri,
      workspaceFolders: [{ uri: opts.rootUri, name: "root" }],
      capabilities: {
        textDocument: { hover: { contentFormat: ["markdown", "plaintext"] } },
        general: { positionEncodings: ["utf-16"] },
        workspace: { configuration: true },
        ...(opts.capabilities ?? {}),
      },
      initializationOptions: opts.initializationOptions ?? {},
    });
    client.initializeResult = await Promise.race([init, spawnError]);
    client.notify("initialized", {});
    return client;
  }

  private onData(chunk: Buffer): void {
    let msgs: unknown[];
    try {
      msgs = this.parser.push(chunk);
    } catch (e) {
      this.opts.stderr?.(`LSP framing error: ${String(e)}`);
      return;
    }
    for (const raw of msgs) this.onMessage(raw as RpcMessage);
  }

  private onMessage(msg: RpcMessage): void {
    if (msg.method !== undefined) {
      if (msg.id !== undefined && msg.id !== null) {
        // server → client request: generic reply so the server never stalls
        let result: unknown = null;
        if (msg.method === "workspace/configuration") {
          const items = (msg.params as { items?: unknown[] } | undefined)?.items ?? [];
          result = items.map(() => this.opts.initializationOptions ?? {});
        }
        this.send({ jsonrpc: "2.0", id: msg.id, result });
      } else {
        this.opts.onNotification?.(msg.method, msg.params);
      }
      return;
    }
    if (typeof msg.id !== "number") return;
    const p = this.pending.get(msg.id);
    if (p === undefined) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error !== undefined) {
      p.reject(new Error(`LSP error ${msg.error.code}: ${msg.error.message}`));
    } else {
      p.resolve(msg.result);
    }
  }

  private send(msg: unknown): void {
    if (this.closed) return;
    // a server that died between our last read and this write turns the pipe
    // into EPIPE; treat it as "closed" instead of an unhandled 'error' event
    try {
      this.proc.stdin.write(frame(msg));
    } catch {
      this.closed = true;
    }
  }

  async request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.closed) throw new Error("LSP client closed");
    const id = this.nextId++;
    const ms = timeoutMs ?? this.opts.defaultTimeoutMs ?? 60_000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP request ${method} #${id} timed out after ${ms}ms`));
      }, ms);
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  /** shutdown + exit; kill after 5 s if the server lingers */
  async close(): Promise<void> {
    if (this.closed) return;
    try {
      await this.request("shutdown", null, 5_000);
    } catch {
      /* server may already be gone */
    }
    this.notify("exit", null);
    const killer = setTimeout(() => {
      if (!this.closed) this.proc.kill("SIGKILL");
    }, 5_000);
    await this.exitPromise;
    clearTimeout(killer);
    this.closed = true;
  }
}

/* ------------------------ common LSP helpers --------------------------- */

export type LspPosition = { line: number; character: number };
export type LspHover = {
  contents:
    | string
    | { kind?: string; value: string; language?: string }
    | Array<string | { language: string; value: string }>;
  range?: { start: LspPosition; end: LspPosition };
};
export type LspLocation = {
  uri: string;
  range: { start: LspPosition; end: LspPosition };
};

/** Flatten every `Hover.contents` shape to one markdown-ish string. */
export function hoverText(h: LspHover | null | undefined): string {
  if (h === null || h === undefined) return "";
  const c = h.contents;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((x) => (typeof x === "string" ? x : `\`\`\`${x.language}\n${x.value}\n\`\`\``))
      .join("\n\n");
  }
  return c.value;
}

export function fileUri(absPath: string): string {
  return `file://${encodeURI(absPath).replace(/[?#]/g, encodeURIComponent)}`;
}

export function uriToPath(uri: string): string {
  return decodeURIComponent(uri.replace(/^file:\/\//, ""));
}

/** Open a document (must precede hover/definition on it). */
export function openDocument(
  client: LspClient,
  absPath: string,
  languageId: string,
  text: string,
): void {
  client.notify("textDocument/didOpen", {
    textDocument: { uri: fileUri(absPath), languageId, version: 1, text },
  });
}

export function closeDocument(client: LspClient, absPath: string): void {
  client.notify("textDocument/didClose", { textDocument: { uri: fileUri(absPath) } });
}
