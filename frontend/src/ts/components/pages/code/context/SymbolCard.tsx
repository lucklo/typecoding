// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement, Show, createMemo } from "solid-js";

import { CodeIntelDef } from "@monkeytype/schemas/codebases";
import { Candidate, LineElement } from "../../../../test/code/context/types";
import { cn } from "../../../../utils/cn";
import { Fa } from "../../../common/Fa";
import { SignatureCode } from "./SignatureCode";

/** "declared in this file, line 7" / "package fmt (stdlib)" / "external module x@v". */
export function describeDef(
  def: CodeIntelDef,
  currentFileId: string | undefined,
): string {
  if (def.where === "corpus") {
    const line = def.line === undefined ? "" : `, line ${def.line}`;
    if (def.fileId !== undefined && def.fileId === currentFileId) {
      return `declared in this file${line}`;
    }
    return `declared in ${def.path}${line}`;
  }
  if (def.where === "stdlib") {
    const pkg = def.pkg ?? def.path;
    const v = def.version === undefined ? "" : ` · ${def.version}`;
    return `package ${pkg} (stdlib${v})`;
  }
  const pkg = def.pkg ?? def.path;
  const v = def.version === undefined ? "" : `@${def.version}`;
  return `external module ${pkg}${v}`;
}

/**
 * One candidate from the sidecar: kind badge · qualified name · signature ·
 * doc (first paragraph; Alt+D expands) · where it is defined (link when the
 * sidecar has a url) · tier badge ("exact" = precise indexer, "fallback" =
 * tree-sitter name resolution, with its confidence).
 */
export function SymbolCard(props: {
  candidate: Candidate;
  element: LineElement;
  currentFileId?: string;
  docExpanded: boolean;
}): JSXElement {
  const firstParagraph = createMemo(() => {
    const doc = props.candidate.doc;
    if (doc === undefined) return undefined;
    const idx = doc.indexOf("\n\n");
    return idx < 0 ? doc : doc.slice(0, idx);
  });
  const hasMore = (): boolean =>
    props.candidate.doc !== undefined &&
    firstParagraph() !== props.candidate.doc;
  const tierLabel = (): string =>
    props.candidate.tier === "precise" ? "exact" : "fallback";
  const isDefinition = (): boolean => props.element.role === "definition";

  return (
    <div class="grid min-w-0 gap-1.5 rounded-lg bg-bg p-3" data-symbol-card>
      <div class="flex min-w-0 items-center gap-2">
        <span class="rounded bg-sub-alt px-1.5 py-0.5 font-mono text-[0.7rem] text-text/80">
          {props.candidate.kind}
        </span>
        <span class="truncate font-mono text-sm font-medium text-main">
          {props.candidate.qualifiedName ?? props.candidate.name}
        </span>
        <span
          class={cn(
            "ml-auto shrink-0 rounded px-1.5 py-0.5 text-[0.65rem]",
            props.candidate.tier === "precise"
              ? "bg-sub-alt text-text/80"
              : "bg-sub-alt text-error",
          )}
          title={
            props.candidate.tier === "precise"
              ? "resolved by a precise indexer with dependencies installed"
              : `build-time tree-sitter name resolution (confidence ${props.candidate.confidence.toFixed(2)})`
          }
          data-tier={props.candidate.tier}
        >
          {tierLabel()}
          <Show when={props.candidate.tier !== "precise"}>
            {` ${Math.round(props.candidate.confidence * 100)}%`}
          </Show>
        </span>
      </div>
      <Show when={isDefinition()}>
        <div class="text-xs text-text/70">
          you are typing the definition of{" "}
          <code class="font-mono text-code-plain">{props.candidate.name}</code>
        </div>
      </Show>
      <SignatureCode text={props.candidate.signature} />
      <Show when={props.candidate.doc}>
        <p
          class="text-xs leading-relaxed whitespace-pre-line text-text/80"
          data-doc-expanded={props.docExpanded ? "true" : "false"}
        >
          {props.docExpanded ? props.candidate.doc : firstParagraph()}
          <Show when={!props.docExpanded && hasMore()}>
            <span class="text-text/50"> … (alt + d)</span>
          </Show>
        </p>
      </Show>
      <div class="flex min-w-0 items-center gap-1.5 text-[0.7rem] text-text/60">
        <Fa
          icon={props.candidate.def.where === "corpus" ? "fa-file-code" : "fa-cube"}
          fixedWidth
        />
        <Show
          when={props.candidate.url}
          fallback={
            <span class="truncate">
              {describeDef(props.candidate.def, props.currentFileId)}
            </span>
          }
        >
          {(url) => (
            <a
              href={url()}
              target="_blank"
              rel="noreferrer noopener"
              tabIndex={-1}
              class="truncate text-text/70 underline decoration-dotted hover:text-main"
              onMouseDown={(e) => e.preventDefault()}
            >
              {describeDef(props.candidate.def, props.currentFileId)}
            </a>
          )}
        </Show>
      </div>
    </div>
  );
}
