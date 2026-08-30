// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Minimal protobuf wire decoder for a SCIP `Index` (sourcegraph/scip
 * scip.proto v0.9.0), producing the same normalised shape the generic
 * importer (`../../scip.ts`) reads from `scip print --json`. Having this
 * in-process removes the Go-built `scip` CLI from the Rust toolchain
 * requirements (one fewer binary to pin per OS) and skips a 45 MB JSON
 * round-trip. Only the fields the importer uses are decoded; unknown fields
 * are skipped per the wire type, so newer indexes still parse.
 *
 * Field numbers (scip.proto):
 *   Index            { metadata=1, documents=2, external_symbols=3 }
 *   Metadata         { version=1, tool_info=2, project_root=3, text_document_encoding=4 }
 *   ToolInfo         { name=1, version=2, arguments=3 }
 *   Document         { relative_path=1, occurrences=2, symbols=3, language=4, text=5, position_encoding=6 }
 *   Occurrence       { range=1 (packed int32), symbol=2, symbol_roles=3, override_documentation=4,
 *                      syntax_kind=5, diagnostics=6, enclosing_range=7 (packed int32) }
 *   SymbolInformation{ symbol=1, documentation=3, relationships=4, kind=5, display_name=6,
 *                      signature_documentation=7 (Document), enclosing_symbol=8 }
 *   Relationship     { symbol=1, is_reference=2, is_implementation=3, is_type_definition=4, is_definition=5 }
 */
import type {
  ScipDocument,
  ScipOccurrence,
  ScipPrintIndex,
  ScipSymbolInformation,
} from "../../scip";

type Field = { num: number; wire: number; value: number | Uint8Array };

function readVarint(buf: Uint8Array, pos: number): [number, number] {
  let result = 0;
  let shift = 0;
  let p = pos;
  // values here (ranges, enums, roles) fit in 53 bits; larger ones are
  // truncated deliberately rather than thrown on (they are never used)
  for (;;) {
    const b = buf[p];
    if (b === undefined) {
      throw new Error("scip-proto: truncated varint");
    }
    p++;
    if (shift < 53) {
      result += (b & 0x7f) * 2 ** shift;
    }
    shift += 7;
    if ((b & 0x80) === 0) {
      break;
    }
  }
  return [result, p];
}

/** Iterate the fields of one message. */
function* fields(buf: Uint8Array): Generator<Field> {
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    const num = Math.floor(tag / 8);
    const wire = tag % 8;
    pos = p1;
    switch (wire) {
      case 0: {
        const [v, p2] = readVarint(buf, pos);
        pos = p2;
        yield { num, wire, value: v };
        break;
      }
      case 1:
        yield { num, wire, value: buf.subarray(pos, pos + 8) };
        pos += 8;
        break;
      case 2: {
        const [len, p2] = readVarint(buf, pos);
        yield { num, wire, value: buf.subarray(p2, p2 + len) };
        pos = p2 + len;
        break;
      }
      case 5:
        yield { num, wire, value: buf.subarray(pos, pos + 4) };
        pos += 4;
        break;
      default:
        throw new Error(`scip-proto: unsupported wire type ${wire}`);
    }
  }
}

const utf8 = new TextDecoder("utf-8");
const str = (f: Field): string =>
  typeof f.value === "number" ? String(f.value) : utf8.decode(f.value);
const num = (f: Field): number =>
  typeof f.value === "number" ? f.value : 0;
const bytes = (f: Field): Uint8Array =>
  typeof f.value === "number" ? new Uint8Array() : f.value;

/** `repeated int32` — packed (one length-delimited field) or not. */
function packedInts(f: Field, into: number[]): void {
  if (typeof f.value === "number") {
    into.push(f.value);
    return;
  }
  let pos = 0;
  const b = f.value;
  while (pos < b.length) {
    const [v, p] = readVarint(b, pos);
    into.push(v);
    pos = p;
  }
}

function decodeRelationship(buf: Uint8Array): {
  symbol: string;
  isImplementation?: boolean;
} {
  let symbol = "";
  let isImplementation: boolean | undefined;
  for (const f of fields(buf)) {
    if (f.num === 1) {
      symbol = str(f);
    } else if (f.num === 3) {
      isImplementation = num(f) !== 0;
    }
  }
  return { symbol, ...(isImplementation === true ? { isImplementation } : {}) };
}

/** `signature_documentation` is a Document carrying language + text. */
function decodeSignatureDoc(buf: Uint8Array): { language?: string; text?: string } {
  const out: { language?: string; text?: string } = {};
  for (const f of fields(buf)) {
    if (f.num === 4) {
      out.language = str(f);
    } else if (f.num === 5) {
      out.text = str(f);
    }
  }
  return out;
}

export function decodeSymbolInformation(buf: Uint8Array): ScipSymbolInformation {
  const out: ScipSymbolInformation = { symbol: "" };
  const docs: string[] = [];
  const rels: { symbol: string; isImplementation?: boolean }[] = [];
  for (const f of fields(buf)) {
    switch (f.num) {
      case 1:
        out.symbol = str(f);
        break;
      case 3:
        docs.push(str(f));
        break;
      case 4:
        rels.push(decodeRelationship(bytes(f)));
        break;
      case 5:
        out.kind = num(f);
        break;
      case 6:
        out.displayName = str(f);
        break;
      case 7:
        out.signatureDocumentation = decodeSignatureDoc(bytes(f));
        break;
      case 8:
        out.enclosingSymbol = str(f);
        break;
      default:
        break;
    }
  }
  if (docs.length > 0) {
    out.documentation = docs;
  }
  if (rels.length > 0) {
    out.relationships = rels.filter((r) => r.symbol !== "");
  }
  return out;
}

export function decodeOccurrence(buf: Uint8Array): ScipOccurrence {
  const out: ScipOccurrence = { range: [], symbol: "" };
  for (const f of fields(buf)) {
    switch (f.num) {
      case 1:
        packedInts(f, out.range);
        break;
      case 2:
        out.symbol = str(f);
        break;
      case 3:
        out.symbolRoles = num(f);
        break;
      case 7: {
        const er: number[] = out.enclosingRange ?? [];
        packedInts(f, er);
        out.enclosingRange = er;
        break;
      }
      default:
        break;
    }
  }
  return out;
}

export function decodeDocument(buf: Uint8Array): ScipDocument {
  const out: ScipDocument = { relativePath: "" };
  const occurrences: ScipOccurrence[] = [];
  const symbols: ScipSymbolInformation[] = [];
  for (const f of fields(buf)) {
    switch (f.num) {
      case 1:
        out.relativePath = str(f);
        break;
      case 2:
        occurrences.push(decodeOccurrence(bytes(f)));
        break;
      case 3:
        symbols.push(decodeSymbolInformation(bytes(f)));
        break;
      case 4:
        out.language = str(f);
        break;
      case 6:
        out.positionEncoding = num(f);
        break;
      default:
        break;
    }
  }
  if (occurrences.length > 0) {
    out.occurrences = occurrences;
  }
  if (symbols.length > 0) {
    out.symbols = symbols;
  }
  return out;
}

function decodeMetadata(buf: Uint8Array): NonNullable<ScipPrintIndex["metadata"]> {
  const out: NonNullable<ScipPrintIndex["metadata"]> = {};
  for (const f of fields(buf)) {
    if (f.num === 2) {
      const ti: { name?: string; version?: string } = {};
      for (const g of fields(bytes(f))) {
        if (g.num === 1) {
          ti.name = str(g);
        } else if (g.num === 2) {
          ti.version = str(g);
        }
      }
      out.toolInfo = ti;
    } else if (f.num === 3) {
      out.projectRoot = str(f);
    }
  }
  return out;
}

/** Decode a whole `index.scip` buffer into the importer's normalised shape. */
export function decodeScipIndex(buf: Uint8Array): ScipPrintIndex {
  const out: ScipPrintIndex = {};
  const documents: ScipDocument[] = [];
  const external: ScipSymbolInformation[] = [];
  for (const f of fields(buf)) {
    switch (f.num) {
      case 1:
        out.metadata = decodeMetadata(bytes(f));
        break;
      case 2:
        documents.push(decodeDocument(bytes(f)));
        break;
      case 3:
        external.push(decodeSymbolInformation(bytes(f)));
        break;
      default:
        break;
    }
  }
  out.documents = documents;
  if (external.length > 0) {
    out.externalSymbols = external;
  }
  return out;
}
