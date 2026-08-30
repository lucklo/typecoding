#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""ccintel — the C/C++ language-native intel extractor (plan v3, lang/cc).

One libclang TranslationUnit per compile command (compile_commands.json from
`deps.sh clone`), plus SYNTHESISED commands for served sources/headers no TU
covers (flags of the nearest compdb entry, `-x c|c++`). Emits IntelRecords
JSON: per served file the occurrences (0-based line, UTF-16 column, length,
symbol id, role) and enclosing extents, plus ONE global symbol table
(clang USRs, canonicalised to primary templates and stripped of inline
namespaces) with kind, structured signature (params: name/type/default/
variadic + Doxygen `\\param` docs), doc lines, def (where/path/line/module/
version/url), type shape + members (fields, methods, variants, bases, nested
types; libc/libstdc++/libc++ classes included), declared types.

Portability (brief §3): nothing host-specific reaches the output — paths are
repo-relative or `$LIBC/ $STDCXX/ $CLANG/ $BUILD/` placeholders, no lines for
host-dependent files, no timestamps. STANDARD-LIBRARY records are taken from
ONE pinned source, the committed stdlib table (`stdlib/*.json`, produced by
this same program on the pinned Linux toolchain with --write-stdlib-table):
on every host the stdlib records the parser produced are replaced by the
table's (matched by canonical USR); stdlib symbols the table does not know
are reduced to a neutral skeleton (name/kind/origin only) and counted.

    ccintel.py probe [--write env.json]
    ccintel.py extract --clone DIR --compdb FILE --files LIST.json --lang c|cpp
                       --out records.json [--jobs N] [--external-dirs a/,b/]
                       [--stdlib-table FILE] [--write-stdlib-table FILE]
                       [--repo-url URL --commit SHA] [--log FILE]
"""
from __future__ import annotations

import argparse
import ctypes
import json
import multiprocessing as mp
import os
import platform
import re
import resource
import shlex
import subprocess
import sys
import time

import clang.cindex as ci

CK = ci.CursorKind
TK = ci.TypeKind
VERSION = "0.1.0"
MEMBER_CAP = 60
DOC_LINES = 12
SIG_MAX = 200
DEFAULT_EXTERNAL_DIRS = (
    "vendor/",
    "third_party/",
    "third-party/",
    "thirdparty/",
    "deps/",
    "external/",
    "test/gtest/",
)
PARSE_KEEP_GOING = 0x200  # CXTranslationUnit_KeepGoing (fatal include errors do not stop the parse)

# --------------------------------------------------------------------------- probe


def run(cmd: list[str]) -> str:
    return subprocess.check_output(cmd, stderr=subprocess.DEVNULL).decode().strip()


def stdlib_host_pin(env: dict) -> str:
    """This HOST's standard-library identity, in the same shape as the
    `cc-stdlib-table` pin in tools.lock.json (`<distro>/<clang>/<c++ lib>/<libc>`).

    The pin names the TARGET every c/cpp sidecar describes; this names the machine
    that would supply the records if the table did not. When they differ the table
    can only cover the symbols it already has and `apply_stdlib_table()` degrades
    the rest to skeletons — silently, until `index.ts` compares these two strings."""
    m = re.search(r"clang version (\d+)", env.get("compilerVersion", ""))
    clang_major = m.group(1) if m else "?"
    if env["os"] == "darwin":
        ver = (run(["sw_vers", "-productVersion"]) or "?").split(".")[0]
        return f"macos-{ver}/appleclang-{clang_major}/libc++/darwin"
    distro = "linux"
    try:
        rel = dict(
            (k, v.strip('"'))
            for k, _, v in (l.partition("=") for l in open("/etc/os-release").read().splitlines() if "=" in l)
        )
        distro = f"{rel.get('ID', 'linux')}-{rel.get('VERSION_ID', '?')}"
    except OSError:
        pass
    cxx = env.get("libstdcxx") or []
    cxx_major = max((int(d) for d in cxx if d.isdigit()), default=0)
    g = re.search(r"(\d+\.\d+)\s*$", env.get("glibc", "").strip())
    return f"{distro}/clang-{clang_major}/libstdc++-{cxx_major or '?'}/glibc-{g.group(1) if g else '?'}"


def probe_env() -> dict:
    """Resolve libclang + the compiler on this host. Host-specific by nature; only
    used to configure the parser (never written into a sidecar)."""
    osname = platform.system()
    env: dict = {"os": osname.lower(), "arch": platform.machine(), "python": platform.python_version()}
    import importlib.metadata as m

    env["bindings"] = m.version("clang")
    if osname == "Darwin":
        clang = run(["xcrun", "--find", "clang"])
        toolchain = os.path.dirname(os.path.dirname(clang))
        lib = os.environ.get("LIBCLANG_PATH") or os.path.join(toolchain, "lib", "libclang.dylib")
        env["clang"] = clang
        env["sysroot"] = run(["xcrun", "--show-sdk-path"])
        env["clangd"] = run(["xcrun", "--find", "clangd"])
    elif osname == "Linux":
        clang = os.environ.get("INTEL_CC_CLANG") or next(
            (p for p in ("/usr/bin/clang-21", "/usr/lib/llvm-21/bin/clang", "/usr/bin/clang") if os.path.exists(p)), "clang"
        )
        libdir = os.path.dirname(os.path.dirname(os.path.realpath(clang)))
        cands = [os.environ.get("LIBCLANG_PATH", "")] + [
            os.path.join(d, n)
            for d in (os.path.join(libdir, "lib"), "/usr/lib/llvm-21/lib", "/usr/lib")
            for n in ("libclang.so.1", "libclang-21.so.1", "libclang.so", "libclang-21.so")
        ]
        lib = next((c for c in cands if c and os.path.exists(c)), "")
        env["clang"] = clang
        env["sysroot"] = ""
        env["clangd"] = next((p for p in ("/usr/bin/clangd-21", "/usr/lib/llvm-21/bin/clangd", "/usr/bin/clangd") if os.path.exists(p)), "")
        try:
            env["glibc"] = run(["ldd", "--version"]).splitlines()[0]
        except Exception:  # noqa: BLE001
            env["glibc"] = ""
        cxx = sorted(d for d in os.listdir("/usr/include/c++")) if os.path.isdir("/usr/include/c++") else []
        env["libstdcxx"] = cxx
    else:
        raise SystemExit(f"ccintel: unsupported OS {osname}")
    if not lib or not os.path.exists(lib):
        raise SystemExit(f"ccintel: libclang not found (set LIBCLANG_PATH); looked at {lib!r}")
    env["libclang"] = lib
    env["compilerVersion"] = run([clang, "--version"]).splitlines()[0]
    env["resourceDir"] = run([clang, "-print-resource-dir"])
    env["stdlibHost"] = stdlib_host_pin(env)
    ci.Config.set_library_file(lib)
    f = ci.conf.lib.clang_getClangVersion
    f.restype = ci._CXString
    env["libclangVersion"] = ci._CXString.from_result(f())
    env["tool"] = f"libclang {env['libclangVersion']} / clang-python {env['bindings']} / ccintel {VERSION}"
    return env


# --------------------------------------------------------------------------- helpers

_G: dict = {}  # per-process globals (set by init_worker)


def one_line(s: str | None, n: int = SIG_MAX) -> str:
    if not s:
        return ""
    s = re.sub(r"\s+", " ", neutralise(s)).strip()
    return s if len(s) <= n else s[: n - 1] + "…"


TYPE_NORMALISE = (
    (re.compile(r"\b_Bool\b"), "bool"),
    (re.compile(r"\bstd::__1::"), "std::"),
    (re.compile(r"\bstd::__cxx11::"), "std::"),
    (re.compile(r"\b__1::"), ""),
)


def norm_type_text(s: str) -> str:
    for rx, rep in TYPE_NORMALISE:
        s = rx.sub(rep, s)
    return one_line(s)


# clang spells every anonymous entity with the ABSOLUTE path of its declaring
# file — `struct (unnamed at /home/me/clone/include/types.h:272:3)`, `(lambda at
# …)`, `(unnamed enum at …)`. That string reaches `name`, `qualifiedName`,
# `signature`, `declaredType.text` and `type.underlying.text`, so without this it
# is the one place a username / clone root / OS path leaks into a sidecar
# (portability gate, brief §3). Rewrite the path through the same Classifier the
# `def` uses, so the spelling is clone-relative (corpus) or `$LIBC/…` (stdlib).
ANON_AT_RX = re.compile(r"\((unnamed|anonymous|lambda)((?:\s+\w+)*)\s+at\s+([^()]+?):(\d+):(\d+)\)")


def neutralise(s: str) -> str:
    if not s or " at " not in s:
        return s
    clf = _G.get("clf")
    if clf is None:
        return s

    def sub(m: "re.Match[str]") -> str:
        _where, neutral, _extra = clf.classify(m.group(3))
        return f"({m.group(1)}{m.group(2)} at {neutral}:{m.group(4)}:{m.group(5)})"

    return ANON_AT_RX.sub(sub, s)


DOC_STRIP = re.compile(r"^(/\*\*<?|/\*!?<?|///?<?|//!<?|\*/|\*)\s?")
PARAM_RX = re.compile(r"^[\\@]param(?:\[[^\]]*\])?\s+(\w+)\s*:?\s*(.*)$")
RETURN_RX = re.compile(r"^[\\@]returns?\s+(.*)$")
BRIEF_RX = re.compile(r"^[\\@]brief\s+")


def parse_comment(raw: str | None) -> tuple[list[str] | None, dict[str, str], str | None]:
    """raw_comment → (doc lines, {param: doc}, returns doc). Doxygen `\\param`
    and `\\return` lines become structured fields and leave the prose."""
    if not raw:
        return None, {}, None
    lines: list[str] = []
    params: dict[str, str] = {}
    ret: str | None = None
    cur: str | None = None  # continuation target: "p:<name>" | "r"
    for ln in raw.splitlines():
        ln = ln.strip()
        ln = DOC_STRIP.sub("", ln)
        if ln.endswith("*/"):
            ln = ln[:-2].rstrip()
        ln = BRIEF_RX.sub("", ln)
        m = PARAM_RX.match(ln)
        if m:
            params[m.group(1)] = m.group(2).strip()
            cur = "p:" + m.group(1)
            continue
        m = RETURN_RX.match(ln)
        if m:
            ret = m.group(1).strip()
            cur = "r"
            continue
        if cur is not None and ln and not ln.startswith(("\\", "@")) and (lines and lines[-1] != "" or True) and ln[0].islower():
            # continuation line of the previous \param / \return
            if cur == "r":
                ret = f"{ret} {ln}".strip() if ret else ln
            else:
                params[cur[2:]] = f"{params[cur[2:]]} {ln}".strip()
            continue
        cur = None
        lines.append(ln)
    while lines and not lines[-1]:
        lines.pop()
    while lines and not lines[0]:
        lines.pop(0)
    out: list[str] = []
    for ln in lines:  # collapse runs of blank lines
        if ln == "" and out and out[-1] == "":
            continue
        out.append(ln)
    return (out[:DOC_LINES] or None), params, ret


def utf16_col(line_bytes: bytes, byte_col0: int) -> int:
    """libclang columns are 1-based BYTE offsets; the join wants UTF-16 units."""
    if byte_col0 <= 0:
        return 0
    head = line_bytes[:byte_col0]
    if head.isascii():
        return byte_col0
    return len(head.decode("utf-8", "replace").encode("utf-16-le")) // 2


# --------------------------------------------------------------------------- classification


STDCXX_RX = re.compile(r"/include/(?:[\w.-]+-linux-(?:gnu|musl)/)?c\+\+/\d+(?:\.\d+)*/(.*)$")
ARCH_DIR_RX = re.compile(r"^[\w.-]+-linux-(?:gnu|musl)/")
STDCXX_V1_RX = re.compile(r"/c\+\+/v1/(.*)$")
CLANG_RX = re.compile(r"/lib/clang/\d+(?:\.\d+)*/include/(.*)$")


class Classifier:
    """Absolute definition path → (where, neutral path, extra def fields)."""

    def __init__(self, clone: str, build: str, env: dict, external_dirs: tuple[str, ...], repo_url: str | None, commit: str | None):
        self.clone = clone.rstrip("/") + "/"
        self.build = (build.rstrip("/") + "/") if build else None
        self.external_dirs = external_dirs
        self.repo_url = repo_url.rstrip("/") if repo_url else None
        self.commit = commit
        sysroot = env.get("sysroot") or ""
        rd = env.get("resourceDir") or ""
        self.roots: list[tuple[str, str, str]] = []  # (prefix, placeholder, module)
        if rd:
            self.roots.append((rd.rstrip("/") + "/include/", "$CLANG/", "libc"))
        if sysroot:
            self.roots.append((sysroot.rstrip("/") + "/usr/include/c++/v1/", "$STDCXX/", "c++"))
            self.roots.append((sysroot.rstrip("/") + "/usr/include/", "$LIBC/", "libc"))
            self.roots.append((sysroot.rstrip("/") + "/", "$SDK/", "darwin"))
        else:
            for d in sorted(os.listdir("/usr/include/c++")) if os.path.isdir("/usr/include/c++") else []:
                self.roots.append((f"/usr/include/c++/{d}/", "$STDCXX/", "c++"))
            for arch in ("x86_64-linux-gnu", "aarch64-linux-gnu"):
                for d in sorted(os.listdir(f"/usr/include/{arch}/c++")) if os.path.isdir(f"/usr/include/{arch}/c++") else []:
                    self.roots.append((f"/usr/include/{arch}/c++/{d}/", "$STDCXX/", "c++"))
                self.roots.append((f"/usr/include/{arch}/", "$LIBC/", "libc"))
            self.roots.append(("/usr/include/", "$LIBC/", "libc"))
            self.roots.append(("/usr/lib/gcc/", "$GCC/", "libc"))
            self.roots.append(("/usr/lib/", "$LIBC/", "libc"))
        self.cache: dict[str, tuple[str, str, dict]] = {}
        self.host_samples: list[str] = []  # raw paths that matched no root (diagnostics)

    def classify(self, path: str) -> tuple[str, str, dict]:
        hit = self.cache.get(path)
        if hit is not None:
            return hit
        # libclang reports libstdc++ headers through gcc's search path
        # (/usr/lib/gcc/<triple>/13/../../../../include/c++/13/string) → normalise
        res = self._classify(os.path.normpath(path))
        self.cache[path] = res
        return res

    def _classify(self, path: str) -> tuple[str, str, dict]:
        if path.startswith(self.clone):
            rel = path[len(self.clone):]
            for d in self.external_dirs:
                if rel.startswith(d):
                    mod = d.rstrip("/").split("/")[-1]
                    extra = {"module": mod, "version": "vendored"}
                    if self.repo_url and self.commit:
                        extra["url"] = f"{self.repo_url}/blob/{self.commit}/{rel}"
                    return "external", rel, extra
            return "corpus", rel, {}
        if self.build and path.startswith(self.build):
            return "corpus", "$BUILD/" + path[len(self.build):], {}
        for prefix, ph, mod in self.roots:
            if path.startswith(prefix):
                return "stdlib", ph + path[len(prefix):], {"module": mod}
        # host-agnostic patterns: clang reports libstdc++ through gcc's relative
        # search path (…/13/../../../../include/c++/13/x → may normalise above /usr)
        m = STDCXX_RX.search(path)
        if m:
            return "stdlib", "$STDCXX/" + m.group(1), {"module": "c++"}
        m = STDCXX_V1_RX.search(path)
        if m:
            return "stdlib", "$STDCXX/" + m.group(1), {"module": "c++"}
        m = CLANG_RX.search(path)
        if m:
            return "stdlib", "$CLANG/" + m.group(1), {"module": "libc"}
        i = path.rfind("/include/")
        if i >= 0:
            return "stdlib", "$LIBC/" + ARCH_DIR_RX.sub("", path[i + len("/include/"):]), {"module": "libc"}
        if len(self.host_samples) < 12:
            self.host_samples.append(path)
        return "external", "$HOST/" + os.path.basename(path), {"module": "host", "version": "unknown"}


# --------------------------------------------------------------------------- the walk (per TU)

KIND = {
    CK.FUNCTION_DECL: "function",
    CK.FUNCTION_TEMPLATE: "function",
    CK.CXX_METHOD: "method",
    CK.CONSTRUCTOR: "method",
    CK.DESTRUCTOR: "method",
    CK.CONVERSION_FUNCTION: "method",
    CK.STRUCT_DECL: "struct",
    CK.CLASS_DECL: "class",
    CK.CLASS_TEMPLATE: "class",
    CK.CLASS_TEMPLATE_PARTIAL_SPECIALIZATION: "class",
    CK.UNION_DECL: "struct",
    CK.ENUM_DECL: "enum",
    CK.TYPEDEF_DECL: "type",
    CK.TYPE_ALIAS_DECL: "type",
    CK.TYPE_ALIAS_TEMPLATE_DECL: "type",
    CK.FIELD_DECL: "field",
    CK.VAR_DECL: "variable",
    CK.PARM_DECL: "parameter",
    CK.ENUM_CONSTANT_DECL: "constant",
    CK.NAMESPACE: "package",
    CK.MACRO_DEFINITION: "constant",
    CK.TEMPLATE_TYPE_PARAMETER: "type",
    CK.TEMPLATE_NON_TYPE_PARAMETER: "parameter",
    CK.TEMPLATE_TEMPLATE_PARAMETER: "type",
    CK.NAMESPACE_ALIAS: "package",
}
FUNC_KINDS = {CK.FUNCTION_DECL, CK.FUNCTION_TEMPLATE, CK.CXX_METHOD, CK.CONSTRUCTOR, CK.DESTRUCTOR, CK.CONVERSION_FUNCTION}
RECORD_KINDS = {CK.STRUCT_DECL, CK.CLASS_DECL, CK.CLASS_TEMPLATE, CK.CLASS_TEMPLATE_PARTIAL_SPECIALIZATION, CK.UNION_DECL}
TYPE_KINDS = RECORD_KINDS | {CK.ENUM_DECL, CK.TYPEDEF_DECL, CK.TYPE_ALIAS_DECL, CK.TYPE_ALIAS_TEMPLATE_DECL}
VAR_KINDS = {CK.VAR_DECL, CK.PARM_DECL, CK.FIELD_DECL, CK.TEMPLATE_NON_TYPE_PARAMETER}
METHOD_KINDS = {CK.CXX_METHOD, CK.CONSTRUCTOR, CK.DESTRUCTOR, CK.CONVERSION_FUNCTION}
REF_KINDS = {CK.DECL_REF_EXPR, CK.MEMBER_REF_EXPR, CK.MEMBER_REF, CK.TYPE_REF, CK.TEMPLATE_REF, CK.NAMESPACE_REF, CK.VARIABLE_REF, CK.MACRO_INSTANTIATION}
ENCLOSING_KINDS = FUNC_KINDS | RECORD_KINDS | {CK.ENUM_DECL}


class Walker:
    def __init__(self, tu, targets: dict[str, str], clf: Classifier, lang: str):
        self.tu = tu
        self.targets = targets  # abs path → rel path
        self.target_cache: dict[str, str | None] = {}
        self.clf = clf
        self.lang = lang
        self.symbols: dict[str, dict] = {}
        self.files: dict[str, dict] = {rel: {"occurrences": [], "enclosing": []} for rel in targets.values()}
        self.src_cache: dict[str, list[bytes]] = {}
        self.inline_ns: dict[str, bool] = {}
        self.usr_cache: dict[int, str] = {}
        self.stats = {"posMismatch": 0, "noUsr": 0, "skippedRefs": 0}
        self.mismatch_samples: list[str] = []
        lib = ci.conf.lib

        def cfn(name: str):
            f = getattr(lib, name)
            f.argtypes = [ci.Cursor]
            f.restype = ctypes.c_uint
            return f

        # predicates the 21.1.7 python binding does not wrap
        self._is_inline_ns = cfn("clang_Cursor_isInlineNamespace")
        sl = lib.clang_getSpellingLocation
        sl.argtypes = [ci.SourceLocation, ctypes.POINTER(ci.c_object_p), ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint)]
        sl.restype = None
        self._spelling_loc = sl
        self.macro_builtin = cfn("clang_Cursor_isMacroBuiltin")
        self.macro_fn = cfn("clang_Cursor_isMacroFunctionLike")

    # ---- sources
    def lines_of(self, path: str) -> list[bytes]:
        L = self.src_cache.get(path)
        if L is None:
            try:
                with open(path, "rb") as fh:
                    L = fh.read().split(b"\n")
            except OSError:
                L = []
            self.src_cache[path] = L
        return L

    def slice(self, path: str, start, end) -> str:
        """source text of an extent (same file, byte offsets)"""
        try:
            with open(path, "rb") as fh:
                fh.seek(start.offset)
                return fh.read(end.offset - start.offset).decode("utf-8", "replace")
        except OSError:
            return ""

    # ---- namespaces / ids
    def is_inline_namespace(self, c) -> bool:
        key = c.get_usr()
        v = self.inline_ns.get(key)
        if v is None:
            v = bool(self._is_inline_ns(c))
            self.inline_ns[key] = v
        return v

    def canon(self, c):
        """primary template for instantiations / member specialisations"""
        for _ in range(4):
            st = c.specialized_template
            if st is None or st == c:
                break
            c = st
        return c

    def usr_of(self, c) -> str | None:
        c = self.canon(c)
        h = c.hash
        u = self.usr_cache.get(h)
        if u is not None:
            return u or None
        raw = c.get_usr()
        if not raw:
            self.usr_cache[h] = ""
            return None
        # strip inline namespaces along the parent chain from the USR
        p = c.semantic_parent
        strip: list[str] = []
        while p is not None and p.kind != CK.TRANSLATION_UNIT:
            if p.kind == CK.NAMESPACE and p.spelling and self.is_inline_namespace(p):
                strip.append(p.spelling)
            p = p.semantic_parent
        for name in strip:
            raw = raw.replace(f"@N@{name}", "")
        raw = raw.replace("@N@__1", "").replace("@N@__cxx11", "")
        local = c.kind in (CK.PARM_DECL, CK.VAR_DECL) and self.is_function_local(c)
        if local:
            raw = "local:" + raw
        self.usr_cache[h] = raw
        return raw

    def is_function_local(self, c) -> bool:
        p = c.semantic_parent
        while p is not None and p.kind != CK.TRANSLATION_UNIT:
            if p.kind in FUNC_KINDS:
                return True
            if p.kind in RECORD_KINDS or p.kind == CK.NAMESPACE:
                return False
            p = p.semantic_parent
        return False

    def qualified(self, c) -> str:
        parts = []
        p = c.semantic_parent
        while p is not None and p.kind != CK.TRANSLATION_UNIT:
            if p.kind in FUNC_KINDS:
                break  # function-local: unqualified
            if p.kind == CK.NAMESPACE:
                if p.spelling and not self.is_inline_namespace(p):
                    parts.append(p.spelling)
            elif p.spelling and p.kind not in (CK.LINKAGE_SPEC, CK.UNEXPOSED_DECL):
                parts.append(p.spelling)
            p = p.semantic_parent
        return neutralise("::".join([*reversed(parts), c.spelling]) if parts else c.spelling)

    # ---- types
    def head_decl(self, t):
        """declaration of the head type: pointers/references/arrays/qualifiers stripped"""
        for _ in range(8):
            k = t.kind
            if k in (TK.POINTER, TK.LVALUEREFERENCE, TK.RVALUEREFERENCE, TK.MEMBERPOINTER):
                t = t.get_pointee()
            elif k in (TK.CONSTANTARRAY, TK.INCOMPLETEARRAY, TK.VARIABLEARRAY, TK.DEPENDENTSIZEDARRAY):
                t = t.element_type
            else:
                break
        d = t.get_declaration()
        if d.kind == CK.NO_DECL_FOUND:
            if t.kind in (TK.ELABORATED, TK.ATTRIBUTED, TK.UNEXPOSED):
                d = t.get_canonical().get_declaration()
            if d.kind == CK.NO_DECL_FOUND:
                return None
        if d.location.file is None:
            return None
        return d

    def typeref(self, t, depth: int) -> dict:
        out = {"text": norm_type_text(t.spelling)}
        d = self.head_decl(t)
        if d is not None and d.spelling:
            usr = self.ensure(d, depth)
            if usr:
                out["symbol"] = usr
        return out

    # ---- records
    def ensure(self, c, depth: int) -> str | None:
        """symbol record for a declaration cursor (canonical); depth bounds the
        recursion through structure targets (0 = directly referenced)."""
        if c is None or c.kind == CK.NO_DECL_FOUND:
            return None
        c = self.canon(c)
        if c.kind not in KIND or not c.spelling:
            return None
        if c.location.file is None:
            return None
        usr = self.usr_of(c)
        if not usr:
            return None
        if usr in self.symbols:
            return usr
        if depth > 2:
            return usr  # referenced but not described (the join omits unresolvable ids)
        self.symbols[usr] = None  # placeholder against cycles
        self.symbols[usr] = self.record(c, usr, depth)
        return usr

    def def_of(self, c) -> dict:
        d = c.get_definition() or c
        if d.location.file is None:
            d = c
        where, path, extra = self.clf.classify(d.location.file.name)
        rec = {"where": where, "path": path, "line": d.location.line}
        rec.update(extra)
        if where == "external" and rec.get("url") and rec.get("line"):
            # the Classifier only knows the file; the permalink is only a
            # permalink once it carries the definition line (spec §1 def.url)
            rec["url"] = f"{rec['url']}#L{rec['line']}"
        if where == "stdlib":
            rec["module"] = extra.get("module", "libc")
            rec["pkg"] = "std" if rec["module"] == "c++" else "libc"
            q = self.qualified(c)
            rec["url"] = "https://en.cppreference.com/mwiki/index.php?title=Special:Search&search=" + q.replace("::", "%3A%3A")
        return rec, d

    def exported(self, c) -> bool:
        acc = c.access_specifier
        if acc in (ci.AccessSpecifier.PRIVATE, ci.AccessSpecifier.PROTECTED):
            return False
        if c.kind in (CK.FUNCTION_DECL, CK.VAR_DECL) and c.storage_class == ci.StorageClass.STATIC and not self.is_function_local(c):
            return False
        p = c.semantic_parent
        while p is not None and p.kind != CK.TRANSLATION_UNIT:
            if p.kind == CK.NAMESPACE and not p.spelling:
                return False  # anonymous namespace
            p = p.semantic_parent
        return True

    def modifiers(self, c) -> list[str]:
        mods = []
        if c.kind == CK.CXX_METHOD:
            if c.is_static_method():
                mods.append("static")
            if c.is_virtual_method():
                mods.append("virtual")
            if c.is_const_method():
                mods.append("const")
            if c.is_pure_virtual_method():
                mods.append("= 0")
        elif c.kind == CK.FUNCTION_DECL and c.storage_class == ci.StorageClass.STATIC:
            mods.append("static")
        if c.kind == CK.CONSTRUCTOR and c.is_explicit_method():
            mods.append("explicit")
        if c.kind in (CK.CXX_METHOD, CK.CONSTRUCTOR, CK.DESTRUCTOR):
            if c.is_deleted_method():
                mods.append("= delete")
            elif c.is_default_method():
                mods.append("= default")
        return mods

    def signature_struct(self, c, depth: int, param_docs: dict[str, str], ret_doc: str | None) -> dict:
        params, tparams = [], []
        for ch in c.get_children():
            if ch.kind == CK.PARM_DECL:
                p: dict = {}
                if ch.spelling:
                    p["name"] = ch.spelling
                p["type"] = self.typeref(ch.type, depth + 1)
                for e in ch.get_children():
                    if e.kind.is_expression() and e.location.file is not None and e.extent.start.file is not None:
                        txt = one_line(self.slice(e.location.file.name, e.extent.start, e.extent.end), 80)
                        if txt:
                            p["default"] = txt
                        break
                if ch.type.spelling.endswith("...") or ch.type.kind == TK.UNEXPOSED and "..." in ch.type.spelling:
                    p["variadic"] = True
                if ch.spelling and ch.spelling in param_docs:
                    p["doc"] = one_line(param_docs[ch.spelling], 300)
                params.append(p)
            elif ch.kind == CK.TEMPLATE_TYPE_PARAMETER:
                tparams.append(f"typename {ch.spelling}" if ch.spelling else "typename")
            elif ch.kind == CK.TEMPLATE_NON_TYPE_PARAMETER:
                tparams.append(one_line(f"{norm_type_text(ch.type.spelling)} {ch.spelling}", 80))
            elif ch.kind == CK.TEMPLATE_TEMPLATE_PARAMETER:
                tparams.append(one_line(f"template <…> class {ch.spelling}", 80))
        ft = c.type
        if ft.kind == TK.FUNCTIONPROTO and ft.is_function_variadic():
            params.append({"type": {"text": "..."}, "variadic": True})
        sig: dict = {"params": params, "returns": []}
        if c.kind not in (CK.CONSTRUCTOR, CK.DESTRUCTOR):
            rt = c.result_type
            if rt.kind != TK.VOID and rt.spelling:
                r: dict = {"type": self.typeref(rt, depth + 1)}
                if ret_doc:
                    r["doc"] = one_line(ret_doc, 300)
                sig["returns"].append(r)
        mods = self.modifiers(c)
        if mods:
            sig["modifiers"] = mods
        if tparams:
            sig["typeParams"] = tparams
        if c.kind in METHOD_KINDS:
            parent = c.semantic_parent
            if parent is not None and parent.kind in RECORD_KINDS:
                recv: dict = {"type": {"text": neutralise(parent.spelling) + (" const" if c.kind == CK.CXX_METHOD and c.is_const_method() else "")}}
                pu = self.ensure(parent, depth + 1)
                if pu:
                    recv["type"]["symbol"] = pu
                sig["receiver"] = recv
        return sig

    def member(self, ch, depth: int) -> dict | None:
        k = ch.kind
        if not ch.spelling or ch.spelling.startswith("__"):
            return None
        acc = ch.access_specifier
        exported = acc not in (ci.AccessSpecifier.PRIVATE, ci.AccessSpecifier.PROTECTED)
        m: dict
        if k == CK.FIELD_DECL:
            m = {"name": neutralise(ch.spelling), "kind": "field", "type": self.typeref(ch.type, depth + 1)}
        elif k in FUNC_KINDS:
            if ch.spelling.startswith("operator") or ch.spelling.startswith("~"):
                return None
            doc, pd, rd = parse_comment(ch.raw_comment)
            m = {"name": ch.spelling, "kind": "constructor" if k == CK.CONSTRUCTOR else "method", "sig": self.signature_struct(ch, depth + 1, pd, rd), "sigText": self.sig_text(ch)}
            if k == CK.CXX_METHOD and ch.is_static_method():
                m["static"] = True
            if doc:
                m["doc"] = one_line(doc[0], 300)
            self._attach(m, ch, depth, exported)
            return m
        elif k == CK.ENUM_CONSTANT_DECL:
            m = {"name": ch.spelling, "kind": "variant", "sigText": str(ch.enum_value)}
            exported = True
        elif k in TYPE_KINDS:
            m = {"name": neutralise(ch.spelling), "kind": "type"}
        elif k == CK.VAR_DECL:
            m = {"name": ch.spelling, "kind": "constant", "type": self.typeref(ch.type, depth + 1), "static": True}
        else:
            return None
        self._attach(m, ch, depth, exported)
        return m

    def _attach(self, m: dict, ch, depth: int, exported: bool) -> None:
        if "doc" not in m:
            b = ch.brief_comment
            if b:
                m["doc"] = one_line(b, 300)
        u = self.ensure(ch, depth + 1)
        if u:
            m["symbol"] = u
        m["exported"] = exported

    def type_info(self, c, depth: int) -> dict:
        if c.kind in (CK.TYPEDEF_DECL, CK.TYPE_ALIAS_DECL, CK.TYPE_ALIAS_TEMPLATE_DECL):
            ut = c.underlying_typedef_type if c.kind != CK.TYPE_ALIAS_TEMPLATE_DECL else None
            info: dict = {"shape": "alias", "members": []}
            if ut is not None:
                info["underlying"] = self.typeref(ut, depth + 1)
                target = self.head_decl(ut)
                if target is not None:
                    tdef = target.get_definition() or target
                    tdef = self.canon(tdef)
                    if tdef.kind in RECORD_KINDS or tdef.kind == CK.ENUM_DECL:
                        inner = self.type_info(tdef, depth)
                        info["shape"] = inner["shape"]
                        info["members"] = inner["members"]
                        if "memberTotal" in inner:
                            info["memberTotal"] = inner["memberTotal"]
                        if "extends" in inner:
                            info["extends"] = inner["extends"]
            return info
        d = c.get_definition() or c
        d = self.canon(d)
        shape = {CK.STRUCT_DECL: "struct", CK.CLASS_DECL: "class", CK.CLASS_TEMPLATE: "class", CK.CLASS_TEMPLATE_PARTIAL_SPECIALIZATION: "class", CK.UNION_DECL: "union", CK.ENUM_DECL: "enum"}.get(d.kind, "other")
        members: list[dict] = []
        seen: set[str] = set()
        total = 0
        bases: list[dict] = []
        tparams: list[str] = []
        for ch in d.get_children():
            k = ch.kind
            if k == CK.CXX_BASE_SPECIFIER:
                bases.append(self.typeref(ch.type, depth + 1))
                continue
            if k == CK.TEMPLATE_TYPE_PARAMETER:
                tparams.append(f"typename {ch.spelling}" if ch.spelling else "typename")
                continue
            if k == CK.TEMPLATE_NON_TYPE_PARAMETER:
                tparams.append(one_line(f"{norm_type_text(ch.type.spelling)} {ch.spelling}", 80))
                continue
            if k not in (CK.FIELD_DECL, CK.ENUM_CONSTANT_DECL, CK.VAR_DECL) and k not in FUNC_KINDS and k not in TYPE_KINDS:
                continue
            if not ch.spelling or ch.spelling.startswith("__") or ch.spelling.startswith("operator") or ch.spelling.startswith("~"):
                continue
            total += 1
            key = ("constructor" if k == CK.CONSTRUCTOR else "method" if k in FUNC_KINDS else "field" if k == CK.FIELD_DECL else "variant" if k == CK.ENUM_CONSTANT_DECL else "type" if k in TYPE_KINDS else "constant") + ":" + ch.spelling
            if key in seen:
                continue  # overloads collapse to the first (memberTotal counts them all)
            if len(members) >= MEMBER_CAP * 2:
                continue  # sorting + the cap happen in the join; keep the walk bounded
            m = self.member(ch, depth)
            if m is None:
                continue
            seen.add(key)
            members.append(m)
        info = {"shape": shape, "members": members, "memberTotal": total}
        if bases:
            info["extends"] = bases
        if tparams:
            info["typeParams"] = tparams
        if d.kind == CK.ENUM_DECL:
            et = d.enum_type
            if et is not None and et.spelling:
                info["underlying"] = {"text": norm_type_text(et.spelling)}
        return info

    def sig_text(self, c) -> str:
        """`ret name(type name, …)` with parameter NAMES (displayname has only types)."""
        parts = []
        for ch in c.get_children():
            if ch.kind == CK.PARM_DECL:
                t = norm_type_text(ch.type.spelling)
                parts.append((t + ("" if t.endswith(("*", "&")) else " ") + ch.spelling) if ch.spelling else t)
        ft = c.type
        if ft.kind == TK.FUNCTIONPROTO and ft.is_function_variadic():
            parts.append("...")
        head = c.spelling if c.kind in (CK.CONSTRUCTOR, CK.DESTRUCTOR) else f"{norm_type_text(c.result_type.spelling)} {c.spelling}"
        tail = " const" if c.kind == CK.CXX_METHOD and c.is_const_method() else ""
        return one_line(f"{head}({', '.join(parts)}){tail}")

    def signature_text(self, c) -> str:
        k = c.kind
        if k in FUNC_KINDS:
            return self.sig_text(c)
        if k == CK.MACRO_DEFINITION:
            toks = [t.spelling for t in c.get_tokens()]
            body = " ".join(toks)
            body = re.sub(r"\s*\(\s*", "(", body, count=1) if self.macro_fn(c) else body
            return one_line("#define " + body)
        if k in (CK.TYPEDEF_DECL, CK.TYPE_ALIAS_DECL):
            return one_line(f"{'typedef' if k == CK.TYPEDEF_DECL else 'using'} {c.spelling} = {norm_type_text(c.underlying_typedef_type.spelling)}")
        if k in RECORD_KINDS or k == CK.ENUM_DECL:
            kw = {CK.STRUCT_DECL: "struct", CK.CLASS_DECL: "class", CK.CLASS_TEMPLATE: "class", CK.CLASS_TEMPLATE_PARTIAL_SPECIALIZATION: "class", CK.UNION_DECL: "union", CK.ENUM_DECL: "enum"}[k]
            return one_line(f"{kw} {c.displayname}")
        if k in VAR_KINDS:
            return one_line(f"{norm_type_text(c.type.spelling)} {c.spelling}")
        if k == CK.ENUM_CONSTANT_DECL:
            return one_line(f"{c.spelling} = {c.enum_value}")
        if k == CK.NAMESPACE:
            return one_line(f"namespace {self.qualified(c)}")
        return one_line(c.displayname or c.spelling)

    def record(self, c, usr: str, depth: int) -> dict:
        k = c.kind
        drec, d = self.def_of(c)
        rec: dict = {
            "id": usr,
            "kind": "function" if k == CK.MACRO_DEFINITION and self.macro_fn(c) else KIND[k],
            "name": neutralise(c.spelling),
            "signature": self.signature_text(c),
            "def": drec,
            "tier": "precise",
        }
        q = self.qualified(c)
        if q != c.spelling:
            rec["qualifiedName"] = q
        doc, pd, rd = parse_comment(d.raw_comment or c.raw_comment) if k != CK.MACRO_DEFINITION else (None, {}, None)
        if doc:
            rec["doc"] = doc
        if k in FUNC_KINDS:
            rec["sig"] = self.signature_struct(d if d.kind == k else c, depth, pd, rd)
        elif k in TYPE_KINDS:
            rec["type"] = self.type_info(c, depth)
        elif k in VAR_KINDS:
            rec["declaredType"] = self.typeref(c.type, depth + 1)
        elif k == CK.ENUM_CONSTANT_DECL:
            parent = c.semantic_parent
            if parent is not None and parent.kind == CK.ENUM_DECL and parent.spelling:
                rec["declaredType"] = {"text": neutralise(parent.spelling)}
                pu = self.ensure(parent, depth + 1)
                if pu:
                    rec["declaredType"]["symbol"] = pu
        if k != CK.MACRO_DEFINITION and k != CK.NAMESPACE:
            rec["exported"] = self.exported(c)
        if k in FUNC_KINDS or k in RECORD_KINDS or k == CK.VAR_DECL:
            if d.kind != k or not d.is_definition():
                rec["_decl"] = True  # declaration only in this TU (merge prefers a TU that sees the definition)
        return rec

    # ---- occurrences
    def spelling_location(self, loc) -> tuple[str, int, int] | None:
        """(file, line, column) where the token is SPELLED: for a macro argument
        that is its real position in the source; for a token of the macro body
        the `#define` line."""
        fobj = ci.c_object_p()
        line = ctypes.c_uint()
        col = ctypes.c_uint()
        off = ctypes.c_uint()
        self._spelling_loc(loc, ctypes.byref(fobj), ctypes.byref(line), ctypes.byref(col), ctypes.byref(off))
        if not fobj:
            return None
        return ci.File(fobj).name, line.value, col.value

    def emit(self, rel: str, c, name: str, usr: str, role: str) -> None:
        loc = c.location
        nb = name.encode("utf-8")
        cands = [(loc.file.name, loc.line, loc.column, rel)]
        sp = self.spelling_location(loc)
        if sp is not None and (sp[0] != loc.file.name or sp[1] != loc.line or sp[2] != loc.column):
            srel = self.target_of(sp[0])
            if srel is not None:
                cands.append((sp[0], sp[1], sp[2], srel))
        for fname, ln, column, frel in cands:
            L = self.lines_of(fname)
            if ln - 1 >= len(L) or ln < 1:
                continue
            line = L[ln - 1]
            b0 = column - 1
            if line[b0 : b0 + len(nb)] != nb:
                # qualified / elaborated spellings: the identifier is the LAST token of the extent
                e = c.extent.end
                if fname == loc.file.name and e.line == ln and e.column - 1 - len(nb) >= 0 and line[e.column - 1 - len(nb) : e.column - 1] == nb:
                    b0 = e.column - 1 - len(nb)
                else:
                    continue
            col = utf16_col(line, b0)
            self.files[frel]["occurrences"].append((ln - 1, col, len(nb.decode("utf-8", "replace").encode("utf-16-le")) // 2, usr, role))
            return
        self.stats["posMismatch"] += 1
        if len(self.mismatch_samples) < 25:
            L = self.lines_of(loc.file.name)
            txt = L[loc.line - 1][loc.column - 1 : loc.column + 29] if loc.line - 1 < len(L) else b""
            self.mismatch_samples.append(f"{rel}:{loc.line}:{loc.column} {c.kind.name} {name!r} role={role} text={txt!r} spelled={sp}")

    def role_of(self, c, r, parent, first_child: bool) -> str:
        k = c.kind
        rk = r.kind
        if k in (CK.TYPE_REF, CK.TEMPLATE_REF):
            return "type"
        if k == CK.NAMESPACE_REF:
            return "ref"
        callee = parent is not None and parent.kind == CK.CALL_EXPR and first_child
        if k == CK.MACRO_INSTANTIATION:
            return "call" if self.macro_fn(r) else "ref"
        if k in (CK.MEMBER_REF_EXPR, CK.MEMBER_REF):
            if rk == CK.FIELD_DECL:
                return "field"
            if rk in FUNC_KINDS:
                return "call" if callee else "ref"
            return "ref"
        if rk in FUNC_KINDS:
            return "call" if callee else "ref"
        if rk in (CK.VAR_DECL, CK.PARM_DECL) and self.is_function_local(r):
            return "local"
        return "ref"

    def target_of(self, fname: str) -> str | None:
        """rel path of a target file; libclang spells includes as written
        (`src/prim/osx/../unix/prim.c`), so match on the normalised path."""
        rel = self.target_cache.get(fname)
        if rel is None and fname not in self.target_cache:
            rel = self.targets.get(fname)
            if rel is None:
                rel = self.targets.get(os.path.normpath(fname))
            self.target_cache[fname] = rel
        return rel

    def walk(self, c, parent, first_child: bool) -> None:
        loc = c.location
        f = loc.file
        if f is None:
            if c.kind != CK.TRANSLATION_UNIT:
                return
        else:
            rel = self.target_of(f.name)
            if rel is None:
                return  # subtree outside the files this TU is responsible for
            self.visit(c, rel, parent, first_child)
        prev = None
        for i, ch in enumerate(c.get_children()):
            self.walk(ch, c, i == 0)
            prev = ch

    def visit(self, c, rel: str, parent, first_child: bool) -> None:
        k = c.kind
        if k in KIND and k.is_declaration() and c.spelling:
            if k == CK.MACRO_DEFINITION and self.macro_builtin(c):
                return
            usr = self.ensure(c, 0)
            if usr is None:
                self.stats["noUsr"] += 1
                return
            if c.spelling.startswith("operator") or c.spelling.startswith("~"):
                return
            self.emit(rel, c, c.spelling, usr, "def")
            if k in ENCLOSING_KINDS and c.is_definition():
                self.files[rel]["enclosing"].append((c.extent.start.line - 1, c.extent.end.line - 1, usr))
            return
        if k == CK.INCLUSION_DIRECTIVE:
            try:
                inc = c.get_included_file()
            except AssertionError:
                inc = None  # header not found on this host (platform-only include)
            spelling = c.spelling
            if not spelling:
                return
            where, path, extra = self.clf.classify(inc.name) if inc is not None else ("stdlib", "$LIBC/" + spelling, {"module": "libc"})
            L = self.lines_of(c.location.file.name)
            if c.location.line - 1 >= len(L):
                return
            line = L[c.location.line - 1]
            sb = spelling.encode()
            angle = line.find(b"<" + sb + b">") >= 0
            i = line.find((b"<" if angle else b'"') + sb + (b">" if angle else b'"'))
            if i < 0:
                return
            # the tokenizer keeps `<stdio.h>` / `"x/y.h"` as ONE string segment: the
            # symbol name must be what the segment shows (angle form verbatim; the
            # quoted form's basename — check-intel accepts a `/`-qualified suffix)
            name = f"<{spelling}>" if angle else os.path.basename(spelling)
            usr = "include:" + path + ("<>" if angle else "")
            if usr not in self.symbols:
                rec = {"id": usr, "kind": "module", "name": name, "signature": f"#include {'<' if angle else chr(34)}{spelling}{'>' if angle else chr(34)}", "def": {"where": where, "path": path, **extra}, "tier": "precise"}
                if where == "stdlib":
                    rec["def"]["module"] = extra.get("module", "libc")
                self.symbols[usr] = rec
            self.files[rel]["occurrences"].append((c.location.line - 1, utf16_col(line, i), len(spelling) + 2, usr, "import"))
            return
        if k in REF_KINDS:
            r = c.referenced
            if r is None or r.location.file is None:
                self.stats["skippedRefs"] += 1
                return
            if k == CK.MACRO_INSTANTIATION and self.macro_builtin(r):
                return
            name = r.spelling
            if not name or name.startswith("operator") or name.startswith("~"):
                return
            if r.kind not in KIND:
                self.stats["skippedRefs"] += 1
                return
            usr = self.ensure(r, 0)
            if usr is None:
                self.stats["noUsr"] += 1
                return
            self.emit(rel, c, name, usr, self.role_of(c, r, parent, first_child))


# --------------------------------------------------------------------------- compile database


def strip_args(args: list[str], file: str) -> list[str]:
    out: list[str] = []
    i = 0
    skip_next = {"-o", "-MF", "-MT", "-MQ", "-arch", "-isysroot", "--sysroot", "-resource-dir", "-target"}
    while i < len(args):
        a = args[i]
        if a in skip_next:
            i += 2
            continue
        if a in ("-c", "-MD", "-MMD", "-MP", "-M", "-MM") or a == file or a.startswith("--sysroot=") or a.startswith("-resource-dir="):
            i += 1
            continue
        if a.startswith("-o") and len(a) > 2 and not a.startswith("-O"):
            i += 1
            continue
        if a.startswith(("-fcolor-diagnostics", "-fdiagnostics-color")):
            i += 1
            continue
        out.append(a)
        i += 1
    return out


def load_compdb(path: str, clone: str) -> list[dict]:
    db = json.load(open(path))
    entries: dict[str, dict] = {}
    for e in db:
        d = e.get("directory", "")
        f = e["file"]
        if not os.path.isabs(f):
            f = os.path.join(d, f)
        f = os.path.normpath(f)
        if not f.startswith(clone.rstrip("/") + "/"):
            continue
        rel = os.path.relpath(f, clone)
        if rel in entries:
            continue
        if "arguments" in e:
            args = list(e["arguments"])[1:]
        else:
            args = shlex.split(e["command"])[1:]
        entries[rel] = {"rel": rel, "file": f, "directory": d, "args": strip_args(args, f)}
    return [entries[k] for k in sorted(entries)]


def lang_of(rel: str, repo_lang: str) -> str:
    ext = os.path.splitext(rel)[1].lower()
    if ext == ".c":
        return "c"
    if ext in (".cc", ".cpp", ".cxx", ".c++", ".hpp", ".hh", ".hxx", ".h++", ".ipp", ".tpp"):
        return "cpp"
    if ext in (".h", ".inc"):
        return repo_lang
    return repo_lang


def nearest_entry(rel: str, entries: list[dict], lang: str, repo_lang: str) -> dict | None:
    best, score = None, -1
    d = os.path.dirname(rel)
    for e in entries:
        el = lang_of(e["rel"], repo_lang)
        s = len(os.path.commonpath([d or ".", os.path.dirname(e["rel"]) or "."]).rstrip("."))
        s = s * 2 + (1 if el == lang else 0)
        if s > score:
            best, score = e, s
    return best


def synth_command(rel: str, clone: str, entries: list[dict], lang: str, repo_lang: str) -> dict:
    base = nearest_entry(rel, entries, lang, repo_lang)
    args = [a for a in (base["args"] if base else []) if not a.startswith("-x")]
    if lang != lang_of(base["rel"], repo_lang) if base else True:
        args = [a for a in args if not a.startswith("-std=")]
    args = ["-x", "c" if lang == "c" else "c++"] + args
    return {"rel": rel, "file": os.path.join(clone, rel), "directory": base["directory"] if base else clone, "args": args, "synth": True}


# --------------------------------------------------------------------------- workers


def init_worker(env: dict, clone: str, build: str, external_dirs: tuple[str, ...], repo_url: str | None, commit: str | None, lang: str) -> None:
    if not ci.Config.loaded:  # forked workers inherit the parent's loaded libclang (Linux); spawned ones (macOS) do not
        ci.Config.set_library_file(env["libclang"])
    _G["env"] = env
    _G["clone"] = clone
    _G["index"] = ci.Index.create()
    _G["clf"] = Classifier(clone, build, env, external_dirs, repo_url, commit)
    _G["lang"] = lang


def common_args(env: dict) -> list[str]:
    extra = ["-resource-dir", env["resourceDir"], "-fparse-all-comments", "-Wno-everything", "-ferror-limit=0"]
    if env.get("sysroot"):
        extra += ["-isysroot", env["sysroot"]]
    return extra


def parse_tu(entry: dict, skip_bodies: bool):
    args = entry["args"] + common_args(_G["env"])
    opts = ci.TranslationUnit.PARSE_DETAILED_PROCESSING_RECORD | PARSE_KEEP_GOING
    if skip_bodies:
        opts |= ci.TranslationUnit.PARSE_SKIP_FUNCTION_BODIES
    cwd = os.getcwd()
    try:
        if entry.get("directory") and os.path.isdir(entry["directory"]):
            os.chdir(entry["directory"])
        return _G["index"].parse(entry["file"], args=args, options=opts)
    finally:
        os.chdir(cwd)


def phase1(job: tuple[int, dict]) -> tuple[int, list[str], int]:
    """(tu index) → included clone-relative paths (sorted, unique), error count"""
    i, entry = job
    try:
        tu = parse_tu(entry, skip_bodies=True)
    except ci.TranslationUnitLoadError as e:
        return i, [], -1
    clone = _G["clone"].rstrip("/") + "/"
    incs = set()
    for inc in tu.get_includes():
        n = inc.include.name
        if n.startswith(clone):
            incs.add(os.path.relpath(n, clone))
    errors = sum(1 for d in tu.diagnostics if d.severity >= ci.Diagnostic.Error)
    return i, sorted(incs), errors


def phase2(job: tuple[int, dict, list[str]]) -> dict:
    i, entry, assigned = job
    t0 = time.time()
    try:
        tu = parse_tu(entry, skip_bodies=False)
    except ci.TranslationUnitLoadError:
        return {"i": i, "error": "parse failed", "files": {}, "symbols": {}, "stats": {}, "ms": 0}
    clone = _G["clone"].rstrip("/") + "/"
    targets = {os.path.join(clone, rel): rel for rel in assigned}
    w = Walker(tu, targets, _G["clf"], _G["lang"])
    try:
        w.walk(tu.cursor, None, True)
    except Exception:  # noqa: BLE001 — report with the traceback, keep the other TUs going
        import traceback

        return {"i": i, "error": "walk failed: " + traceback.format_exc()[-1500:], "files": {}, "symbols": {}, "stats": {}, "ms": 0}
    errors = sum(1 for d in tu.diagnostics if d.severity >= ci.Diagnostic.Error)
    first = [one_line(d.spelling, 160) for d in tu.diagnostics if d.severity >= ci.Diagnostic.Error][:2]
    files = {}
    for rel, d in w.files.items():
        files[rel] = {"occurrences": sorted(set(d["occurrences"])), "enclosing": sorted(set(d["enclosing"])), "tu": entry["rel"], "errors": errors}
    return {"i": i, "files": files, "symbols": {k: v for k, v in w.symbols.items() if v is not None}, "stats": w.stats, "mismatches": w.mismatch_samples, "hostSamples": _G["clf"].host_samples, "roots": [r[0] for r in _G["clf"].roots], "ms": int((time.time() - t0) * 1000), "errors": errors, "firstErrors": first}


# --------------------------------------------------------------------------- stdlib table


def skeleton(rec: dict) -> dict:
    out = {"id": rec["id"], "kind": rec["kind"], "name": rec["name"], "signature": rec.get("qualifiedName") or rec["name"], "def": {"where": "stdlib", "path": "$STDLIB", "module": rec["def"].get("module", "libc")}, "tier": "precise"}
    if rec.get("qualifiedName"):
        out["qualifiedName"] = rec["qualifiedName"]
    if rec["def"].get("url"):
        out["def"]["url"] = rec["def"]["url"]
    return out


def apply_stdlib_table(symbols: dict[str, dict], table: dict[str, dict], version: str) -> dict:
    n_hit = n_skel = 0
    for usr, rec in list(symbols.items()):
        if rec["def"]["where"] != "stdlib":
            continue
        t = table.get(usr)
        if t is not None:
            symbols[usr] = t
            n_hit += 1
        else:
            symbols[usr] = skeleton(rec)
            n_skel += 1
    for usr, t in table.items():
        if usr not in symbols:
            symbols[usr] = t  # structure targets of table records resolve identically on every host
    for rec in symbols.values():
        if rec["def"]["where"] == "stdlib":
            rec["def"]["version"] = version
    return {"stdlibFromTable": n_hit, "stdlibSkeleton": n_skel, "tableSize": len(table)}


# --------------------------------------------------------------------------- main


def cmd_probe(a) -> None:
    env = probe_env()
    if a.write:
        with open(a.write, "w") as fh:
            json.dump(env, fh, indent=2, sort_keys=True)
            fh.write("\n")
    print(json.dumps(env, sort_keys=True))


def cmd_extract(a) -> None:
    t0 = time.time()
    log = open(a.log, "a") if a.log else sys.stderr

    def say(s: str) -> None:
        log.write(s + "\n")
        log.flush()

    env = probe_env()
    clone = os.path.abspath(a.clone)
    files: list[str] = json.load(open(a.files))
    served = set(files)
    ext_dirs = tuple(x if x.endswith("/") else x + "/" for x in (a.external_dirs.split(",") if a.external_dirs else DEFAULT_EXTERNAL_DIRS) if x)
    entries = load_compdb(a.compdb, clone) if os.path.exists(a.compdb) else []
    build = ""
    if entries:
        build = entries[0]["directory"]
    say(f"ccintel: {len(entries)} compile command(s), {len(files)} served file(s), lang={a.lang}, libclang={env['libclangVersion']}")
    by_rel = {e["rel"]: e for e in entries}
    # translation units: every compdb entry (headers may only be reachable through non-served TUs)
    # + a synthesised command for each served SOURCE without an entry
    SRC_EXT = (".c", ".cc", ".cpp", ".cxx", ".c++")
    tus: list[dict] = list(entries)
    for rel in files:
        if rel in by_rel or not rel.lower().endswith(SRC_EXT):
            continue
        tus.append(synth_command(rel, clone, entries, lang_of(rel, a.lang), a.lang))
    tus.sort(key=lambda e: (e.get("synth", False), e["rel"]))
    jobs = max(1, a.jobs)
    ctx = mp.get_context("fork" if platform.system() != "Darwin" else "spawn")
    pool_args = (env, clone, build, ext_dirs, a.repo_url, a.commit, a.lang)
    # phase 1: include lists
    t1 = time.time()
    includes: dict[int, list[str]] = {}
    with ctx.Pool(jobs, initializer=init_worker, initargs=pool_args) as pool:
        for i, incs, errs in pool.imap_unordered(phase1, list(enumerate(tus)), chunksize=1):
            includes[i] = incs
            if errs < 0:
                say(f"  phase1: {tus[i]['rel']} failed to parse")
    say(f"ccintel: phase 1 (includes) {time.time() - t1:.1f}s")
    # assignment: every served file → the FIRST TU (compdb order, synthesised last) that is it or includes it
    assigned: dict[int, list[str]] = {}
    owner: dict[str, int] = {}
    for i, e in enumerate(tus):
        if e["rel"] in served and e["rel"] not in owner:
            owner[e["rel"]] = i
        for rel in includes.get(i, []):
            if rel in served and rel not in owner:
                owner[rel] = i
    for rel, i in owner.items():
        assigned.setdefault(i, []).append(rel)
    orphans = [rel for rel in files if rel not in owner]
    for rel in orphans:  # headers no TU includes: parse standalone
        e = synth_command(rel, clone, entries, lang_of(rel, a.lang), a.lang)
        tus.append(e)
        i = len(tus) - 1
        owner[rel] = i
        assigned[i] = [rel]
    say(f"ccintel: {len(assigned)} TU(s) to walk, {len(orphans)} standalone header(s)")
    # phase 2: walk
    t2 = time.time()
    results: dict[int, dict] = {}
    with ctx.Pool(jobs, initializer=init_worker, initargs=pool_args) as pool:
        job_list = [(i, tus[i], sorted(assigned[i])) for i in sorted(assigned)]
        for res in pool.imap_unordered(phase2, job_list, chunksize=1):
            results[res["i"]] = res
            if res.get("error"):
                say(f"  phase2: {tus[res['i']]['rel']}: {res['error']}")
    say(f"ccintel: phase 2 (walk) {time.time() - t2:.1f}s")
    # merge in TU order (deterministic regardless of worker timing)
    out_files: dict[str, dict] = {}
    symbols: dict[str, dict] = {}
    stats = {"posMismatch": 0, "noUsr": 0, "skippedRefs": 0, "tuErrors": 0, "tusWithErrors": 0, "filesFromSynth": 0}
    per_tu = []
    for i in sorted(results):
        res = results[i]
        for rel, d in res["files"].items():
            if rel not in out_files:
                out_files[rel] = d
                if tus[i].get("synth"):
                    stats["filesFromSynth"] += 1
        for usr, rec in res["symbols"].items():
            prev = symbols.get(usr)
            if prev is None or (prev.get("_decl") and not rec.get("_decl")):
                symbols[usr] = rec
        for k in ("posMismatch", "noUsr", "skippedRefs"):
            stats[k] += res.get("stats", {}).get(k, 0)
        if res.get("hostSamples") and not stats.get("_hostShown"):
            stats["_hostShown"] = 1
            say(f"  unclassified host paths (sample): {res['hostSamples'][:6]} roots={res.get('roots')}")
        if res.get("mismatches") and os.environ.get("CCINTEL_DEBUG"):
            for m in res["mismatches"]:
                say("  mismatch " + m)
        if res.get("errors"):
            stats["tuErrors"] += res["errors"]
            stats["tusWithErrors"] += 1
        per_tu.append({"tu": tus[i]["rel"], "ms": res.get("ms", 0), "errors": res.get("errors", 0), "files": len(res["files"]), "firstErrors": res.get("firstErrors", [])})
    # stdlib: single pinned source
    stdlib_stats = {}
    if a.write_stdlib_table:
        table = {u: r for u, r in symbols.items() if r["def"]["where"] == "stdlib"}
        with open(a.write_stdlib_table, "w") as fh:
            json.dump({"version": 1, "pin": a.stdlib_version, "symbols": {u: table[u] for u in sorted(table)}}, fh, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
            fh.write("\n")
        say(f"ccintel: wrote stdlib table {a.write_stdlib_table} ({len(table)} records)")
    if a.stdlib_table:
        tbl = json.load(open(a.stdlib_table))
        stdlib_stats = apply_stdlib_table(symbols, tbl["symbols"], tbl.get("pin", a.stdlib_version))
    else:
        for rec in symbols.values():
            if rec["def"]["where"] == "stdlib":
                rec["def"]["version"] = a.stdlib_version
    stats.pop("_hostShown", None)
    for rec in symbols.values():
        rec.pop("_decl", None)
    doc = {
        "version": 1,
        "language": a.lang,
        "files": {rel: out_files[rel] for rel in sorted(out_files)},
        "symbols": {u: symbols[u] for u in sorted(symbols)},
        "stats": {**stats, **stdlib_stats, "tus": len(tus), "walked": len(assigned), "symbols": len(symbols), "files": len(out_files), "wallS": round(time.time() - t0, 1), "maxRssMb": int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (2**20 if platform.system() == "Darwin" else 2**10)), "childMaxRssMb": int(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / (2**20 if platform.system() == "Darwin" else 2**10))},
        "perTu": per_tu,
    }
    with open(a.out, "w") as fh:
        json.dump(doc, fh, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
        fh.write("\n")
    say(f"ccintel: {len(out_files)} file(s), {len(symbols)} symbol(s) in {time.time() - t0:.1f}s; stats {json.dumps(doc['stats'])}")


def main() -> None:
    ap = argparse.ArgumentParser(prog="ccintel")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("probe")
    p.add_argument("--write")
    p.set_defaults(fn=cmd_probe)
    e = sub.add_parser("extract")
    e.add_argument("--clone", required=True)
    e.add_argument("--compdb", required=True)
    e.add_argument("--files", required=True)
    e.add_argument("--lang", required=True, choices=["c", "cpp"])
    e.add_argument("--out", required=True)
    e.add_argument("--jobs", type=int, default=4)
    e.add_argument("--external-dirs", default="")
    e.add_argument("--stdlib-table")
    e.add_argument("--write-stdlib-table")
    e.add_argument("--stdlib-version", default="cc-stdlib-table")
    e.add_argument("--repo-url")
    e.add_argument("--commit")
    e.add_argument("--log")
    e.set_defaults(fn=cmd_extract)
    a = ap.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
