// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  FrameParser,
  LspClient,
  fileUri,
  frame,
  hoverText,
  uriToPath,
} from "../../../scripts/codebases/intel/lsp";

/**
 * A fake language server as an inline node script: reads Content-Length
 * framed JSON-RPC on stdin; answers `initialize`, echoes `test/echo`, replies
 * to `test/slow` after a delay, errors on `test/fail`; on `initialized` it
 * sends a server→client `workspace/configuration` request and records the
 * client's answer so a later `test/config` request can return it; exits on
 * `exit`. Also emits one notification and some stderr noise.
 */
const FAKE_SERVER = `
let buf = Buffer.alloc(0);
let nextId = 100;
let configReply = null;
const send = (m) => { const b = Buffer.from(JSON.stringify(m)); process.stdout.write("Content-Length: " + b.length + "\\r\\n\\r\\n"); process.stdout.write(b); };
process.stderr.write("fake server starting\\n");
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const h = buf.indexOf("\\r\\n\\r\\n");
    if (h < 0) break;
    const len = Number(/Content-Length: (\\d+)/.exec(buf.subarray(0, h).toString())[1]);
    if (buf.length < h + 4 + len) break;
    const msg = JSON.parse(buf.subarray(h + 4, h + 4 + len).toString());
    buf = buf.subarray(h + 4 + len);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { hoverProvider: true }, serverInfo: { name: "fake" } } });
    } else if (msg.method === "initialized") {
      send({ jsonrpc: "2.0", id: nextId++, method: "workspace/configuration", params: { items: [{ section: "gopls" }] } });
      send({ jsonrpc: "2.0", method: "window/logMessage", params: { type: 3, message: "hello" } });
    } else if (msg.method === "test/echo") {
      send({ jsonrpc: "2.0", id: msg.id, result: { echo: msg.params } });
    } else if (msg.method === "test/slow") {
      setTimeout(() => send({ jsonrpc: "2.0", id: msg.id, result: "late" }), msg.params.ms);
    } else if (msg.method === "test/fail") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "nope" } });
    } else if (msg.method === "test/config") {
      send({ jsonrpc: "2.0", id: msg.id, result: configReply });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    } else if (msg.id !== undefined && msg.method === undefined) {
      configReply = msg.result; // the client's reply to our workspace/configuration
    }
  }
});
`;

describe("intel/lsp framing", () => {
  it("frames and de-frames, including split chunks and extra headers", () => {
    const p = new FrameParser();
    const a = frame({ id: 1, method: "a" });
    const b = Buffer.from(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: 14\r\n\r\n{"id":2,"x":1}`);
    const all = Buffer.concat([a, b]);
    const out: unknown[] = [];
    for (let i = 0; i < all.length; i += 7) out.push(...p.push(all.subarray(i, Math.min(all.length, i + 7))));
    expect(out).toEqual([{ id: 1, method: "a" }, { id: 2, x: 1 }]);
    expect(frame({ é: 1 }).toString("utf8").startsWith("Content-Length: 8\r\n\r\n")).toBe(true); // UTF-8 byte length
  });
  it("helpers", () => {
    expect(hoverText({ contents: { kind: "markdown", value: "**x**" } })).toBe("**x**");
    expect(hoverText({ contents: ["a", { language: "go", value: "func X()" }] })).toBe("a\n\n```go\nfunc X()\n```");
    expect(hoverText(null)).toBe("");
    expect(uriToPath(fileUri("/tmp/a b/c#.go"))).toBe("/tmp/a b/c#.go");
  });
});

describe("LspClient against a fake stdio server", () => {
  it("initializes, requests, answers server→client requests, times out, and closes", async () => {
    const notifications: string[] = [];
    const stderr: string[] = [];
    const client = await LspClient.spawn({
      cmd: process.execPath,
      args: ["-e", FAKE_SERVER],
      cwd: process.cwd(),
      rootUri: "file:///tmp",
      initializationOptions: { hoverKind: "FullDocumentation" },
      onNotification: (m) => notifications.push(m),
      stderr: (l) => stderr.push(l),
      defaultTimeoutMs: 5_000,
    });
    expect(await client.request("test/echo", { a: 1 })).toEqual({ echo: { a: 1 } });
    // the generic responder answered workspace/configuration with initializationOptions per item
    await new Promise((r) => setTimeout(r, 50));
    expect(await client.request("test/config", null)).toEqual([{ hoverKind: "FullDocumentation" }]);
    await expect(client.request("test/fail", null)).rejects.toThrow(/LSP error -32601: nope/);
    await expect(client.request("test/slow", { ms: 500 }, 50)).rejects.toThrow(/timed out/);
    expect(await client.request("test/slow", { ms: 10 })).toBe("late");
    expect(notifications).toContain("window/logMessage");
    expect(stderr).toContain("fake server starting");
    await client.close();
    await expect(client.request("test/echo", null)).rejects.toThrow(/closed/);
  }, 20_000);
});
