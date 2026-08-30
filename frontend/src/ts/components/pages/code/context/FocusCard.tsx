// SPDX-License-Identifier: AGPL-3.0-only
import { For, JSXElement, Match, Show, Switch } from "solid-js";

import {
  FocusCard,
  FunctionCard,
  MemberRow,
  PackageCard,
  ParamRow,
  TypeCard,
  VariableCard,
} from "../../../../test/code/context/cards";
import { cn } from "../../../../utils/cn";
import { Fa } from "../../../common/Fa";
import { OriginBand } from "./OriginBand";
import { SignatureCode } from "./SignatureCode";
import { TypeChipView } from "./TypeChipView";

type Handlers = {
  /** the in-card keyboard selection (drillable key) */
  selectedKey: string | undefined;
  onOpen: (key: string) => void;
  onOpenSymbol: (symbol: number, label: string) => void;
  docExpanded: boolean;
  /** the element is the definition being typed */
  isDefinition: boolean;
  /** member-row expansion (panel-local set keyed by `MemberRow.key`) */
  isExpanded: (key: string) => boolean;
  onToggleMember: (key: string) => void;
  onSetExpanded: (keys: string[], on: boolean) => void;
};

/** Every interactive element in the panel: never steal the trainer's focus. */
const keepFocus = (e: MouseEvent): void => e.preventDefault();
/** Counters the legacy SCSS `button` rule (0.5em padding, sub-alt background,
 *  inverted hover) so a text/glyph button looks like the text around it. */
const PLAIN_BUTTON = "cursor-pointer bg-transparent p-0 hover:bg-transparent";

function Header(props: {
  card: FocusCard;
  badge: string;
  badgeClass?: string;
}): JSXElement {
  return (
    <div class="flex min-w-0 items-center gap-2">
      <span
        class={cn(
          "rounded bg-sub-alt px-1.5 py-0.5 font-mono text-[0.7rem] text-text/80",
          props.badgeClass,
        )}
        data-card-badge
      >
        {props.badge}
      </span>
      <span
        class="truncate font-mono text-sm font-medium text-main"
        data-card-name
      >
        {props.card.qualifiedName ?? props.card.name}
      </span>
      <Show when={props.card.candidate.exported === true}>
        <span
          class="shrink-0 text-[0.6rem] text-text/50"
          title="exported / public"
        >
          exported
        </span>
      </Show>
    </div>
  );
}

function Doc(props: { card: FocusCard; expanded: boolean }): JSXElement {
  return (
    <Show when={props.card.doc}>
      <p
        class="min-w-0 text-xs leading-relaxed break-words whitespace-pre-line text-text/80 [overflow-wrap:anywhere]"
        data-doc-expanded={props.expanded ? "true" : "false"}
      >
        {props.expanded ? props.card.doc : props.card.docFirst}
        <Show when={!props.expanded && props.card.hasMoreDoc}>
          <span class="text-text/50"> … (alt + d)</span>
        </Show>
      </p>
    </Show>
  );
}

function Chip(props: {
  chip: NonNullable<ParamRow["type"]>;
  drillKey?: string;
  h: Handlers;
}): JSXElement {
  return (
    <TypeChipView
      chip={props.chip}
      drillKey={props.drillKey}
      selected={
        props.drillKey !== undefined && props.drillKey === props.h.selectedKey
      }
      onOpen={props.h.onOpen}
      onOpenSymbol={props.h.onOpenSymbol}
    />
  );
}

/** One parameter / return row of the signature table. `nested` = a row of
 *  a member's detail block: its `drillKey` is not in the card's drillables,
 *  so the chip must open by symbol (mouse) rather than by key. */
function ParamRowView(props: {
  row: ParamRow;
  index: number;
  h: Handlers;
  kind: "param" | "return";
  nested?: boolean;
}): JSXElement {
  return (
    <Show
      when={props.row.marker === undefined}
      fallback={<MarkerRow marker={props.row.marker ?? "*"} />}
    >
      <ParamRowBody
        row={props.row}
        index={props.index}
        h={props.h}
        kind={props.kind}
        nested={props.nested === true}
      />
    </Show>
  );
}

/** Python's bare `*` / `/` separator (not a parameter). */
function MarkerRow(props: { marker: "*" | "/" }): JSXElement {
  return (
    <div
      class="grid min-w-0 grid-cols-[minmax(4rem,auto)_minmax(0,1fr)] items-baseline gap-x-2 py-0.5"
      data-param-row={props.marker}
      data-row-kind="marker"
    >
      <span class="font-mono text-[0.8rem] text-code-operator">
        {props.marker}
      </span>
      <span class="text-[0.7rem] text-text/50">
        {props.marker === "*"
          ? "keyword-only from here"
          : "positional-only up to here"}
      </span>
    </div>
  );
}

function ParamRowBody(props: {
  row: ParamRow;
  index: number;
  h: Handlers;
  kind: "param" | "return";
  nested: boolean;
}): JSXElement {
  const drillKey = (): string | undefined =>
    props.nested ? undefined : props.row.drillKey;
  return (
    <div
      class="grid min-w-0 grid-cols-[minmax(4rem,auto)_minmax(0,1fr)] items-baseline gap-x-2 gap-y-0.5 py-0.5"
      data-param-row={props.row.name ?? props.index}
      data-row-kind={props.kind}
    >
      <span class="truncate font-mono text-[0.8rem] text-code-variable">
        <Show
          when={props.row.name}
          fallback={<span class="text-text/40">#{props.index}</span>}
        >
          {(n) => (
            <>
              {n()}
              <Show
                when={props.row.optional && props.row.default === undefined}
              >
                <span class="text-text/50">?</span>
              </Show>
            </>
          )}
        </Show>
      </span>
      <span class="flex min-w-0 flex-wrap items-center gap-1.5">
        <Show when={props.row.variadic}>
          <span
            class="font-mono text-[0.75rem] text-code-operator"
            title="variadic"
          >
            …
          </span>
        </Show>
        <Show
          when={props.row.type}
          fallback={<span class="text-[0.7rem] text-text/50">no type</span>}
        >
          {(t) => <Chip chip={t()} drillKey={drillKey()} h={props.h} />}
        </Show>
        <Show when={props.row.default}>
          {(d) => (
            <span class="font-mono text-[0.72rem] text-text/70">
              = <span class="text-code-constant">{d()}</span>
            </span>
          )}
        </Show>
      </span>
      <Show when={props.row.doc}>
        {(d) => (
          <span class="col-span-2 pl-2 text-[0.72rem] leading-snug text-text/70">
            {d()}
          </span>
        )}
      </Show>
    </div>
  );
}

function FunctionCardView(props: {
  card: FunctionCard;
  h: Handlers;
}): JSXElement {
  return (
    <>
      <Header card={props.card} badge={props.card.candidate.kind} />
      <OriginBand
        origin={props.card.origin}
        tier={props.card.candidate.tier}
        confidence={props.card.candidate.confidence}
      />
      <Show when={props.h.isDefinition}>
        <div class="text-xs text-text/70">
          you are typing the definition of{" "}
          <code class="font-mono text-code-plain">{props.card.name}</code>
        </div>
      </Show>
      <Show
        when={props.card.structured}
        fallback={<SignatureCode text={props.card.signature} />}
      >
        <div class="grid min-w-0 gap-1" data-signature-table>
          <div class="flex flex-wrap items-center gap-1.5 text-[0.72rem] text-text/70">
            <Show when={props.card.modifiers.length > 0}>
              <span class="font-mono text-code-keyword">
                {props.card.modifiers.join(" ")}
              </span>
            </Show>
            <Show when={props.card.keyword}>
              {(k) => <span class="font-mono text-code-keyword">{k()}</span>}
            </Show>
            <span class="font-mono text-code-function">{props.card.name}</span>
            <Show when={props.card.typeParams.length > 0}>
              <span class="font-mono text-code-type">
                [{props.card.typeParams.join(", ")}]
              </span>
            </Show>
          </div>
          <Show when={props.card.receiver}>
            {(r) => (
              <div
                class="flex min-w-0 flex-wrap items-center gap-1.5 text-[0.72rem] text-text/70"
                data-receiver-row
              >
                <span>method of</span>
                <Show when={r().type}>
                  {(t) => (
                    <Chip chip={t()} drillKey={r().drillKey} h={props.h} />
                  )}
                </Show>
                <Show when={r().name}>
                  {(n) => (
                    <span class="font-mono text-code-variable">{n()}</span>
                  )}
                </Show>
              </div>
            )}
          </Show>
          <div class="rounded bg-sub-alt/40 px-2 py-1">
            <div class="text-[0.65rem] tracking-wide text-text/50 uppercase">
              parameters
              <Show when={props.card.params.length === 0}>
                <span class="normal-case"> — none</span>
              </Show>
            </div>
            <For each={props.card.params}>
              {(row, i) => (
                <ParamRowView row={row} index={i()} h={props.h} kind="param" />
              )}
            </For>
          </div>
          <div class="rounded bg-sub-alt/40 px-2 py-1">
            <div class="text-[0.65rem] tracking-wide text-text/50 uppercase">
              returns
              <Show when={props.card.returns.length === 0}>
                <span class="normal-case"> — nothing</span>
              </Show>
            </div>
            <For each={props.card.returns}>
              {(row, i) => (
                <ParamRowView row={row} index={i()} h={props.h} kind="return" />
              )}
            </For>
          </div>
        </div>
      </Show>
      <Show when={!props.card.structured}>
        <div class="text-[0.7rem] text-text/50">
          no structured signature in the sidecar — showing the indexer&apos;s
          one-liner
        </div>
      </Show>
      <Doc card={props.card} expanded={props.h.docExpanded} />
    </>
  );
}

/** The expanded detail of a member row: full doc, then (for `sig` rows) the
 *  receiver and a compact parameters / returns table, then "open <name> ↗"
 *  when the member has its own symbol. Clicks inside never toggle the row. */
function MemberDetail(props: { row: MemberRow; h: Handlers }): JSXElement {
  return (
    <div
      class="col-[2/-1] grid min-w-0 gap-1 pb-0.5 pl-1"
      data-member-detail
      onClick={(e) => e.stopPropagation()}
    >
      <Show when={props.row.doc}>
        {(d) => (
          <p class="min-w-0 text-[0.72rem] leading-snug break-words whitespace-pre-line text-text/75 [overflow-wrap:anywhere]">
            {d()}
          </p>
        )}
      </Show>
      <Show when={props.row.sig}>
        <Show when={props.row.receiver}>
          {(r) => (
            <div
              class="flex min-w-0 flex-wrap items-center gap-1.5 text-[0.7rem] text-text/70"
              data-receiver-row
            >
              <span>method of</span>
              <Show when={r().type}>
                {(t) => <Chip chip={t()} h={props.h} />}
              </Show>
              <Show when={r().name}>
                {(n) => <span class="font-mono text-code-variable">{n()}</span>}
              </Show>
            </div>
          )}
        </Show>
        <div class="rounded bg-sub-alt/40 px-1.5 py-0.5">
          <div class="text-[0.6rem] tracking-wide text-text/50 uppercase">
            parameters
            <Show when={props.row.params.length === 0}>
              <span class="normal-case"> — none</span>
            </Show>
          </div>
          <For each={props.row.params}>
            {(row, i) => (
              <ParamRowView row={row} index={i()} h={props.h} kind="param" nested />
            )}
          </For>
        </div>
        <div class="rounded bg-sub-alt/40 px-1.5 py-0.5">
          <div class="text-[0.6rem] tracking-wide text-text/50 uppercase">
            returns
            <Show when={props.row.returns.length === 0}>
              <span class="normal-case"> — nothing</span>
            </Show>
          </div>
          <For each={props.row.returns}>
            {(row, i) => (
              <ParamRowView row={row} index={i()} h={props.h} kind="return" nested />
            )}
          </For>
        </div>
      </Show>
      <Show when={props.row.symbol !== undefined && props.row.drillKey}>
        {(k) => (
          <div>
            <button
              type="button"
              tabIndex={-1}
              class={cn(PLAIN_BUTTON, "text-[0.7rem] text-main hover:text-main hover:underline")}
              data-member-open
              title="open (alt + enter)"
              onMouseDown={keepFocus}
              onClick={(e) => {
                e.stopPropagation();
                props.h.onOpen(k());
              }}
            >
              open {props.row.name} ↗
            </button>
          </div>
        )}
      </Show>
    </div>
  );
}

/** A member row: chevron cell · name · type chip / signature · one truncated
 *  doc line — or, when expanded, the detail block in place of the doc line.
 *  Row click: expandable → toggle; else drillable → open; else nothing. */
function MemberRowView(props: { row: MemberRow; h: Handlers }): JSXElement {
  const selected = (): boolean =>
    props.row.drillKey !== undefined &&
    props.row.drillKey === props.h.selectedKey;
  const drillable = (): boolean => props.row.drillKey !== undefined;
  const expanded = (): boolean =>
    props.row.expandable && props.h.isExpanded(props.row.key);
  return (
    <div
      class={cn(
        "grid min-w-0 grid-cols-[auto_minmax(0,auto)_minmax(0,1fr)] items-baseline gap-x-2 rounded px-1 py-0.5",
        selected() && "ring-1 ring-main",
        (props.row.expandable || drillable()) &&
          "cursor-pointer hover:bg-sub-alt/60",
      )}
      data-member-row={props.row.name}
      data-member-key={props.row.key}
      data-member-kind={props.row.kind}
      data-drill-key={props.row.drillKey}
      data-selected={selected() ? "true" : "false"}
      data-expanded={expanded() ? "true" : "false"}
      onMouseDown={keepFocus}
      onClick={() => {
        if (props.row.expandable) {
          props.h.onToggleMember(props.row.key);
        } else if (props.row.drillKey !== undefined) {
          props.h.onOpen(props.row.drillKey);
        }
      }}
    >
      <Show
        when={props.row.expandable}
        fallback={<span class="inline-block w-3" aria-hidden="true"></span>}
      >
        {/* baseline-aligned (the row grid's items-baseline), not self-center:
            a tall summary (a wrapped signature) would otherwise float the
            chevron far below the name it toggles */}
        <button
          type="button"
          tabIndex={-1}
          class={cn(PLAIN_BUTTON, "flex w-3 justify-center text-[0.55rem] text-text/50 hover:text-text")}
          aria-expanded={expanded()}
          data-member-toggle
          title={expanded() ? "collapse" : "expand"}
          onMouseDown={keepFocus}
          onClick={(e) => {
            e.stopPropagation();
            props.h.onToggleMember(props.row.key);
          }}
        >
          <Fa icon={expanded() ? "fa-chevron-down" : "fa-chevron-right"} />
        </button>
      </Show>
      <span class="flex min-w-0 items-center gap-1 font-mono text-[0.8rem]">
        <span
          class={cn(
            props.row.kind === "method" || props.row.kind === "constructor"
              ? "text-code-function"
              : "text-code-variable",
            "truncate",
          )}
        >
          {props.row.name}
        </span>
        <Show when={props.row.static}>
          <span class="text-[0.6rem] text-text/50">static</span>
        </Show>
        <Show when={props.row.drillKey}>
          {(k) => (
            <button
              type="button"
              tabIndex={-1}
              class={cn(PLAIN_BUTTON, "text-[0.6rem] text-text/40 hover:text-text")}
              data-member-open
              title={`open ${props.row.name} (alt + enter)`}
              onMouseDown={keepFocus}
              onClick={(e) => {
                e.stopPropagation();
                props.h.onOpen(k());
              }}
            >
              ↗
            </button>
          )}
        </Show>
      </span>
      <span class="flex min-w-0 flex-wrap items-center gap-1.5">
        <Show when={props.row.type}>
          {(t) => (
            <TypeChipView
              chip={t()}
              drillKey={
                props.row.symbol === undefined ? props.row.drillKey : undefined
              }
              selected={false}
              onOpen={props.h.onOpen}
              onOpenSymbol={props.h.onOpenSymbol}
            />
          )}
        </Show>
        <Show when={props.row.sigText}>
          {(s) => (
            // an expandable row carries the full parameter table in its
            // detail block, so the summary keeps to ONE truncated line (the
            // whole signature on hover); a row with nothing to expand shows
            // it all, wrapped
            <span
              class={cn(
                "font-mono text-[0.75rem] text-code-plain",
                props.row.expandable ? "min-w-0 truncate" : "break-all",
              )}
              title={props.row.expandable ? s() : undefined}
              data-member-sig
            >
              {s()}
            </span>
          )}
        </Show>
      </span>
      <Show
        when={expanded()}
        fallback={
          <Show when={props.row.doc}>
            {(d) => (
              <span class="col-[2/-1] truncate pl-1 text-[0.7rem] text-text/60">
                {d()}
              </span>
            )}
          </Show>
        }
      >
        <MemberDetail row={props.row} h={props.h} />
      </Show>
    </div>
  );
}

/** One member group of the type card with its `fields (12)` header and, when
 *  any row is expandable, a right-aligned `expand all` / `collapse all`. */
function MemberGroupView(props: {
  group: TypeCard["groups"][number];
  h: Handlers;
}): JSXElement {
  const expandableKeys = (): string[] =>
    props.group.members.filter((m) => m.expandable).map((m) => m.key);
  const allOpen = (): boolean =>
    expandableKeys().every((k) => props.h.isExpanded(k));
  return (
    <div class="rounded bg-sub-alt/40 px-1 py-1" data-member-group={props.group.kind}>
      <div class="flex items-center gap-2 px-1 text-[0.65rem] tracking-wide text-text/50 uppercase">
        <span>
          {props.group.label}{" "}
          <span class="normal-case">({props.group.members.length})</span>
        </span>
        <Show when={expandableKeys().length > 0}>
          <button
            type="button"
            tabIndex={-1}
            class={cn(PLAIN_BUTTON, "ml-auto text-[0.65rem] tracking-normal normal-case text-text/50 hover:text-text")}
            data-group-toggle={props.group.kind}
            data-expanded={allOpen() ? "true" : "false"}
            title={allOpen() ? "collapse every member" : "expand every member"}
            onMouseDown={keepFocus}
            onClick={(e) => {
              e.stopPropagation();
              props.h.onSetExpanded(expandableKeys(), !allOpen());
            }}
          >
            {allOpen() ? "collapse all" : "expand all"}
          </button>
        </Show>
      </div>
      <For each={props.group.members}>
        {(m) => <MemberRowView row={m} h={props.h} />}
      </For>
    </div>
  );
}

function TypeCardView(props: { card: TypeCard; h: Handlers }): JSXElement {
  return (
    <>
      <Header
        card={props.card}
        badge={props.card.shape ?? props.card.candidate.kind}
      />
      <OriginBand
        origin={props.card.origin}
        tier={props.card.candidate.tier}
        confidence={props.card.candidate.confidence}
      />
      <Show when={props.card.typeParams.length > 0}>
        <div class="text-[0.72rem] text-text/70">
          type params{" "}
          <span class="font-mono text-code-type">
            [{props.card.typeParams.join(", ")}]
          </span>
        </div>
      </Show>
      <Show when={props.card.underlying}>
        {(u) => (
          <div
            class="flex min-w-0 flex-wrap items-center gap-1.5 text-[0.72rem] text-text/70"
            data-type-row="underlying"
          >
            <span>underlying</span>
            <Chip
              chip={u()}
              drillKey={props.card.headerDrillKeys.find(
                (k) => k === "underlying",
              )}
              h={props.h}
            />
          </div>
        )}
      </Show>
      <Show when={props.card.extends.length > 0}>
        <div
          class="flex min-w-0 flex-wrap items-center gap-1.5 text-[0.72rem] text-text/70"
          data-type-row="extends"
        >
          <span>
            {props.card.shape === "interface" || props.card.shape === "struct"
              ? "embeds"
              : "extends"}
          </span>
          <For each={props.card.extends}>
            {(chip, i) => (
              <Chip
                chip={chip}
                drillKey={chip.symbol === undefined ? undefined : `ext${i()}`}
                h={props.h}
              />
            )}
          </For>
        </div>
      </Show>
      <Show when={props.card.implements.length > 0}>
        <div
          class="flex min-w-0 flex-wrap items-center gap-1.5 text-[0.72rem] text-text/70"
          data-type-row="implements"
        >
          <span>implements</span>
          <For each={props.card.implements}>
            {(chip, i) => (
              <Chip
                chip={chip}
                drillKey={chip.symbol === undefined ? undefined : `impl${i()}`}
                h={props.h}
              />
            )}
          </For>
        </div>
      </Show>
      <Doc card={props.card} expanded={props.h.docExpanded} />
      <Show
        when={props.card.structured}
        fallback={<SignatureCode text={props.card.signature} />}
      >
        <div class="grid min-w-0 gap-1.5" data-members>
          <Show when={props.card.groups.length === 0}>
            <div class="text-[0.7rem] text-text/50">no members</div>
          </Show>
          <For each={props.card.groups}>
            {(g) => <MemberGroupView group={g} h={props.h} />}
          </For>
          <Show when={props.card.hasMoreMembers}>
            <div class="text-[0.7rem] text-text/60" data-members-more>
              {props.card.total - props.card.shown} more
              <Show when={props.card.shown < props.card.carried}>
                {" "}
                (alt + d)
              </Show>
              <Show when={props.card.shown >= props.card.carried}>
                {" "}
                in the source (the sidecar carries {props.card.carried})
              </Show>
            </div>
          </Show>
        </div>
      </Show>
      <Show when={!props.card.structured}>
        <div class="text-[0.7rem] text-text/50">
          no shape data in the sidecar — showing the indexer&apos;s one-liner
        </div>
      </Show>
    </>
  );
}

function VariableCardView(props: {
  card: VariableCard;
  h: Handlers;
}): JSXElement {
  return (
    <>
      <Header card={props.card} badge={props.card.kindLabel} />
      <OriginBand
        origin={props.card.origin}
        tier={props.card.candidate.tier}
        confidence={props.card.candidate.confidence}
      />
      <Show when={props.h.isDefinition}>
        <div class="text-xs text-text/70">
          you are typing the declaration of{" "}
          <code class="font-mono text-code-plain">{props.card.name}</code>
        </div>
      </Show>
      <div
        class="flex min-w-0 flex-wrap items-center gap-1.5 text-[0.72rem] text-text/70"
        data-declared-type-row
      >
        <span>type</span>
        <Show
          when={props.card.declaredType}
          fallback={<span class="text-text/50">not in the sidecar</span>}
        >
          {(t) => (
            <Chip
              chip={t()}
              drillKey={props.card.declaredTypeDrillKey}
              h={props.h}
            />
          )}
        </Show>
      </div>
      <div class="text-[0.72rem] text-text/70" data-declared-at>
        {props.card.declaredAt}
        <Show when={props.card.parameterOf}>
          {(f) => (
            <>
              {" · parameter of "}
              <span class="font-mono text-code-function">{f()}</span>
            </>
          )}
        </Show>
      </div>
      <SignatureCode text={props.card.signature} />
      <Doc card={props.card} expanded={props.h.docExpanded} />
      <Show when={props.card.preview}>
        {(p) => (
          <div
            class="rounded bg-sub-alt/40 px-1 py-1"
            data-type-preview={p().typeName}
          >
            <div class="flex items-center gap-1 px-1 text-[0.65rem] tracking-wide text-text/50 uppercase">
              <span>{p().shape ?? "type"}</span>
              <span class="font-mono text-code-type normal-case">
                {p().typeName}
              </span>
              <span class="normal-case">
                — first {p().members.length} of {p().total} members
              </span>
            </div>
            <For each={p().members}>
              {(m) => <MemberRowView row={m} h={props.h} />}
            </For>
            <div class="px-1 text-[0.65rem] text-text/50">
              open the type chip (alt + enter) for all members
            </div>
          </div>
        )}
      </Show>
    </>
  );
}

function PackageCardView(props: {
  card: PackageCard;
  h: Handlers;
}): JSXElement {
  return (
    <>
      <Header card={props.card} badge={props.card.candidate.kind} />
      <OriginBand
        origin={props.card.origin}
        tier={props.card.candidate.tier}
        confidence={props.card.candidate.confidence}
      />
      <div
        class="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-[0.72rem] text-text/70"
        data-package-rows
      >
        <span>path</span>
        <span class="font-mono break-all text-code-string">
          {props.card.path}
        </span>
        <Show when={props.card.version}>
          {(v) => (
            <>
              <span>version</span>
              <span class="font-mono text-code-constant">{v()}</span>
            </>
          )}
        </Show>
        <Show when={props.card.alias}>
          {(a) => (
            <>
              <span>imported as</span>
              <span class="font-mono text-code-variable">{a()}</span>
            </>
          )}
        </Show>
        <Show when={props.card.counts}>
          {(c) => (
            <>
              <span>known here</span>
              <span>
                {c().functions} exported function
                {c().functions === 1 ? "" : "s"}, {c().types} type
                {c().types === 1 ? "" : "s"}
              </span>
            </>
          )}
        </Show>
      </div>
      <Doc card={props.card} expanded={props.h.docExpanded} />
    </>
  );
}

/** The large kind-specific card (intel-spec-v2 §4). */
export function FocusCardView(
  props: { card: FocusCard } & Handlers,
): JSXElement {
  return (
    <div
      class="grid min-w-0 gap-1.5 rounded-lg bg-bg p-3"
      data-symbol-card
      data-card={props.card.card}
    >
      <Switch>
        <Match when={props.card.card === "function"}>
          <FunctionCardView card={props.card as FunctionCard} h={props} />
        </Match>
        <Match when={props.card.card === "type"}>
          <TypeCardView card={props.card as TypeCard} h={props} />
        </Match>
        <Match when={props.card.card === "variable"}>
          <VariableCardView card={props.card as VariableCard} h={props} />
        </Match>
        <Match when={props.card.card === "package"}>
          <PackageCardView card={props.card as PackageCard} h={props} />
        </Match>
        <Match when={props.card.card === "symbol"}>
          <Header card={props.card} badge={props.card.candidate.kind} />
          <OriginBand
            origin={props.card.origin}
            tier={props.card.candidate.tier}
            confidence={props.card.candidate.confidence}
          />
          <SignatureCode text={props.card.signature} />
          <Doc card={props.card} expanded={props.docExpanded} />
          <div class="flex items-center gap-1 text-[0.7rem] text-text/50">
            <Fa icon="fa-info-circle" fixedWidth />
            no structured data for this kind
          </div>
        </Match>
      </Switch>
      {/* v3 §1.1: the file writes this symbol under a name of its own
          (`import okio.Socket as OkioSocket`). The package card has its own
          row for it; every other kind gets this one. */}
      <Show when={props.card.card !== "package" && props.card.alias}>
        {(a) => (
          <div
            class="flex items-center gap-1 text-[0.7rem] text-text/70"
            data-symbol-alias
          >
            <span>imported as</span>
            <span class="font-mono text-code-variable">{a()}</span>
          </div>
        )}
      </Show>
    </div>
  );
}
