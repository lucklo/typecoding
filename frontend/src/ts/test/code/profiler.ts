// SPDX-License-Identifier: AGPL-3.0-only
//
// Per-keystroke performance profiler for the code-typing trainer.
//
// Typing can feel "snappy or slow as hell" and it was hard to tell *why* or
// *when*. This module attributes every keystroke's cost to the stages of the
// input handler (CodeTrainer.onKeyDown) and to the browser's paint tail, then
// exposes the raw data + aggregates for inspection — both in the console and to
// the Playwright harness (scripts/code-typing-profile.mjs).
//
// Three measurement surfaces, each catching a different slice:
//   1. User Timing marks/measures around each handler stage (engine handle,
//      getState, the synchronous Solid re-render, session push, credit). These
//      also show up natively in the Chrome DevTools Performance "Timings" track,
//      so a captured trace doubles as a visual call map.
//   2. Event Timing API (the authoritative INP-style split): per `keydown`,
//      `processing` (our JS) vs `presentation` (style/layout/paint/composite
//      until the frame is shown). Only fires for events >= 16ms — i.e. exactly
//      the slow keystrokes we care about.
//   3. Long Animation Frames API: attributes janky frames to the scripts that
//      caused them. Feature-detected (newer Chrome only).
//
// DEV-ONLY, by construction. The whole profiler is gated behind PROFILER_ENABLED
// = import.meta.env.DEV — a build-time literal that Vite/Rollup replaces (true in
// `vite dev`, false in `vite build`). In a production build the guards fold to
// `false`, so init()/start() collapse to no-ops and installGlobal(), the
// PerformanceObservers, summaries, etc. become unreachable and are
// dead-code-eliminated: NO window.__codeProfiler, NO observers, NO enable path,
// NO per-keystroke cost. There is intentionally no runtime flag (no ?profile=1)
// that can switch it on in prod — the only switch is the build mode.

export type KeystrokeStage =
  | "handle"
  | "sound"
  | "focus"
  | "getState"
  | "render"
  | "session"
  | "credit";

const STAGES: readonly KeystrokeStage[] = [
  "handle",
  "sound",
  "focus",
  "getState",
  "render",
  "session",
  "credit",
];

type StageTimes = Record<KeystrokeStage, number>;

type KeystrokeRecord = StageTimes & {
  seq: number;
  key: string;
  /** performance.now() at the start of the handler (used to match Event Timing). */
  t0: number;
  /** Sum of the synchronous handler stages (JS only, no paint). */
  total: number;
  /** Time from handler end to the next animation frame callback (jank proxy). */
  nextFrame?: number;
  /** Event Timing: style/layout/paint/composite tail until the frame is shown. */
  presentation?: number;
  /** Event Timing: time spent in our event handlers. */
  processing?: number;
  /** Event Timing: total event duration (processing + presentation, quantized). */
  eventTotal?: number;
};

/** The numeric fields a summary can be computed over. */
const STAT_KEYS = [
  ...STAGES,
  "total",
  "nextFrame",
  "presentation",
  "processing",
  "eventTotal",
] as const;
type StatKey = (typeof STAT_KEYS)[number];

export type KeystrokeStamp = {
  /** Record the time since the previous stamp under `name`. */
  stage(name: KeystrokeStage): void;
  /** Close the record, emit the total measure, and schedule the paint probe. */
  end(): void;
};

type ScriptTiming = {
  name: string;
  duration: number;
  invoker?: string;
  invokerType?: string;
  sourceURL?: string;
};
type LongAnimationFrameTiming = PerformanceEntry & {
  blockingDuration: number;
  scripts: ScriptTiming[];
};
type LoafRecord = {
  startTime: number;
  duration: number;
  blockingDuration: number;
  scripts: { name: string; duration: number; invoker?: string }[];
};

type StageSummary = {
  count: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  min: number;
  max: number;
  histogram: { label: string; count: number }[];
};

const NOOP_STAMP: KeystrokeStamp = {
  stage() {
    /* disabled */
  },
  end() {
    /* disabled */
  },
};

// Build-time master switch. import.meta.env.DEV is a literal replaced by Vite:
// `true` under `vite dev`, `false` under `vite build`. In a prod build every
// guard below folds to a constant and the profiler is dead-code-eliminated.
const PROFILER_ENABLED = import.meta.env.DEV;

const MAX_RECORDS = 5000;
const MAX_LOAF = 200;
const HIST_BOUNDS = [1, 2, 4, 8, 16, 32, 64, 128];
// The only User Timing names we ever emit (one per stage + the total).
const MEASURE_NAMES: readonly string[] = [...STAGES, "total"];
// User Timing measures have no built-in buffer cap, so bound them ourselves:
// auto-clear once this many have accumulated (~the per-stage cost of typing this
// many keystrokes). The trace captures measures at emit time, so clearing the
// live buffer never loses trace data, and summaries read `records`, not measures.
const MAX_MEASURES = 4000;

let active = false;
let observersStarted = false;
let globalInstalled = false;
let seq = 0;
let measuresEmitted = 0;
const records: KeystrokeRecord[] = [];
const loafs: LoafRecord[] = [];

const round = (n: number): number => Math.round(n * 100) / 100;

function clearKsMeasures(): void {
  try {
    for (const name of MEASURE_NAMES) performance.clearMeasures(`ks:${name}`);
  } catch {
    /* clearMeasures unsupported / no buffer — ignore */
  }
  measuresEmitted = 0;
}

function pushRecord(rec: KeystrokeRecord): void {
  records.push(rec);
  if (records.length > MAX_RECORDS) records.shift();
}

function matchRecord(startTime: number): KeystrokeRecord | undefined {
  // The handler's t0 is captured just AFTER the event's hardware startTime, so
  // the right record is the unmatched one whose t0 sits at/just after startTime.
  // Prefer the nearest forward match; allow a generous window so a high
  // input-delay (main-thread-busy) keystroke — exactly the slow case we want to
  // catch — isn't dropped. Backward matches beyond a tiny skew are penalised so
  // they only win when nothing plausible sits ahead.
  let best: KeystrokeRecord | undefined;
  let bestScore = Infinity;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r === undefined || r.presentation !== undefined) continue;
    const delta = r.t0 - startTime;
    const score = delta >= -8 ? Math.abs(delta) : Math.abs(delta) + 1000;
    if (score < bestScore) {
      bestScore = score;
      best = r;
    }
    if (r.t0 < startTime - 400) break; // older than any plausible match
  }
  return bestScore <= 400 ? best : undefined;
}

function startObservers(): void {
  if (observersStarted || typeof PerformanceObserver === "undefined") return;
  observersStarted = true;

  // Event Timing — the authoritative processing/presentation split.
  try {
    const po = new PerformanceObserver((list) => {
      if (!active) return; // disable() leaves the observer attached but inert
      for (const entry of list.getEntries()) {
        const e = entry as PerformanceEventTiming;
        if (e.name !== "keydown") continue;
        const rec = matchRecord(e.startTime);
        if (rec === undefined) continue;
        rec.processing = round(e.processingEnd - e.processingStart);
        rec.presentation = round(e.startTime + e.duration - e.processingEnd);
        rec.eventTotal = round(e.duration);
      }
    });
    // durationThreshold is an Event Timing observe option not yet in the
    // PerformanceObserverInit lib type — cast to pass it through.
    po.observe({
      type: "event",
      durationThreshold: 16,
      buffered: true,
    } as PerformanceObserverInit);
  } catch {
    /* Event Timing unsupported */
  }

  // Long Animation Frames — attribute janky frames to the scripts behind them.
  try {
    const supported =
      PerformanceObserver.supportedEntryTypes?.includes(
        "long-animation-frame",
      ) ?? false;
    if (supported) {
      const lo = new PerformanceObserver((list) => {
        if (!active) return; // disable() leaves the observer attached but inert
        for (const entry of list.getEntries()) {
          const e = entry as LongAnimationFrameTiming;
          loafs.push({
            startTime: round(e.startTime),
            duration: round(e.duration),
            blockingDuration: round(e.blockingDuration ?? 0),
            scripts: (e.scripts ?? []).map((s) => ({
              name: s.name,
              duration: round(s.duration),
              invoker: s.invoker,
            })),
          });
          if (loafs.length > MAX_LOAF) loafs.shift();
        }
      });
      lo.observe({
        type: "long-animation-frame",
        buffered: true,
      } as PerformanceObserverInit);
    }
  } catch {
    /* LoAF unsupported */
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx] ?? 0;
}

function histogram(values: number[]): { label: string; count: number }[] {
  const buckets = HIST_BOUNDS.map((b, i) => ({
    label: i === 0 ? `<${b}` : `${HIST_BOUNDS[i - 1]}-${b}`,
    count: 0,
  }));
  const overflow = {
    label: `>=${HIST_BOUNDS[HIST_BOUNDS.length - 1]}`,
    count: 0,
  };
  buckets.push(overflow);
  for (const v of values) {
    let placed = false;
    for (let i = 0; i < HIST_BOUNDS.length; i++) {
      const bound = HIST_BOUNDS[i];
      const bucket = buckets[i];
      if (bound !== undefined && bucket !== undefined && v < bound) {
        bucket.count++;
        placed = true;
        break;
      }
    }
    if (!placed) overflow.count++;
  }
  return buckets;
}

function statsFor(key: StatKey): StageSummary {
  const values: number[] = [];
  for (const r of records) {
    const v = (r as unknown as Record<string, unknown>)[key];
    if (typeof v === "number") values.push(v);
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    count: values.length,
    mean: round(sum / Math.max(1, values.length)),
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)),
    min: round(sorted[0] ?? 0),
    max: round(sorted[sorted.length - 1] ?? 0),
    histogram: histogram(sorted),
  };
}

function buildSummary(): Record<StatKey, StageSummary> {
  const out = {} as Record<StatKey, StageSummary>;
  for (const key of STAT_KEYS) out[key] = statsFor(key);
  return out;
}

function installGlobal(): void {
  if (globalInstalled || typeof window === "undefined") return;
  globalInstalled = true;
  (globalThis as Record<string, unknown>)["__codeProfiler"] = {
    dump: () => ({ records: records.slice(), loafs: loafs.slice() }),
    summary: () => buildSummary(),
    histogram: (stage: StatKey) => statsFor(stage).histogram,
    clear: () => {
      records.length = 0;
      loafs.length = 0;
      seq = 0;
      clearKsMeasures();
    },
    enable: () => {
      active = true;
      startObservers();
    },
    disable: () => {
      active = false;
    },
    get active() {
      return active;
    },
  };
}

/**
 * Initialise the profiler. DEV-ONLY: a production build folds the guard to
 * `false` and dead-code-eliminates everything below — no window.__codeProfiler,
 * no observers. Safe to call on every mount (observers attach once, global
 * installs once). Active by default in dev so window.__codeProfiler.summary()
 * works straight from the console; the harness also calls enable().
 */
export function init(): void {
  if (!PROFILER_ENABLED) return;
  installGlobal();
  active = true;
  startObservers();
}

/**
 * Begin profiling one keystroke. Returns a no-op stamp when disabled so the
 * hot path pays nothing in normal use.
 */
export function start(key: string): KeystrokeStamp {
  if (!PROFILER_ENABLED || !active) return NOOP_STAMP;
  const t0 = performance.now();
  let last = t0;
  const rec: KeystrokeRecord = {
    seq: seq++,
    key,
    t0,
    handle: 0,
    sound: 0,
    focus: 0,
    getState: 0,
    render: 0,
    session: 0,
    credit: 0,
    total: 0,
  };
  const measure = (name: string, start: number, end: number): void => {
    try {
      // Explicit start/end (DOMHighResTimeStamps) — no marks needed. Shows up in
      // the DevTools Performance "Timings" track and any captured trace.
      performance.measure(`ks:${name}`, { start, end });
    } catch {
      /* measure can throw on exotic clock values — never break typing for it */
    }
  };
  return {
    stage(name: KeystrokeStage) {
      const now = performance.now();
      rec[name] = round(now - last);
      measure(name, last, now);
      last = now;
    },
    end() {
      const now = performance.now();
      rec.total = round(now - t0);
      measure("total", t0, now);
      pushRecord(rec);
      // 6 stage measures + the total just emitted; bound the User Timing buffer.
      measuresEmitted += MEASURE_NAMES.length;
      if (measuresEmitted >= MAX_MEASURES) clearKsMeasures();
      const handlerEnd = now;
      requestAnimationFrame(() => {
        rec.nextFrame = round(performance.now() - handlerEnd);
      });
    },
  };
}
