// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  CodeFileIntel,
  CodeIntelShared,
  CodeIntelSymbol,
} from "@monkeytype/schemas/codebases";
import {
  DrillSink,
  FunctionCard,
  PackageCard,
  TypeCard,
  VariableCard,
  buildFocusCard,
  frameLabel,
  lineFacts,
  memberRow,
  memberRowsOf,
  originOf,
  sigLine,
} from "../../../../src/ts/test/code/context/cards";
import { candidateOf } from "../../../../src/ts/test/code/context/providers/intel";
import { materialiseIntel } from "../../../../src/ts/test/code/context/shared";
import {
  Candidate,
  LineContext,
} from "../../../../src/ts/test/code/context/types";
import apiIntel from "../../../fixtures/intel/v2/0005_api.intel.json";
import defaultIntel from "../../../fixtures/intel/v2/0008_default.intel.json";
import ttyIntel from "../../../fixtures/intel/v2/0026_tty.intel.json";
import goShared from "../../../fixtures/intel/v2/bubbletea.intel-shared.json";
import pyShared from "../../../fixtures/intel/v2/httpx.intel-shared.json";

function table(
  intel: unknown,
  shared: unknown,
): {
  symbols: CodeIntelSymbol[];
  resolve: (i: number) => Candidate | undefined;
} {
  const { intel: r } = materialiseIntel(
    intel as CodeFileIntel,
    shared as CodeIntelShared,
  );
  const cache = new Map<number, Candidate>();
  const resolve = (i: number): Candidate | undefined => {
    const s = r.symbols[i];
    if (s === undefined) return undefined;
    let c = cache.get(i);
    if (c === undefined) {
      c = candidateOf(s);
      cache.set(i, c);
    }
    return c;
  };
  return { symbols: r.symbols, resolve };
}
const GO = table(ttyIntel, goShared);
const PY = table(defaultIntel, pyShared);
const API = table(apiIntel, pyShared);
const goCand = (i: number): Candidate => GO.resolve(i)!;
const byName = (t: typeof GO, name: string, kind?: string): number =>
  t.symbols.findIndex(
    (s) => s.name === name && (kind === undefined || s.kind === kind),
  );

describe("origin vocabulary", () => {
  it("labels the three origins with the fixed wording, colour key and link", () => {
    expect(originOf(goCand(31).def, "0026_tty")).toMatchObject({
      where: "external",
      label: "external · github.com/charmbracelet/x/term@v0.2.2",
      short: "external",
      url: "https://pkg.go.dev/github.com/charmbracelet/x/term@v0.2.2#Restore",
      version: "v0.2.2",
    });
    expect(originOf(goCand(33).def, "0026_tty").label).toBe(
      "standard library · go1.27.0 · fmt",
    );
    expect(originOf(goCand(26).def, "0026_tty")).toMatchObject({
      label: "this codebase · this file:41",
      thisFile: true,
      short: "this codebase",
    });
    expect(originOf(goCand(9).def, "0026_tty").label).toBe(
      "this codebase · tea.go:426",
    );
  });
});

describe("function card", () => {
  it("term.Restore: parameter rows with drillable type chips, returns, doc (acceptance 1)", () => {
    const card = buildFocusCard(goCand(31), {
      currentFileId: "0026_tty",
      resolve: GO.resolve,
    }) as FunctionCard;
    expect(card.card).toBe("function");
    expect(card.structured).toBe(true);
    expect(card.keyword).toBe("func");
    expect(card.origin.label).toBe(
      "external · github.com/charmbracelet/x/term@v0.2.2",
    );
    expect(card.params.map((p) => [p.name, p.type?.text, p.drillKey])).toEqual([
      ["fd", "uintptr", undefined],
      ["oldState", "*State", "p1"],
    ]);
    expect(card.returns.map((r) => r.type?.text)).toEqual(["error"]);
    expect(card.drillables.map((d) => d.label)).toEqual(["*State", "error"]);
    expect(card.docFirst).toContain("Restore restores the terminal");
    // the *State chip drills into the external struct card
    const state = buildFocusCard(GO.resolve(card.drillables[0]!.symbol)!, {
      resolve: GO.resolve,
    }) as TypeCard;
    expect(state.card).toBe("type");
    expect(state.shape).toBe("struct");
    expect(state.origin.label).toBe(
      "external · github.com/charmbracelet/x/term@v0.2.2",
    );
  });

  it("corpus method: receiver row ('method of *Program'), and OpenTTY's three returns with *os.File chips", () => {
    const restoreInput = buildFocusCard(goCand(26), {
      currentFileId: "0026_tty",
      resolve: GO.resolve,
    }) as FunctionCard;
    expect(restoreInput.receiver?.type?.text).toBe("*Program");
    expect(restoreInput.receiver?.name).toBe("p");
    expect(restoreInput.receiver?.drillKey).toBe("recv");
    expect(restoreInput.params).toEqual([]);
    expect(restoreInput.origin.thisFile).toBe(true);
    const open = buildFocusCard(goCand(80), {
      currentFileId: "0026_tty",
      resolve: GO.resolve,
    }) as FunctionCard;
    expect(open.returns.map((r) => r.type?.text)).toEqual([
      "*os.File",
      "*os.File",
      "error",
    ]);
    expect(open.returns[0]?.drillKey).toBe("r0");
    const osFile = buildFocusCard(GO.resolve(open.drillables[0]!.symbol)!, {
      resolve: GO.resolve,
    }) as TypeCard;
    expect(osFile.origin.label).toBe("standard library · go1.27.0 · os");
    expect(osFile.groups.map((g) => `${g.label}:${g.members.length}`)).toEqual([
      "methods:12",
    ]); // 12 of 15 carried before Alt+D
    expect(osFile.total).toBe(25);
    expect(osFile.hasMoreMembers).toBe(true);
    const all = buildFocusCard(GO.resolve(open.drillables[0]!.symbol)!, {
      resolve: GO.resolve,
      expanded: true,
    }) as TypeCard;
    expect(all.shown).toBe(15);
    const read = all.groups[0]!.members.find((m) => m.name === "Read")!;
    expect(read.sigText).toBe("(b []byte) → (n int, err error)");
    expect(read.doc).toContain("Read reads up to len(b) bytes");
    expect(all.groups.some((g) => g.kind === "embedded")).toBe(true);
  });

  it("falls back to the one-line signature when the sidecar has no sig", () => {
    const c: Candidate = { ...goCand(31) };
    delete c.sig;
    const card = buildFocusCard(c, { resolve: GO.resolve }) as FunctionCard;
    expect(card.structured).toBe(false);
    expect(card.signature).toBe(
      "func Restore(fd uintptr, oldState *State) error",
    );
    expect(card.drillables).toEqual([]);
  });

  it("python: httpx Client.request with keyword-only params, defaults and the self receiver", () => {
    const req = buildFocusCard(API.resolve(byName(API, "request", "method"))!, {
      resolve: API.resolve,
    }) as FunctionCard;
    expect(req.keyword).toBe("def");
    expect(req.receiver?.name).toBe("self");
    expect(req.receiver?.type?.text).toBe("Client");
    expect(req.params.length).toBe(13); // the bare `*` marker is not a parameter
    expect(req.params[0]).toMatchObject({
      name: "method",
      type: { text: "str" },
    });
    expect(req.params[2]).toMatchObject({
      name: "content",
      default: "None",
      optional: true,
    });
    expect(req.returns[0]?.type?.text).toBe("Response");
    expect(req.origin.label).toBe("this codebase · httpx/_client.py:771");
    expect(sigLine(req.candidate.sig!)).toContain(
      "method str, url URL | str, content? RequestContent | None = None",
    );
    // a union chip opens its HEAD type: the frame is named like that card's
    // header (`URL`), never as if a `URL | str` card existed. (The fixture's
    // own `url` ref carries no head symbol — resolve it to URL = 22 here.)
    expect(req.params[1]?.type?.text).toBe("URL | str");
    expect(req.params[1]?.drillKey).toBeUndefined();
    expect(API.resolve(22)?.name).toBe("URL");
    const sig = structuredClone(req.candidate.sig!);
    sig.params[1]!.type!.symbol = 22;
    const resolved = buildFocusCard(
      { ...req.candidate, sig },
      { resolve: API.resolve },
    ) as FunctionCard;
    expect(resolved.params[1]?.drillKey).toBe("p1");
    expect(resolved.drillables.find((d) => d.key === "p1")).toEqual({
      key: "p1",
      symbol: 22,
      label: "URL",
    });
    expect(frameLabel("URL | str", 22, API.resolve)).toBe("URL");
    expect(frameLabel("AuthTypes | UseClientDefault | None", 22, API.resolve)).toBe("URL");
    // non-union chips keep their text (pointer/qualifier and all)
    expect(frameLabel("*Program", 9, GO.resolve)).toBe("*Program");
    expect(frameLabel("URL | str", 999_999, API.resolve)).toBe("URL | str"); // unresolvable head
    expect(frameLabel("URL | str", 22, undefined)).toBe("URL | str"); // no table to name it from
  });

  it("python: the real extractor's bare `*` / `/` pseudo-params become marker rows, never 'no type' parameters", () => {
    const cand = API.resolve(byName(API, "request", "method"))!;
    const sig = structuredClone(cand.sig!);
    sig.params.splice(2, 0, { name: "*" });
    sig.params.unshift({ name: "/" });
    const card = buildFocusCard(
      { ...cand, sig },
      { resolve: API.resolve },
    ) as FunctionCard;
    expect(card.params.length).toBe(15);
    expect(card.params[0]).toEqual({
      marker: "/",
      variadic: false,
      optional: false,
    });
    expect(card.params[3]).toEqual({
      marker: "*",
      variadic: false,
      optional: false,
    });
    expect(card.params[1]).toMatchObject({ name: "method" });
    expect(sigLine(sig)).toContain(
      "(/, method str, url URL | str, *, content? RequestContent",
    );
    // a real parameter literally named "*" with a type stays a parameter
    const typed = buildFocusCard(
      {
        ...cand,
        sig: { params: [{ name: "*", type: { text: "int" } }], returns: [] },
      },
      { resolve: API.resolve },
    ) as FunctionCard;
    expect(typed.params[0]?.marker).toBeUndefined();
  });
});

describe("type card", () => {
  it("*Program: struct card, members grouped (exported first), capped with 'N more' (acceptance 2)", () => {
    const card = buildFocusCard(goCand(9), {
      currentFileId: "0026_tty",
      resolve: GO.resolve,
    }) as TypeCard;
    expect(card.card).toBe("type");
    expect(card.shape).toBe("struct");
    expect(card.origin.label).toBe("this codebase · tea.go:426");
    expect(card.docFirst).toBe("Program is a terminal user interface.");
    expect(card.total).toBe(75);
    expect(card.carried).toBe(60);
    expect(card.shown).toBe(12);
    expect(card.hasMoreMembers).toBe(true);
    // the first 12 (spec order: exported first, then by name) are the exported methods + first fields
    const first = card.groups.flatMap((g) => g.members.map((m) => m.name));
    expect(first).toContain("Kill");
    expect(first).toContain("Run");
    // the first 12 in spec order = the 9 exported methods + cancel, cancelReader, checkOptimizedMovements; grouped fields-first in the UI
    expect(first.slice(0, 9)).toEqual([
      "cancel",
      "cancelReader",
      "Kill",
      "Printf",
      "Println",
      "Quit",
      "ReleaseTerminal",
      "RestoreTerminal",
      "Run",
    ]);
    const send = card.groups
      .find((g) => g.kind === "method")!
      .members.find((m) => m.name === "Send")!;
    expect(send.sigText).toBe("(msg Msg)");
    expect(send.doc).toContain(
      "Send sends a message to the main update function",
    );
    expect(send.symbol).toBe(16); // a per-file symbol → drillable into its own function card
    expect(send.drillKey).toBeDefined();
    // Alt+D: every carried member; a field's drill target is its type
    const all = buildFocusCard(goCand(9), {
      currentFileId: "0026_tty",
      resolve: GO.resolve,
      expanded: true,
    }) as TypeCard;
    expect(all.shown).toBe(60);
    const input = all.groups
      .find((g) => g.kind === "field")!
      .members.find((m) => m.name === "input")!;
    expect(input.type?.text).toBe("io.Reader");
    expect(input.symbol).toBe(49);
    const releaseTerminal = all.groups
      .find((g) => g.kind === "method")!
      .members.find((m) => m.name === "releaseTerminal")!;
    expect(releaseTerminal.sigText).toBe("(reset bool) → error");
  });

  it("error: interface card with Error() string (acceptance 3); term.File embeds io.ReadWriteCloser", () => {
    const err = buildFocusCard(goCand(20), { resolve: GO.resolve }) as TypeCard;
    expect(err.shape).toBe("interface");
    expect(err.origin.label).toBe("standard library · go1.27.0 · builtin");
    expect(err.groups).toEqual([expect.objectContaining({ kind: "method" })]);
    expect(err.groups[0]!.members[0]).toMatchObject({
      name: "Error",
      sigText: "() → string",
      exported: true,
    });
    const ttyInput = buildFocusCard(goCand(28), {
      currentFileId: "0026_tty",
      resolve: GO.resolve,
    }) as VariableCard;
    expect(ttyInput.declaredType?.text).toBe("term.File");
    const file = buildFocusCard(GO.resolve(ttyInput.declaredType!.symbol!)!, {
      resolve: GO.resolve,
    }) as TypeCard;
    expect(file.shape).toBe("interface");
    expect(file.extends.map((e) => e.text)).toEqual(["io.ReadWriteCloser"]);
    expect(file.headerDrillKeys).toEqual(["ext0"]);
    expect(file.groups[0]!.members[0]!.sigText).toBe("() → uintptr");
    const rwc = buildFocusCard(GO.resolve(file.extends[0]!.symbol!)!, {
      resolve: GO.resolve,
    }) as TypeCard;
    expect(rwc.extends.map((e) => e.text)).toEqual([
      "io.Reader",
      "io.Writer",
      "io.Closer",
    ]);
  });

  it("python: httpcore.ConnectionPool external class with __init__ params/defaults/docs and methods (acceptance 4)", () => {
    const pool = buildFocusCard(PY.resolve(122)!, {
      resolve: PY.resolve,
      expanded: true,
    }) as TypeCard;
    expect(pool.shape).toBe("class");
    expect(pool.origin.label).toBe("external · httpcore@1.0.9");
    expect(pool.extends.map((e) => e.text)).toEqual(["RequestInterface"]);
    expect(pool.headerDrillKeys).toEqual(["ext0"]);
    expect(pool.groups.map((g) => g.kind)).toEqual([
      "constructor",
      "property",
      "method",
    ]);
    const init = pool.groups[0]!.members[0]!;
    expect(init.name).toBe("__init__");
    expect(init.sig?.params.length).toBe(12);
    expect(init.sig?.params[0]).toMatchObject({
      name: "ssl_context",
      default: "None",
      type: { text: "ssl.SSLContext | None" },
    });
    expect(init.sig?.params[0]?.doc).toContain(
      "An SSL context to use for verifying connections.",
    );
    expect(init.sig?.params[0]?.type?.symbol).toBeDefined(); // ssl.SSLContext appended from the shared doc
    const ssl = buildFocusCard(
      PY.resolve(init.sig!.params[0]!.type!.symbol!)!,
      { resolve: PY.resolve },
    ) as TypeCard;
    expect(ssl.origin.label).toBe("standard library · python3.13.15 · ssl");
    expect(ssl.total).toBe(34);
    expect(pool.groups[2]!.members.map((m) => m.name)).toEqual([
      "close",
      "create_connection",
      "handle_request",
      "__enter__",
      "__exit__",
      "__repr__",
      "_assign_requests_to_connections",
      "_close_connections",
    ]);
    expect(pool.groups[2]!.members[2]!.sigText).toBe(
      "(request Request) → Response",
    );
    // corpus class with its methods
    const transport = buildFocusCard(PY.resolve(99)!, {
      currentFileId: "0008_default",
      resolve: PY.resolve,
    }) as TypeCard;
    expect(transport.origin.thisFile).toBe(true);
    expect(
      transport.groups.flatMap((g) => g.members.map((m) => m.name)),
    ).toEqual([
      "__init__",
      "_pool",
      "close",
      "handle_request",
      "__enter__",
      "__exit__",
    ]);
  });
});

describe("member rows (v2.1: expandable + nested signature rows)", () => {
  const sink = (): DrillSink => ({ drillables: [], used: new Set() });

  it("memberRow: key, expandable (doc only / sig only / neither), nested receiver/params/returns with chip symbols", () => {
    const docOnly = memberRow(
      {
        name: "input",
        kind: "field",
        type: { text: "io.Reader", symbol: 88 },
        doc: "where to read inputs from",
      },
      "m0",
      sink(),
    );
    expect(docOnly.key).toBe("field:input");
    expect(docOnly.expandable).toBe(true);
    expect(docOnly.drillKey).toBe("m0");
    expect(docOnly.params).toEqual([]);
    expect(docOnly.returns).toEqual([]);
    expect(docOnly.receiver).toBeUndefined();
    const sigOnly = memberRow(
      {
        name: "checkOptimizedMovements",
        kind: "method",
        sig: {
          params: [{ name: "s", type: { text: "*term.State", symbol: 87 } }],
          returns: [{ type: { text: "error", symbol: 20 } }],
          receiver: { name: "p", type: { text: "*Program", symbol: 9 } },
        },
      },
      "m1",
      sink(),
    );
    expect(sigOnly.key).toBe("method:checkOptimizedMovements");
    expect(sigOnly.expandable).toBe(true);
    expect(sigOnly.doc).toBeUndefined();
    expect(sigOnly.sigText).toBe("(s *term.State) → error");
    expect(sigOnly.params).toEqual([
      {
        name: "s",
        type: { text: "*term.State", symbol: 87, parts: [] },
        variadic: false,
        optional: false,
        drillKey: "method:checkOptimizedMovements.p0",
      },
    ]);
    expect(sigOnly.returns[0]).toMatchObject({
      type: { text: "error", symbol: 20 },
      drillKey: "method:checkOptimizedMovements.r0",
    });
    expect(sigOnly.receiver).toMatchObject({
      name: "p",
      type: { text: "*Program", symbol: 9 },
      drillKey: "method:checkOptimizedMovements.recv",
    });
    const neither = memberRow(
      { name: "cancel", kind: "field", type: { text: "context.CancelFunc" } },
      "m2",
      sink(),
    );
    expect(neither.key).toBe("field:cancel");
    expect(neither.expandable).toBe(false);
    expect(neither.drillKey).toBeUndefined();
    // the sidecar's one-line sigText (no structured sig) is not expandable on its own
    const textOnly = memberRow(
      { name: "Fd", kind: "method", sigText: "() uintptr" },
      "m3",
      sink(),
    );
    expect(textOnly.expandable).toBe(false);
    expect(textOnly.sigText).toBe("() uintptr");
  });

  it("*Program: nested rows keep their chip symbols, but the card's drillables never include the `${key}.p*` keys", () => {
    const card = buildFocusCard(goCand(9), {
      currentFileId: "0026_tty",
      resolve: GO.resolve,
      expanded: true,
    }) as TypeCard;
    const rows = memberRowsOf(card);
    expect(rows.length).toBe(60);
    expect(new Set(rows.map((r) => r.key)).size).toBe(60); // unique within the card
    const printf = rows.find((m) => m.name === "Printf")!;
    expect(printf.key).toBe("method:Printf");
    expect(printf.expandable).toBe(true);
    expect(printf.symbol).toBeUndefined();
    expect(
      printf.params.map((p) => [p.name, p.type?.text, p.variadic]),
    ).toEqual([
      ["template", "string", false],
      ["args", "any", true],
    ]);
    expect(printf.returns).toEqual([]);
    expect(printf.receiver?.type).toMatchObject({ text: "*Program", symbol: 9 });
    const release = rows.find((m) => m.name === "ReleaseTerminal")!;
    expect(release.returns[0]?.type).toMatchObject({ text: "error", symbol: 20 });
    expect(release.returns[0]?.drillKey).toBe("method:ReleaseTerminal.r0");
    const check = rows.find((m) => m.name === "checkOptimizedMovements")!;
    expect(check.doc).toBeUndefined();
    expect(check.expandable).toBe(true);
    expect(check.params[0]?.type?.symbol).toBe(87);
    expect(rows.find((m) => m.name === "cancel")?.expandable).toBe(false);
    expect(rows.filter((r) => r.expandable).length).toBe(47);
    const keys = card.drillables.map((d) => d.key);
    expect(keys.every((k) => !k.includes("."))).toBe(true);
    expect(keys).not.toContain("method:ReleaseTerminal.r0");
    expect(keys).not.toContain("method:checkOptimizedMovements.p0");
    expect(keys).not.toContain("method:Printf.recv");
    // the variable card's declared-type preview rows are member rows too
    const p = buildFocusCard(goCand(27), {
      currentFileId: "0026_tty",
      resolve: GO.resolve,
    }) as VariableCard;
    expect(memberRowsOf(p).map((r) => r.key)).toEqual([
      "method:Kill",
      "method:Printf",
      "method:Println",
      "method:Quit",
      "method:ReleaseTerminal",
    ]);
    expect(memberRowsOf(p).every((r) => r.expandable)).toBe(true);
    expect(p.drillables.map((d) => d.key)).toEqual(["type"]);
    expect(memberRowsOf(undefined)).toEqual([]);
    expect(
      memberRowsOf(buildFocusCard(goCand(31), { resolve: GO.resolve })),
    ).toEqual([]);
  });
});

describe("variable / package cards", () => {
  it("p *Program: parameter card with declared type chip, 'parameter of', and a compact preview of the type", () => {
    const card = buildFocusCard(goCand(27), {
      currentFileId: "0026_tty",
      enclosingName: "restoreInput",
      resolve: GO.resolve,
    }) as VariableCard;
    expect(card.card).toBe("variable");
    expect(card.kindLabel).toBe("parameter");
    expect(card.declaredType?.text).toBe("*Program");
    expect(card.declaredTypeDrillKey).toBe("type");
    expect(card.declaredAt).toBe("declared at line 41");
    expect(card.parameterOf).toBe("restoreInput");
    expect(card.preview?.typeName).toBe("Program");
    expect(card.preview?.members.map((m) => m.name)).toEqual([
      "Kill",
      "Printf",
      "Println",
      "Quit",
      "ReleaseTerminal",
    ]);
    expect(card.preview?.total).toBe(75);
    expect(card.drillables[0]).toMatchObject({
      key: "type",
      symbol: 9,
      label: "*Program",
    });
    // a field defined in another corpus file
    const field = buildFocusCard(goCand(29), {
      currentFileId: "0026_tty",
      resolve: GO.resolve,
    }) as VariableCard;
    expect(field.kindLabel).toBe("field");
    expect(field.declaredAt).toBe("declared in tea.go:526");
    expect(field.declaredType?.text).toBe("*term.State");
    // python local `client` → Client preview
    const client = buildFocusCard(API.resolve(51)!, {
      currentFileId: "0005_api",
      resolve: API.resolve,
    }) as VariableCard;
    expect(client.declaredType?.text).toBe("Client");
    expect(client.preview?.members.map((m) => m.name)).toEqual([
      "close",
      "delete",
      "get",
      "head",
      "options",
    ]);
  });

  it("package card: path, origin, version, alias, counts from the symbol table", () => {
    const counts = (
      pkg: string,
    ): { functions: number; types: number } | undefined => {
      let functions = 0;
      let types = 0;
      let any = false;
      for (const s of GO.symbols) {
        if (s.def.pkg !== pkg || s.kind === "package") continue;
        any = true;
        if (s.exported !== true) continue;
        if (s.kind === "function" || s.kind === "method") {
          functions++;
        } else if (
          ["type", "struct", "interface", "class", "enum"].includes(s.kind)
        ) {
          types++;
        }
      }
      return any ? { functions, types } : undefined;
    };
    const term = buildFocusCard(goCand(6), {
      elementText: "term",
      resolve: GO.resolve,
      packageCounts: counts,
    }) as PackageCard;
    expect(term.card).toBe("package");
    expect(term.path).toBe("github.com/charmbracelet/x/term");
    expect(term.version).toBe("v0.2.2");
    expect(term.alias).toBeUndefined();
    expect(term.counts).toEqual({ functions: 3, types: 2 }); // Restore, GetSize, File.Fd · State, File
    const uv = buildFocusCard(goCand(4), {
      elementText: "uv",
      resolve: GO.resolve,
      packageCounts: counts,
    }) as PackageCard;
    expect(uv.alias).toBe("uv");
    expect(uv.origin.label).toBe(
      "external · github.com/charmbracelet/ultraviolet@v0.0.0-20260525132238-948f4557a654",
    );
  });

  it("v3 §1.1: the sidecar's own alias binding reaches EVERY card kind", () => {
    // `import okio.Socket as OkioSocket`: the record keeps the real name, the
    // card carries the name this file writes it under.
    const program = buildFocusCard(goCand(byName(GO, "Program", "struct")), {
      resolve: GO.resolve,
      alias: "Prg",
    });
    expect(program.card).toBe("type");
    expect(program.name).toBe("Program");
    expect(program.alias).toBe("Prg");

    // an alias equal to the symbol's own name is not an alias
    expect(
      buildFocusCard(goCand(byName(GO, "Program", "struct")), {
        resolve: GO.resolve,
        alias: "Program",
      }).alias,
    ).toBeUndefined();

    // and it WINS over the "text as typed" heuristic on a package card
    const pkg = buildFocusCard(goCand(4), {
      elementText: "uv",
      alias: "ultraviolet",
      resolve: GO.resolve,
    }) as PackageCard;
    expect(pkg.alias).toBe("ultraviolet");
  });
});

describe("line facts", () => {
  it("is a deterministic one-liner from the roles", () => {
    const el = (i: number, text: string, role: string, cand?: Candidate) => ({
      element: {
        index: i,
        segmentIndex: i,
        text,
        tokenType: "plain" as const,
        role: role as never,
      },
      candidates: cand === undefined ? [] : [cand],
      state: "ready" as const,
    });
    const ctx = {
      elements: [
        el(0, "err", "definition", goCand(30)),
        el(1, "Restore", "call", goCand(31)),
        el(2, "ttyInput", "field", goCand(28)),
        el(3, "Fd", "call", goCand(32)),
        el(4, "previousTtyInputState", "field", goCand(29)),
        el(5, "nil", "identifier", goCand(13)),
      ],
    } as unknown as LineContext;
    expect(lineFacts(ctx)).toBe(
      "calls term.Restore (external), File.Fd (external) · reads 2 fields · declares err",
    );
    expect(
      lineFacts({
        elements: [el(0, "x", "keyword")],
      } as unknown as LineContext),
    ).toBe("");
  });
});
