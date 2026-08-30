// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A3 — the cc stdlib table names a TARGET, and a host that is not it must say so.
 *
 * Observed on the x86_64 ingest box at 96bcc9c51 (Ubuntu 26.04):
 *
 *   $ node --import tsx -e 'probeCcToolchain()'
 *   probe OK, no error thrown
 *   stdlibPin : ubuntu-24.04/clang-21/libstdc++-13/glibc-2.39
 *   host      : linux x86_64 | Ubuntu clang version 21.1.8 | GLIBC 2.43 | libstdc++ ["15"]
 *   $ grep -rn stdlibSkeleton frontend/scripts/
 *   lang/cc/ccintel.py:1156:  return {"stdlibFromTable": …, "stdlibSkeleton": n_skel, …}
 *
 * i.e. the table was selected by the lockfile pin, the host was never compared
 * to it, and the counter of symbols `apply_stdlib_table()` degraded to
 * `skeleton()` records was produced and read by nobody.
 *
 * The coverage numbers below are the real ones from the macOS control builds of
 * the two c/cpp pilots at 96bcc9c51 (`extract.log`, `stats`).
 */
import { describe, expect, it } from "vitest";
import {
  CC_STDLIB_SKELETON_CEILING,
  ccStdlibCoverage,
  ccStdlibPinCheck,
} from "../../../scripts/codebases/intel/lang/cc";

const TARGET = "ubuntu-24.04/clang-21/libstdc++-13/glibc-2.39";
const BOX = "ubuntu-26.04/clang-21/libstdc++-15/glibc-2.43";
const MAC = "macos-26/appleclang-21/libc++/darwin";

describe("cc — stdlib table target vs ingest host", () => {
  it("refuses a Linux host that is not the target, naming both pins", () => {
    const v = ccStdlibPinCheck(BOX, TARGET, "linux", false);
    expect(v.level).toBe("refuse");
    expect(v.message).toContain(TARGET);
    expect(v.message).toContain(BOX);
    expect(v.message).toContain("ubuntu:24.04");
  });

  it("accepts the Linux host that IS the target", () => {
    expect(ccStdlibPinCheck(TARGET, TARGET, "linux", false).level).toBe("match");
  });

  it("treats macOS as foreign-by-design, not as a failure", () => {
    const v = ccStdlibPinCheck(MAC, TARGET, "darwin", false);
    expect(v.level).toBe("foreign");
    expect(v.message).toContain(MAC);
  });

  it("downgrades the refusal only when explicitly allowed, and says the output is not portable", () => {
    const v = ccStdlibPinCheck(BOX, TARGET, "linux", true);
    expect(v.level).toBe("foreign");
    expect(v.message).toMatch(/NOT portable/);
  });

  it("refuses a host whose identity the probe could not determine", () => {
    expect(ccStdlibPinCheck(undefined, TARGET, "linux", false).level).toBe("refuse");
  });

  it("measures the skeleton fraction the pilots actually produced", () => {
    // c/mimalloc, macOS arm64, 96bcc9c51
    const mimalloc = ccStdlibCoverage({ stdlibFromTable: 143, stdlibSkeleton: 192, tableSize: 2634 });
    expect(mimalloc.total).toBe(335);
    expect(Number(mimalloc.ratio.toFixed(3))).toBe(0.573);
    // cpp/fmt, macOS arm64, 96bcc9c51
    const fmt = ccStdlibCoverage({ stdlibFromTable: 1030, stdlibSkeleton: 500, tableSize: 2634 });
    expect(fmt.total).toBe(1530);
    expect(Number(fmt.ratio.toFixed(3))).toBe(0.327);
    // both are under the ceiling: macOS stays a legal ingest host
    expect(mimalloc.ratio).toBeLessThan(CC_STDLIB_SKELETON_CEILING);
    expect(fmt.ratio).toBeLessThan(CC_STDLIB_SKELETON_CEILING);
  });

  it("a table that supplies almost nothing breaks the ceiling", () => {
    const cov = ccStdlibCoverage({ stdlibFromTable: 10, stdlibSkeleton: 990 });
    expect(cov.ratio).toBeGreaterThan(CC_STDLIB_SKELETON_CEILING);
  });

  it("reports zero, not NaN, when no stdlib record was seen at all", () => {
    expect(ccStdlibCoverage({}).ratio).toBe(0);
  });
});
