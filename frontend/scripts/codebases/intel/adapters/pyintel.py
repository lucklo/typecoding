#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Deterministic signature/doc/definition extraction for stdlib + third-party
Python symbols, run under the PINNED venv interpreter of the codebase (the one
with the project's dependencies installed). Companion of adapters/scip-python.ts.

The repo-level scip-python index carries occurrences for stdlib/site-packages
symbols but SymbolInformation (hover + docstring) only for some of them
(classes/modules/constants of the bundled typeshed, never for functions such as
`json.dumps`, `typing.cast`, `certifi.where`). This helper reprocesses the
dependencies deterministically: it imports the module from the venv, walks the
qualified name, and reports `inspect.signature` + the first docstring paragraph
+ the defining file/line relative to the stdlib or site-packages root. Output
is a pure function of (interpreter, installed packages, input list): sorted,
no absolute paths, memory addresses masked.

v2 (intel-spec-v2 §1–§3) adds STRUCTURE to every description:
  - `sig`: keyword / modifiers (decorators as written) / receiver (self, cls) /
    typeParams / params (name as written incl. `*args`/`**kw`, the `/` and `*`
    markers as pseudo-params, annotation text, default text, per-param doc from
    the docstring) / returns — from the definition's `ast` when the source is
    available (annotations and defaults AS WRITTEN, `from __future__ import
    annotations` handled for free), else from `inspect.signature`
    (C builtins, `__text_signature__`);
  - `type`: shape (class / protocol / enum / record for dataclass, NamedTuple,
    TypedDict / alias) + `extends` (bases as written) + typeParams + members
    (own body for corpus classes; `dir()` + `inspect.getattr_static` for
    stdlib/site-packages classes, dunders skipped except __init__/__call__/
    __enter__/__exit__ (+ async pair), exported first then by name, cap 60);
  - `declaredType` for parameters / fields / variables (annotation as written,
    or the alias target for `X = ...` type aliases);
  - type refs carry either `span` (AST mode, corpus files: [line0, col16,
    endLine0, endCol16] so the caller can resolve the SCIP occurrences at the
    annotation) or `names` (import mode: every identifier resolved through the
    defining module's namespace to its runtime (module, qualname) + kind hint).

Two modes per entry: AST mode (`file` given — the corpus file is parsed, never
imported: unimportable code still gets structure) and import mode (module
imported under the pinned interpreter; the runtime object decides, its source
file — when any — supplies the as-written annotations).

    pyintel.py env                       -> {"python", "stdlibDir", "sitePackages", "dists", "versions"}
    pyintel.py inspect < symbols.json    -> {id: {kind, signature, doc, file, line, dist, version, sig?, type?, declaredType?, exported?, runtime?} | {error}}

symbols.json = [{"id", "module", "qualname", "param"?, "file"?}, ...]
"""
import ast
import dataclasses
import enum
import functools
import importlib
import importlib.metadata as md
import inspect
import io
import json
import os
import re
import sys
import sysconfig
import warnings

MAX_DOC_LINES = 12
MAX_DOC_CHARS = 900
MEMBER_CAP = 60
KEEP_DUNDERS = ("__init__", "__call__", "__enter__", "__exit__", "__aenter__", "__aexit__")
ADDR_RE = re.compile(r" at 0x[0-9a-fA-F]+")
DEF_NODES = (ast.FunctionDef, ast.AsyncFunctionDef)
SCOPE_NODES = (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)
ENUM_BASES = ("Enum", "IntEnum", "StrEnum", "Flag", "IntFlag", "ReprEnum")
RECORD_BASES = ("TypedDict", "NamedTuple")


def env_info() -> dict:
    paths = sysconfig.get_paths()
    dists = {}
    for top, ds in md.packages_distributions().items():
        dists[top] = sorted(ds)
    versions = {}
    for ds in dists.values():
        for d in ds:
            if d not in versions:
                try:
                    versions[d] = md.version(d)
                except md.PackageNotFoundError:
                    pass
    import builtins

    return {
        "builtins": sorted(n for n in dir(builtins) if not n.startswith("_")),
        "stdlibModules": sorted(sys.stdlib_module_names),
        "python": "%d.%d.%d" % sys.version_info[:3],
        "stdlibDir": os.path.realpath(paths["stdlib"]),
        "sitePackages": os.path.realpath(paths["purelib"]),
        "dists": dict(sorted(dists.items())),
        "versions": dict(sorted(versions.items())),
    }


def clean(s: str) -> str:
    return ADDR_RE.sub("", " ".join(s.split()))


def first_paragraphs(doc: str) -> list:
    """cleandoc → paragraphs until MAX_DOC_LINES / MAX_DOC_CHARS (first paragraph first)."""
    text = inspect.cleandoc(doc)
    out = []
    chars = 0
    for para in re.split(r"\n\s*\n", text):
        lines = [l.rstrip() for l in para.split("\n")]
        if out:
            out.append("")
        for l in lines:
            if len(out) >= MAX_DOC_LINES or chars + len(l) > MAX_DOC_CHARS:
                while out and out[-1] == "":
                    out.pop()
                return out
            out.append(l)
            chars += len(l)
    while out and out[-1] == "":
        out.pop()
    return out


def first_doc_line(doc) -> str:
    if not isinstance(doc, str) or not doc.strip():
        return ""
    for l in inspect.cleandoc(doc).split("\n"):
        if l.strip():
            return l.strip()
    return ""


def own_doc(obj) -> str:
    """The object's OWN docstring (never object/type's inherited one for
    classes and data), inherited only for routines/properties."""
    d = getattr(obj, "__doc__", None)
    if isinstance(d, str) and d.strip():
        if inspect.isclass(obj) and d == object.__doc__:
            return ""
        return d
    if inspect.isroutine(obj) or isinstance(obj, property):
        d = inspect.getdoc(obj)
        if isinstance(d, str) and d.strip():
            return d
    return ""


def signature_of_routine(obj, name: str) -> str:
    prefix = "async def " if inspect.iscoroutinefunction(obj) else "def "
    try:
        sig = str(inspect.signature(obj))
        return prefix + name + clean(sig)
    except (ValueError, TypeError):
        pass
    ts = getattr(obj, "__text_signature__", None)
    if isinstance(ts, str):
        ts = ts.replace("$self", "self").replace("$type", "cls").replace("$module, /, ", "").replace("$module, /", "")
        return prefix + name + clean(ts)
    doc = (getattr(obj, "__doc__", None) or "").strip().split("\n")[0]
    if doc.startswith(name + "("):
        return prefix + clean(doc)
    return prefix + name + "(...)"


def own_firstlineno(obj):
    """The object's OWN first line: `__firstlineno__` from the class's own
    __dict__ (never the inherited attribute — `getattr` on a subclass that
    lacks it returns the BASE class's line), else the code object's."""
    if inspect.isclass(obj):
        v = vars(obj).get("__firstlineno__")
        return v if isinstance(v, int) else None
    code = getattr(obj, "__code__", None)
    v = getattr(code, "co_firstlineno", None)
    return v if isinstance(v, int) else None


@functools.lru_cache(maxsize=None)
def _source(path: str):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return fh.read()
    except (OSError, UnicodeDecodeError, ValueError):
        return None


@functools.lru_cache(maxsize=None)
def _parsed(path: str):
    src = _source(path)
    if src is None:
        return None
    try:
        return ast.parse(src, filename=path)
    except (SyntaxError, ValueError):
        return None


def iter_body(body):
    """Statements of a body, descending into `if`/`try`/`with` blocks (module
    level `if TYPE_CHECKING:` and friends) but never into defs."""
    for n in body:
        yield n
        if isinstance(n, ast.If):
            yield from iter_body(n.body)
            yield from iter_body(n.orelse)
        elif isinstance(n, ast.Try):
            yield from iter_body(n.body)
            for h in n.handlers:
                yield from iter_body(h.body)
            yield from iter_body(n.orelse)
            yield from iter_body(n.finalbody)
        elif isinstance(n, (ast.With, ast.AsyncWith)):
            yield from iter_body(n.body)


def assign_names(n) -> list:
    if isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name):
        return [n.target.id]
    if isinstance(n, ast.Assign):
        out = []
        for t in n.targets:
            if isinstance(t, ast.Name):
                out.append(t.id)
            elif isinstance(t, ast.Tuple):
                out.extend(e.id for e in t.elts if isinstance(e, ast.Name))
        return out
    return []


def find_instance_attr(cls: ast.ClassDef, name: str):
    """`self.<name>` assignment inside any method of the class (annotated one
    preferred, else the first in source order)."""
    first = None
    for m in cls.body:
        if not isinstance(m, DEF_NODES):
            continue
        for n in ast.walk(m):
            if isinstance(n, ast.AnnAssign):
                t = n.target
                if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self" and t.attr == name:
                    return n
            elif isinstance(n, ast.Assign) and first is None:
                for t in n.targets:
                    if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self" and t.attr == name:
                        first = n
    return first


def find_def(tree, qualname: str):
    """(node, parent) of the definition named `qualname` (dotted) — a
    class/def, a module/class-level assignment target, or an instance
    attribute assigned in a method. (None, parent) when absent."""
    body = tree.body
    parent = None
    parts = qualname.split(".")
    for i, part in enumerate(parts):
        found = None
        for n in iter_body(body):
            if isinstance(n, SCOPE_NODES) and n.name == part:
                found = n
                break
            if part in assign_names(n):
                found = n
                break
        if found is None and isinstance(parent, ast.ClassDef) and i == len(parts) - 1:
            found = find_instance_attr(parent, part)
        if found is None:
            return None, parent
        if i == len(parts) - 1:
            return found, parent
        if not isinstance(found, SCOPE_NODES):
            return None, parent
        parent = found
        body = found.body
    return None, parent


def ast_line(path: str, qualname: str):
    """Exact 1-based line of the `class`/`def` named `qualname` (dotted) in the
    file at `path`; None when absent."""
    tree = _parsed(path)
    if tree is None or not qualname:
        return None
    node, _ = find_def(tree, qualname)
    if isinstance(node, SCOPE_NODES):
        return node.lineno
    return None


def abs_source_file(obj):
    try:
        f = inspect.getsourcefile(obj) or inspect.getfile(obj)
    except (TypeError, OSError):
        return None
    return os.path.realpath(f) if f else None


def rel_file(obj, env: dict, qualname: str = ""):
    """(relative file, line) of obj's definition, relative to the stdlib or
    site-packages root; (None, None) for C-implemented objects."""
    target = obj
    try:
        target = inspect.unwrap(obj)
    except Exception:  # noqa: BLE001
        pass
    if isinstance(target, property):
        target = target.fget
    try:
        f = inspect.getsourcefile(target) or inspect.getfile(target)
    except (TypeError, OSError):
        return None, None
    if not f:
        return None, None
    f = os.path.realpath(f)
    line = None
    if not inspect.ismodule(target):
        try:
            line = inspect.getsourcelines(target)[1]
        except (OSError, TypeError):
            line = own_firstlineno(target)
        if line is None and qualname and (inspect.isclass(target) or inspect.isroutine(target)):
            line = ast_line(f, qualname)
    for root in (env["sitePackages"], env["stdlibDir"]):
        if f.startswith(root + os.sep):
            return os.path.relpath(f, root).replace(os.sep, "/"), line
    return None, None


def simple_repr(v) -> str:
    if v is None or isinstance(v, (bool, int, float)):
        return repr(v)
    if isinstance(v, (str, bytes)) and len(repr(v)) <= 40:
        return repr(v)
    return ""


# ----------------------------------------------------------------------------
# v2: type refs, structured signatures, type shapes, members
# ----------------------------------------------------------------------------


def utf16_col(line_text: str, byte_col: int) -> int:
    """ast col_offset (UTF-8 bytes) → UTF-16 code units (the tokenizer's unit)."""
    prefix = line_text.encode("utf-8")[:byte_col].decode("utf-8", "replace")
    return len(prefix.encode("utf-16-le")) // 2


def node_text(node, source) -> str:
    """The node AS WRITTEN (source segment, whitespace collapsed) when it sits
    on one line, else ast.unparse (normalised)."""
    seg = None
    if source is not None and getattr(node, "end_lineno", None) == getattr(node, "lineno", None):
        try:
            seg = ast.get_source_segment(source, node)
        except Exception:  # noqa: BLE001
            seg = None
    if seg is None or "\n" in seg:
        try:
            return clean(ast.unparse(node))
        except Exception:  # noqa: BLE001
            return ""
    return clean(seg)


def name_nodes(expr):
    """(dotted name, start byte col, end byte col) of every identifier /
    attribute chain inside a type expression, in source order. String
    annotations (`'Foo'`) are parsed as expressions with +1 offset."""
    out = []

    def dotted(n):
        if isinstance(n, ast.Name):
            return n.id
        if isinstance(n, ast.Attribute):
            base = dotted(n.value)
            return None if base is None else base + "." + n.attr
        return None

    def visit(n, base_col, base_line):
        if isinstance(n, (ast.Name, ast.Attribute)):
            d = dotted(n)
            if d is not None and n.lineno == base_line and n.end_lineno == base_line:
                out.append((d, n.col_offset - base_col, n.end_col_offset - base_col))
                return
            if d is not None:
                return
        if isinstance(n, ast.Constant) and isinstance(n.value, str) and n.lineno == n.end_lineno == base_line:
            try:
                inner = ast.parse(n.value, mode="eval").body
            except SyntaxError:
                return
            # the string body starts one quote after the constant
            quote = 1
            for d, s, e in name_nodes(inner):
                out.append((d, n.col_offset - base_col + quote + s, n.col_offset - base_col + quote + e))
            return
        for c in ast.iter_child_nodes(n):
            visit(c, base_col, base_line)

    visit(expr, getattr(expr, "col_offset", 0), getattr(expr, "lineno", 0))
    return out


def typeref_ast(expr, source, src_lines) -> dict:
    """TypeRef for a corpus-file annotation: text as written + the UTF-16
    span so the caller resolves the SCIP occurrences inside it."""
    if expr is None:
        return None
    text = node_text(expr, source)
    if not text:
        return None
    out = {"text": text}
    if getattr(expr, "end_lineno", None) == expr.lineno and 0 < expr.lineno <= len(src_lines):
        line_text = src_lines[expr.lineno - 1]
        c0 = utf16_col(line_text, expr.col_offset)
        c1 = utf16_col(line_text, expr.end_col_offset)
        out["span"] = [expr.lineno - 1, c0, expr.lineno - 1, c1]
    return out


def runtime_name(obj):
    """(module, qualname, kind hint) of a runtime object a type expression
    names; None when it is not a nameable symbol (TypeVars, instances)."""
    if inspect.ismodule(obj):
        return obj.__name__, "", "module"
    if inspect.isclass(obj):
        return getattr(obj, "__module__", None) or "builtins", obj.__qualname__, "class"
    if inspect.isroutine(obj):
        return getattr(obj, "__module__", None) or "builtins", getattr(obj, "__qualname__", obj.__name__), "function"
    mod = getattr(obj, "__module__", None)
    if mod == "typing":
        name = getattr(obj, "_name", None) or getattr(obj, "__name__", None)
        if isinstance(name, str) and name:
            return "typing", name, "other"
    return None


def typeref_runtime(expr, source, src_lines, globals_) -> dict:
    """TypeRef for a stdlib/site-packages annotation: text as written + every
    identifier resolved through the defining module's globals."""
    if expr is None:
        return None
    text = node_text(expr, source)
    if not text:
        return None
    out = {"text": text}
    if getattr(expr, "end_lineno", None) != expr.lineno or globals_ is None:
        return out
    seg = None
    try:
        seg = ast.get_source_segment(source, expr) if source is not None else None
    except Exception:  # noqa: BLE001
        seg = None
    if seg is None or seg != text:
        # offsets are only valid when the served text IS the source segment
        return out
    names = []
    line_text = src_lines[expr.lineno - 1] if 0 < expr.lineno <= len(src_lines) else ""
    base_b = expr.col_offset
    base16 = utf16_col(line_text, base_b) if line_text else 0
    for dotted, s, e in name_nodes(expr):
        head, *rest = dotted.split(".")
        obj = globals_.get(head)
        if obj is None:
            import builtins

            obj = getattr(builtins, head, None)
        if obj is None:
            continue
        ok = True
        for a in rest:
            try:
                obj = getattr(obj, a)
            except Exception:  # noqa: BLE001
                ok = False
                break
        if not ok:
            continue
        rn = runtime_name(obj)
        if rn is None:
            continue
        s16 = (utf16_col(line_text, base_b + s) - base16) if line_text else s
        e16 = (utf16_col(line_text, base_b + e) - base16) if line_text else e
        names.append({"at": [s16, e16], "module": rn[0], "qualname": rn[1], "hint": rn[2]})
    if names:
        out["names"] = names
    return out


def typeref_text(text: str) -> dict:
    text = clean(text)
    return {"text": text} if text else None


# ---- docstrings: per-parameter docs ----------------------------------------

SPHINX_PARAM_RE = re.compile(r"^\s*:(?:param|parameter|arg|argument|key|keyword)\s+(?:[\w.\[\]| ]+\s+)?(\*{0,2}\w+)\s*:\s*(.*)$")
GOOGLE_HEAD_RE = re.compile(r"^\s*(Args|Arguments|Parameters|Keyword Args|Keyword Arguments|Other Parameters)\s*:\s*$")
GOOGLE_ITEM_RE = re.compile(r"^(\s+)(\*{0,2}\w+)\s*(?:\([^)]*\))?\s*:\s*(.*)$")
NUMPY_HEAD_RE = re.compile(r"^\s*(Parameters|Other Parameters|Keyword Arguments)\s*$")
NUMPY_ITEM_RE = re.compile(r"^(\s*)(\*{0,2}\w+)\s*(?::\s*.*)?$")
MARKDOWN_ITEM_RE = re.compile(r"^\s*[*-]\s+\*\*(\*{0,2}\w+)\*\*\s*[-–—:]\s*(.*)$")


def param_docs(doc) -> dict:
    """{param name: first doc line} from Sphinx `:param x:`, Google `Args:`,
    numpy `Parameters\\n----------` and markdown `* **x** - …` sections."""
    if not isinstance(doc, str) or not doc.strip():
        return {}
    lines = inspect.cleandoc(doc).split("\n")
    out = {}
    i = 0
    while i < len(lines):
        l = lines[i]
        m = SPHINX_PARAM_RE.match(l)
        if m:
            out.setdefault(m.group(1).lstrip("*"), clean(m.group(2)))
            i += 1
            continue
        m = MARKDOWN_ITEM_RE.match(l)
        if m:
            desc = clean(m.group(2))
            i += 1
            while i < len(lines) and lines[i].strip() and not MARKDOWN_ITEM_RE.match(lines[i]) and not lines[i].startswith(("* ", "- ")) and len(desc) < 240:
                desc = clean(desc + " " + lines[i])
                i += 1
            out.setdefault(m.group(1).lstrip("*"), desc)
            continue
        if GOOGLE_HEAD_RE.match(l):
            i += 1
            indent = None
            while i < len(lines):
                t = lines[i]
                if t.strip() == "":
                    i += 1
                    continue
                m = GOOGLE_ITEM_RE.match(t)
                if m is None or (indent is not None and len(m.group(1)) > indent):
                    if indent is None or (len(t) - len(t.lstrip())) <= 0:
                        break
                    i += 1
                    continue
                if indent is None:
                    indent = len(m.group(1))
                if len(m.group(1)) != indent:
                    i += 1
                    continue
                desc = clean(m.group(3))
                i += 1
                while i < len(lines) and lines[i].startswith(" " * (indent + 1)) and lines[i].strip() and len(desc) < 240:
                    desc = clean(desc + " " + lines[i])
                    i += 1
                out.setdefault(m.group(2).lstrip("*"), desc)
            continue
        if NUMPY_HEAD_RE.match(l) and i + 1 < len(lines) and re.match(r"^\s*-{3,}\s*$", lines[i + 1]):
            i += 2
            base = None
            while i < len(lines):
                t = lines[i]
                if t.strip() == "":
                    i += 1
                    continue
                ind = len(t) - len(t.lstrip())
                if base is None:
                    base = ind
                if ind < base or re.match(r"^\s*-{3,}\s*$", lines[i + 1] if i + 1 < len(lines) else ""):
                    break
                m = NUMPY_ITEM_RE.match(t)
                if m and ind == base:
                    names = [n.strip().lstrip("*") for n in m.group(2).split(",")]
                    desc = ""
                    if i + 1 < len(lines) and (len(lines[i + 1]) - len(lines[i + 1].lstrip())) > base:
                        desc = clean(lines[i + 1])
                    for n in names:
                        out.setdefault(n, desc)
                i += 1
            continue
        i += 1
    return {k: v for k, v in out.items() if v}


# ---- structured signatures ---------------------------------------------------

DECORATOR_MODIFIERS = ("staticmethod", "classmethod", "property", "abstractmethod", "overload", "final", "override", "cached_property")


def decorator_names(node) -> list:
    out = []
    for d in node.decorator_list:
        try:
            out.append(clean(ast.unparse(d)))
        except Exception:  # noqa: BLE001
            pass
    return out


def sig_from_ast(fn, source, src_lines, in_class: bool, mk_ref, doc: str = None) -> dict:
    """Structured signature from a def node. `mk_ref(expr)` builds the TypeRef
    (AST-span or runtime-resolved flavour)."""
    a = fn.args
    decos = decorator_names(fn)
    is_static = any(d == "staticmethod" for d in decos)
    keyword = "async def" if isinstance(fn, ast.AsyncFunctionDef) else "def"
    modifiers = [d.split("(")[0] for d in decos if d.split("(")[0].split(".")[-1] in DECORATOR_MODIFIERS or d.endswith(".setter") or d.endswith(".deleter")]
    pdocs = param_docs(doc if doc is not None else ast.get_docstring(fn))
    positional = list(a.posonlyargs) + list(a.args)
    defaults = list(a.defaults)
    default_of = {}
    for arg, d in zip(positional[len(positional) - len(defaults):], defaults):
        default_of[arg.arg] = d
    for arg, d in zip(a.kwonlyargs, a.kw_defaults):
        if d is not None:
            default_of[arg.arg] = d

    def mk_param(arg, prefix=""):
        p = {"name": prefix + arg.arg}
        ref = mk_ref(arg.annotation) if arg.annotation is not None else None
        if ref:
            p["type"] = ref
        d = default_of.get(arg.arg)
        if d is not None and not prefix:
            p["default"] = node_text(d, source)
            p["optional"] = True
        if prefix:
            p["variadic"] = True
        pd = pdocs.get(arg.arg)
        if pd:
            p["doc"] = pd
        return p

    params = []
    receiver = None
    first = positional[0] if positional else None
    if in_class and not is_static and first is not None:
        receiver = mk_param(first)
        positional = positional[1:]
        if a.posonlyargs and first in a.posonlyargs:
            a_posonly = list(a.posonlyargs[1:])
        else:
            a_posonly = list(a.posonlyargs)
    else:
        a_posonly = list(a.posonlyargs)
    for arg in positional:
        params.append(mk_param(arg))
        if a_posonly and arg is a_posonly[-1]:
            params.append({"name": "/"})
    if a.vararg is not None:
        params.append(mk_param(a.vararg, "*"))
    elif a.kwonlyargs:
        params.append({"name": "*"})
    for arg in a.kwonlyargs:
        params.append(mk_param(arg))
    if a.kwarg is not None:
        params.append(mk_param(a.kwarg, "**"))
    returns = []
    if fn.returns is not None:
        ref = mk_ref(fn.returns)
        if ref:
            returns.append({"type": ref})
    out = {"keyword": keyword, "params": params, "returns": returns}
    if modifiers:
        out["modifiers"] = modifiers
    if receiver is not None:
        out["receiver"] = receiver
    tps = [clean(ast.unparse(t)) for t in getattr(fn, "type_params", [])]
    if tps:
        out["typeParams"] = tps
    return out


def sig_from_inspect(obj, in_class: bool, doc: str = "") -> dict:
    """Structured signature from inspect.signature (C builtins, objects
    without source). Annotations via inspect.formatannotation; defaults are
    reprs with addresses masked."""
    try:
        sig = inspect.signature(obj)
    except (ValueError, TypeError):
        return None
    pdocs = param_docs(doc)
    params = []
    receiver = None
    prev_kind = None
    ps = list(sig.parameters.values())
    for i, prm in enumerate(ps):
        if prm.kind is prm.KEYWORD_ONLY and prev_kind is not prm.VAR_POSITIONAL and prev_kind is not prm.KEYWORD_ONLY:
            params.append({"name": "*"})
        p = {}
        if prm.kind is prm.VAR_POSITIONAL:
            p["name"] = "*" + prm.name
            p["variadic"] = True
        elif prm.kind is prm.VAR_KEYWORD:
            p["name"] = "**" + prm.name
            p["variadic"] = True
        else:
            p["name"] = prm.name
        if prm.annotation is not prm.empty:
            ann = prm.annotation if isinstance(prm.annotation, str) else inspect.formatannotation(prm.annotation)
            ref = typeref_text(ann)
            if ref:
                p["type"] = ref
        if prm.default is not prm.empty:
            p["default"] = clean(repr(prm.default))
            p["optional"] = True
        pd = pdocs.get(prm.name)
        if pd:
            p["doc"] = pd
        if i == 0 and in_class and prm.name in ("self", "cls"):
            receiver = p
        else:
            params.append(p)
        if prm.kind is prm.POSITIONAL_ONLY and (i + 1 == len(ps) or ps[i + 1].kind is not prm.POSITIONAL_ONLY) and params:
            params.append({"name": "/"})
        prev_kind = prm.kind
    returns = []
    if sig.return_annotation is not sig.empty:
        ann = sig.return_annotation if isinstance(sig.return_annotation, str) else inspect.formatannotation(sig.return_annotation)
        ref = typeref_text(ann)
        if ref:
            returns.append({"type": ref})
    out = {"keyword": "async def" if inspect.iscoroutinefunction(obj) else "def", "params": params, "returns": returns}
    if receiver is not None:
        out["receiver"] = receiver
    return out


# ---- type shapes -------------------------------------------------------------


def shape_from_ast(cls: ast.ClassDef) -> str:
    decos = [d.split("(")[0].split(".")[-1] for d in decorator_names(cls)]
    if "dataclass" in decos:
        return "record"
    for b in cls.bases:
        try:
            name = ast.unparse(b).split("[")[0].split(".")[-1]
        except Exception:  # noqa: BLE001
            continue
        if name == "Protocol":
            return "protocol"
        if name in ENUM_BASES:
            return "enum"
        if name in RECORD_BASES:
            return "record"
    return "class"


def shape_from_runtime(obj, default: str) -> str:
    try:
        if isinstance(obj, type) and issubclass(obj, enum.Enum):
            return "enum"
    except TypeError:
        pass
    if getattr(obj, "_is_protocol", False) is True:
        return "protocol"
    if dataclasses.is_dataclass(obj):
        return "record"
    if isinstance(obj, type) and issubclass(obj, tuple) and hasattr(obj, "_fields"):
        return "record"
    if isinstance(obj, type) and issubclass(obj, dict) and hasattr(obj, "__total__"):
        return "record"
    return default


def type_from_class_ast(cls: ast.ClassDef, source, src_lines, mk_ref, with_members: bool) -> dict:
    """shape / extends / typeParams (+ own members from the class body when
    `with_members`: methods, class-level assignments, `self.x` attributes)."""
    out = {"shape": shape_from_ast(cls), "members": []}
    ext = []
    for b in cls.bases:
        ref = mk_ref(b)
        if ref:
            ext.append(ref)
    if ext:
        out["extends"] = ext
    tps = [clean(ast.unparse(t)) for t in getattr(cls, "type_params", [])]
    if tps:
        out["typeParams"] = tps
    if not with_members:
        return out
    is_enum = out["shape"] == "enum"
    members = {}
    seen_attrs = set()
    for n in iter_body(cls.body):
        if isinstance(n, DEF_NODES):
            decos = decorator_names(n)
            heads = [d.split("(")[0].split(".")[-1] for d in decos]
            m = {"name": n.name}
            if "property" in heads or "cached_property" in heads or any(d.endswith(".setter") or d.endswith(".deleter") for d in decos):
                if n.name in members:
                    continue  # the getter already made the property
                m["kind"] = "property"
                if n.returns is not None:
                    ref = mk_ref(n.returns)
                    if ref:
                        m["type"] = ref
            else:
                m["kind"] = "constructor" if n.name == "__init__" else "method"
                cdoc = ast.get_docstring(cls) if (n.name == "__init__" and not ast.get_docstring(n)) else None
                m["sig"] = sig_from_ast(n, source, src_lines, True, mk_ref, cdoc)
                if "staticmethod" in heads or "classmethod" in heads:
                    m["static"] = True
            d = first_doc_line(ast.get_docstring(n))
            if d:
                m["doc"] = d
            members.setdefault(n.name, m)
        elif isinstance(n, ast.ClassDef):
            members.setdefault(n.name, {"name": n.name, "kind": "type"})
        elif isinstance(n, (ast.Assign, ast.AnnAssign)):
            for name in assign_names(n):
                if name in members:
                    continue
                m = {"name": name}
                if is_enum and not name.startswith("_"):
                    m["kind"] = "variant"
                elif name.isupper():
                    m["kind"] = "constant"
                else:
                    m["kind"] = "field"
                if isinstance(n, ast.AnnAssign) and n.annotation is not None:
                    ref = mk_ref(n.annotation)
                    if ref:
                        m["type"] = ref
                if n.value is not None:
                    v = node_text(n.value, source)
                    if v and len(v) <= 60:
                        m["sigText"] = "= " + v
                members[name] = m
    for n in iter_body(cls.body):
        if not isinstance(n, DEF_NODES):
            continue
        for s in ast.walk(n):
            if isinstance(s, (ast.Assign, ast.AnnAssign)):
                targets = s.targets if isinstance(s, ast.Assign) else [s.target]
                for t in targets:
                    if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self" and t.attr not in members and t.attr not in seen_attrs:
                        seen_attrs.add(t.attr)
                        m = {"name": t.attr, "kind": "field"}
                        if isinstance(s, ast.AnnAssign) and s.annotation is not None:
                            ref = mk_ref(s.annotation)
                            if ref:
                                m["type"] = ref
                        members[t.attr] = m
    out["members"] = finish_members(list(members.values()))
    out["memberTotal"] = len(members)
    return out


def finish_members(members: list) -> list:
    for m in members:
        m["exported"] = not m["name"].startswith("_")
    members.sort(key=lambda m: (0 if m["exported"] else 1, m["name"]))
    return members[:MEMBER_CAP]


def is_public_member_name(name: str) -> bool:
    if name.startswith("__") and name.endswith("__"):
        return name in KEEP_DUNDERS
    return True


def members_from_runtime(cls, env: dict, mk_ref_for) -> tuple:
    """Members of a stdlib/site-packages class: dir() + getattr_static,
    dunders skipped except the kept ones, members inherited from `object`
    skipped, exported first then by name, capped. Returns (members, total)."""
    members = {}
    annotations = {}
    for k in reversed(getattr(cls, "__mro__", (cls,))):
        ann = vars(k).get("__annotations__")
        if isinstance(ann, dict):
            annotations.update(ann)
    is_enum = False
    try:
        is_enum = issubclass(cls, enum.Enum)
    except TypeError:
        pass
    names = set(n for n in dir(cls) if is_public_member_name(n))
    names.update(n for n in annotations if is_public_member_name(n))
    if is_enum:
        names.update(cls.__members__.keys())
    for name in sorted(names):
        try:
            attr = inspect.getattr_static(cls, name)
        except AttributeError:
            attr = None
        if attr is not None and attr is inspect.getattr_static(object, name, None) and cls is not object:
            continue  # inherited from object
        m = {"name": name}
        if is_enum and name in cls.__members__:
            m["kind"] = "variant"
            v = cls.__members__[name].value
            r = simple_repr(v)
            if r:
                m["sigText"] = "= " + r
            members[name] = m
            continue
        static = False
        if isinstance(attr, (staticmethod, classmethod)):
            static = True
            attr = attr.__func__
        if attr is None and name in annotations:
            m["kind"] = "field"
            ref = typeref_text(annotations[name] if isinstance(annotations[name], str) else inspect.formatannotation(annotations[name]))
            if ref:
                m["type"] = ref
            members[name] = m
            continue
        if isinstance(attr, property) or type(attr).__name__ in ("cached_property", "getset_descriptor", "member_descriptor"):
            m["kind"] = "property"
            fget = getattr(attr, "fget", None) or getattr(attr, "func", None)
            ann = getattr(fget, "__annotations__", {}).get("return") if fget is not None else None
            if ann is not None:
                ref = typeref_text(ann if isinstance(ann, str) else inspect.formatannotation(ann))
                if ref:
                    m["type"] = ref
            d = first_doc_line(own_doc(attr) if isinstance(attr, property) else getattr(attr, "__doc__", None))
            if d:
                m["doc"] = d
            members[name] = m
            continue
        if inspect.isroutine(attr):
            m["kind"] = "constructor" if name == "__init__" else "method"
            if static:
                m["static"] = True
            sig = structured_sig(attr, True, mk_ref_for, cls)
            if sig is not None:
                m["sig"] = sig
            else:
                m["sigText"] = signature_of_routine(attr, name)
            d = first_doc_line(own_doc(attr))
            if d:
                m["doc"] = d
            members[name] = m
            continue
        if inspect.isclass(attr):
            m["kind"] = "type"
            members[name] = m
            continue
        if inspect.ismodule(attr):
            continue
        m["kind"] = "constant" if name.isupper() else "field"
        if name in annotations:
            ref = typeref_text(annotations[name] if isinstance(annotations[name], str) else inspect.formatannotation(annotations[name]))
            if ref:
                m["type"] = ref
        else:
            ref = typeref_text(type(attr).__name__)
            if ref:
                m["type"] = ref
        r = simple_repr(attr)
        if r:
            m["sigText"] = "= " + r
        members[name] = m
    # `self.x` instance attributes from the class's own __init__ source
    src_file = abs_source_file(cls)
    tree = _parsed(src_file) if src_file else None
    if tree is not None:
        node, _ = find_def(tree, cls.__qualname__)
        if isinstance(node, ast.ClassDef):
            source = _source(src_file)
            src_lines = source.split("\n") if source else []
            mk_ref = mk_ref_for(cls)
            own = type_from_class_ast(node, source, src_lines, mk_ref, True)
            for m in own["members"]:
                if m["kind"] == "field" and m["name"] not in members and is_public_member_name(m["name"]):
                    members[m["name"]] = {k: v for k, v in m.items() if k != "exported"}
    total = len(members)
    return finish_members(list(members.values())), total


# ---- runtime helpers ---------------------------------------------------------


def globals_of(obj):
    """The defining module's namespace for resolving annotation names."""
    g = getattr(obj, "__globals__", None)
    if isinstance(g, dict):
        return g
    if isinstance(obj, property) and obj.fget is not None:
        return globals_of(obj.fget)
    f = abs_source_file(obj)
    if f is not None:
        for m in list(sys.modules.values()):
            mf = getattr(m, "__file__", None)
            if mf and os.path.realpath(mf) == f:
                return vars(m)
    modname = getattr(obj, "__module__", None)
    m = sys.modules.get(modname) if modname else None
    return vars(m) if m is not None else None


def source_node(obj, kind):
    """(node, source, src_lines) of a runtime function/class when its source
    is available and the AST node can be located by qualname."""
    try:
        target = inspect.unwrap(obj)
    except Exception:  # noqa: BLE001
        target = obj
    f = abs_source_file(target)
    if f is None:
        return None, None, None
    tree = _parsed(f)
    if tree is None:
        return None, None, None
    node, _ = find_def(tree, getattr(target, "__qualname__", "") or "")
    if node is None or not isinstance(node, kind):
        return None, None, None
    source = _source(f)
    return node, source, source.split("\n") if source else []


def structured_sig(obj, in_class: bool, mk_ref_for, owner=None):
    """Structured signature of a runtime routine: from its source AST when
    available (as written), else from inspect."""
    try:
        target = inspect.unwrap(obj)
    except Exception:  # noqa: BLE001
        target = obj
    node, source, src_lines = source_node(target, DEF_NODES)
    doc = own_doc(obj)
    if not doc and getattr(target, "__name__", "") == "__init__" and owner is not None:
        doc = own_doc(owner)  # httpx-style: the class docstring documents __init__'s parameters
    if node is not None:
        g = globals_of(target)
        mk_ref = lambda e, _g=g, _s=source, _l=src_lines: typeref_runtime(e, _s, _l, _g)  # noqa: E731
        return sig_from_ast(node, source, src_lines, in_class, mk_ref, doc)
    return sig_from_inspect(obj, in_class, doc)


def mk_ref_for(obj):
    """A TypeRef builder bound to `obj`'s defining module namespace."""
    g = globals_of(obj)

    def mk(expr, _g=g):
        node = expr
        src = None
        lines = []
        f = abs_source_file(obj)
        if f is not None:
            src = _source(f)
            lines = src.split("\n") if src else []
        return typeref_runtime(node, src, lines, _g)

    return mk


def type_from_runtime(obj, env: dict) -> dict:
    node, source, src_lines = source_node(obj, ast.ClassDef)
    if node is not None:
        g = globals_of(obj)
        mk_ref = lambda e, _g=g, _s=source, _l=src_lines: typeref_runtime(e, _s, _l, _g)  # noqa: E731
        out = type_from_class_ast(node, source, src_lines, mk_ref, False)
    else:
        out = {"shape": "class", "members": []}
        ext = []
        for b in getattr(obj, "__bases__", ()):
            if b is object:
                continue
            ref = typeref_text(b.__qualname__)
            if ref:
                rn = runtime_name(b)
                if rn is not None:
                    ref["names"] = [{"at": [0, len(ref["text"])], "module": rn[0], "qualname": rn[1], "hint": rn[2]}]
                ext.append(ref)
        if ext:
            out["extends"] = ext
    out["shape"] = shape_from_runtime(obj, out["shape"])
    members, total = members_from_runtime(obj, env, mk_ref_for)
    out["members"] = members
    out["memberTotal"] = total
    return out


def declared_type_runtime(obj, parent, name):
    """declaredType of a runtime data attribute / property from annotations."""
    if isinstance(obj, property):
        fget = obj.fget
        ann = getattr(fget, "__annotations__", {}).get("return") if fget is not None else None
        if ann is not None:
            node, source, src_lines = source_node(fget, DEF_NODES)
            if node is not None and node.returns is not None:
                return typeref_runtime(node.returns, source, src_lines, globals_of(fget))
            return typeref_text(ann if isinstance(ann, str) else inspect.formatannotation(ann))
        return None
    holder = parent if parent is not None else None
    ann = None
    if holder is not None:
        for k in getattr(holder, "__mro__", (holder,)) if inspect.isclass(holder) else (holder,):
            a = vars(k).get("__annotations__") if hasattr(k, "__dict__") else None
            if isinstance(a, dict) and name in a:
                ann = a[name]
                break
    if ann is not None:
        return typeref_text(ann if isinstance(ann, str) else inspect.formatannotation(ann))
    if obj is not None and not inspect.isclass(obj) and not inspect.isroutine(obj) and not inspect.ismodule(obj):
        return typeref_text(type(obj).__name__)
    return None


# ---- AST mode (corpus files) -------------------------------------------------


def describe_ast(entry: dict, env: dict) -> dict:
    path = entry["file"]
    tree = _parsed(path)
    source = _source(path)
    if tree is None or source is None:
        return {"error": "unparseable source %s" % os.path.basename(path)}
    src_lines = source.split("\n")
    qualname = entry.get("qualname", "")
    param = entry.get("param")
    mk_ref = lambda e, _s=source, _l=src_lines: typeref_ast(e, _s, _l)  # noqa: E731
    if not qualname:
        return {"kind": "module", "exported": True}
    node, parent = find_def(tree, qualname)
    if node is None:
        return {"error": "not found in ast: %s" % qualname}
    name = qualname.split(".")[-1]
    out = {"exported": not name.startswith("_")}
    if param is not None:
        if not isinstance(node, DEF_NODES):
            return {"error": "parameter of a non-def %s" % qualname}
        a = node.args
        for arg in list(a.posonlyargs) + list(a.args) + list(a.kwonlyargs) + [x for x in (a.vararg, a.kwarg) if x is not None]:
            if arg.arg == param:
                out["kind"] = "parameter"
                out["exported"] = False
                ref = mk_ref(arg.annotation) if arg.annotation is not None else None
                if ref:
                    out["declaredType"] = ref
                sig = sig_from_ast(node, source, src_lines, isinstance(parent, ast.ClassDef), mk_ref)
                for p in sig["params"] + ([sig["receiver"]] if "receiver" in sig else []):
                    if p.get("name", "").lstrip("*") == param and "default" in p:
                        out["default"] = p["default"]
                pd = param_docs(ast.get_docstring(node)).get(param)
                if pd:
                    out["paramDoc"] = pd
                return out
        return {"error": "parameter %s not found" % param}
    if isinstance(node, DEF_NODES):
        in_class = isinstance(parent, ast.ClassDef)
        decos = decorator_names(node)
        heads = [d.split("(")[0].split(".")[-1] for d in decos]
        out["kind"] = "method" if in_class else "function"
        if in_class and ("property" in heads or "cached_property" in heads or any(d.endswith(".setter") or d.endswith(".deleter") for d in decos)):
            out["memberKind"] = "property"
            if node.returns is not None:
                ref = mk_ref(node.returns)
                if ref:
                    out["declaredType"] = ref
        elif in_class and node.name == "__init__":
            out["memberKind"] = "constructor"
        if "staticmethod" in heads or "classmethod" in heads:
            out["static"] = True
        cdoc = ast.get_docstring(parent) if (in_class and node.name == "__init__" and not ast.get_docstring(node)) else None
        out["sig"] = sig_from_ast(node, source, src_lines, in_class, mk_ref, cdoc)
        out["line"] = node.lineno
        return out
    if isinstance(node, ast.ClassDef):
        out["kind"] = "class"
        out["type"] = type_from_class_ast(node, source, src_lines, mk_ref, True)
        out["line"] = node.lineno
        return out
    # assignment: module/class-level variable, constant, alias; instance attr
    ann = getattr(node, "annotation", None) if isinstance(node, ast.AnnAssign) else None
    if ann is not None:
        ref = mk_ref(ann)
        if ref:
            out["declaredType"] = ref
    value = getattr(node, "value", None)
    if value is not None:
        v = node_text(value, source)
        if v:
            out["initializer"] = v[:120]
        ref = mk_ref(value)
        if ref and ann is None:
            out["alias"] = ref
    out["kind"] = "variable"
    return out


# ---- import mode -------------------------------------------------------------


def describe(entry: dict, env: dict) -> dict:
    if entry.get("file"):
        return describe_ast(entry, env)
    module_name = entry["module"]
    qualname = entry.get("qualname", "")
    param = entry.get("param")
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        sys.stdout, real_out = io.StringIO(), sys.stdout  # imports must not print
        try:
            mod = importlib.import_module(module_name)
        finally:
            sys.stdout = real_out
    obj = mod
    parent = None
    parts = [p for p in qualname.split(".") if p]
    name = parts[-1] if parts else module_name.split(".")[-1]
    out = {}
    instance_attr = False
    for i, p in enumerate(parts):
        parent = obj
        try:
            obj = inspect.getattr_static(obj, p)
        except AttributeError:
            try:
                obj = getattr(obj, p)
            except AttributeError:
                # typeshed attributes names to the module that re-exports them
                # (builtins.Iterable, typing.AsyncGenerator.__anext__): follow
                # the runtime home deterministically
                fallback = None
                if i == 0 and module_name in ("builtins", "typing"):
                    for home in ("typing", "collections.abc"):
                        hm = importlib.import_module(home)
                        if hasattr(hm, p):
                            fallback = getattr(hm, p)
                            break
                elif hasattr(parent, "__origin__") and hasattr(parent.__origin__, p):
                    fallback = getattr(parent.__origin__, p)  # typing.AsyncGenerator → collections.abc
                elif inspect.isclass(parent) and i == len(parts) - 1:
                    # instance attribute assigned in __init__: a field of the class
                    instance_attr = True
                    obj = None
                    break
                if fallback is None:
                    raise
                obj = fallback
        if isinstance(obj, (classmethod, staticmethod)):
            obj = obj.__func__
    out["exported"] = not name.startswith("_")
    if instance_attr and param is None:
        out["kind"] = "field"
        out["signature"] = name
        out["doc"] = []
        f, line = rel_file(parent, env)
        if f:
            out["file"] = f
            if line:
                out["line"] = line
        top = module_name.split(".")[0]
        for d in env["dists"].get(top, []):
            out["dist"] = d
            ver = env["versions"].get(d)
            if ver:
                out["version"] = ver
            break
        # the annotation of `self.<name>` in the class's own source
        node, source, src_lines = source_node(parent, ast.ClassDef)
        if node is not None:
            attr = find_instance_attr(node, name)
            if isinstance(attr, ast.AnnAssign):
                ref = typeref_runtime(attr.annotation, source, src_lines, globals_of(parent))
                if ref:
                    out["declaredType"] = ref
        return out
    top = module_name.split(".")[0]
    dist = None
    for d in env["dists"].get(top, []):
        dist = d
        break
    if dist is not None:
        out["dist"] = dist
        ver = env["versions"].get(dist)
        if ver:
            out["version"] = ver
    if param is not None:
        target = obj
        if inspect.isclass(target):
            target = target.__init__
        try:
            sig = inspect.signature(target)
        except (ValueError, TypeError):
            return {"error": "no signature for parameter %s" % param, **out}
        prm = sig.parameters.get(param)
        if prm is None:
            return {"error": "parameter %s not found" % param, **out}
        out.update({"kind": "parameter", "signature": clean(str(prm)), "doc": [], "exported": False})
        f, line = rel_file(target, env)
        if f:
            out["file"] = f
            if line:
                out["line"] = line
        ssig = structured_sig(target, inspect.isclass(obj) or (parent is not None and inspect.isclass(parent)), mk_ref_for)
        if ssig is not None:
            for p in ssig["params"] + ([ssig["receiver"]] if "receiver" in ssig else []):
                if p.get("name", "").lstrip("*") == param:
                    if "type" in p:
                        out["declaredType"] = p["type"]
                    if "default" in p:
                        out["default"] = p["default"]
                    if "doc" in p:
                        out["paramDoc"] = p["doc"]
        return out
    origin = getattr(obj, "__origin__", None)
    if module_name == "typing" and inspect.isclass(origin) and not inspect.isclass(obj):
        obj = origin  # typing.Mapping → collections.abc.Mapping: the class it aliases
    rn = runtime_name(obj) if not inspect.ismodule(obj) else None
    if rn is not None and rn[1]:
        out["runtime"] = {"module": rn[0], "qualname": rn[1]}
    if inspect.ismodule(obj):
        out["kind"] = "module"
        out["signature"] = "module " + obj.__name__
    elif inspect.isclass(obj):
        out["kind"] = "class"
        bases = [b.__name__ for b in obj.__bases__ if b is not object]
        out["signature"] = "class %s(%s)" % (name, ", ".join(bases)) if bases else "class %s" % name
        try:
            out["type"] = type_from_runtime(obj, env)
        except Exception as ex:  # noqa: BLE001
            out["typeError"] = "%s: %s" % (type(ex).__name__, clean(str(ex))[:120])
    elif isinstance(obj, property):
        out["kind"] = "field"
        out["memberKind"] = "property"
        ann = ""
        try:
            ra = inspect.signature(obj.fget).return_annotation if obj.fget else inspect.Signature.empty
            if ra is not inspect.Signature.empty:
                ann = ra if isinstance(ra, str) else getattr(ra, "__name__", repr(ra))
        except (ValueError, TypeError):
            pass
        out["signature"] = "@property %s%s" % (name, (": " + clean(ann)) if ann else "")
        ref = declared_type_runtime(obj, parent, name)
        if ref:
            out["declaredType"] = ref
    elif inspect.isroutine(obj):
        in_class = parent is not None and inspect.isclass(parent)
        out["kind"] = "method" if in_class else "function"
        if in_class and name == "__init__":
            out["memberKind"] = "constructor"
        out["signature"] = signature_of_routine(obj, name)
        try:
            sig = structured_sig(obj, in_class, mk_ref_for, parent if in_class else None)
            if sig is not None:
                out["sig"] = sig
        except Exception as ex:  # noqa: BLE001
            out["sigError"] = "%s: %s" % (type(ex).__name__, clean(str(ex))[:120])
    else:
        out["kind"] = "constant" if name.isupper() else ("field" if parent is not None and inspect.isclass(parent) else "variable")
        tn = type(obj).__name__
        r = simple_repr(obj)
        out["signature"] = "%s: %s%s" % (name, tn, (" = " + r) if r else "")
        ref = declared_type_runtime(obj, parent if parent is not None else mod, name)
        if ref:
            out["declaredType"] = ref
    doc = ""
    if inspect.ismodule(obj) or inspect.isclass(obj) or isinstance(obj, property) or inspect.isroutine(obj):
        doc = own_doc(obj)
    out["doc"] = first_paragraphs(doc) if doc else []
    holder = obj if (inspect.ismodule(obj) or inspect.isclass(obj) or isinstance(obj, property) or inspect.isroutine(obj)) else mod
    f, line = rel_file(holder, env, qualname if holder is obj else "")
    if (
        (inspect.isclass(obj) or inspect.isroutine(obj))
        and getattr(obj, "__module__", None) != module_name
        and getattr(mod, parts[0], None) is not None
    ):
        # packages that rewrite `__module__` to their public name (httpcore does
        # `Class.__module__ = "httpcore"`) make inspect point at __init__.py; the
        # indexer's module is where the source really is. A line inspect found
        # in ANOTHER file (or inherited from a base class) is never carried
        # over: the line is the exact `class`/`def` position in the module's
        # own source, or absent.
        mf, _ = rel_file(mod, env)
        if mf:
            f = mf
            mod_abs = abs_source_file(mod)
            obj_abs = abs_source_file(inspect.unwrap(obj))
            if mod_abs is not None and obj_abs == mod_abs:
                try:
                    line = inspect.getsourcelines(inspect.unwrap(obj))[1]
                except (OSError, TypeError):
                    line = own_firstlineno(inspect.unwrap(obj))
            else:
                line = None
            if line is None and mod_abs is not None:
                line = ast_line(mod_abs, qualname)
    if f:
        out["file"] = f
        if line and holder is not mod:
            out["line"] = line
    return out


def main() -> None:
    mode = sys.argv[1] if len(sys.argv) > 1 else "env"
    env = env_info()
    if mode == "env":
        print(json.dumps(env, sort_keys=True))
        return
    entries = json.load(sys.stdin)
    results = {}
    for e in entries:
        try:
            results[e["id"]] = describe(e, env)
        except Exception as ex:  # noqa: BLE001 — recorded as a gap, never hidden
            results[e["id"]] = {"error": "%s: %s" % (type(ex).__name__, clean(str(ex))[:160])}
    print(json.dumps(dict(sorted(results.items())), sort_keys=True))


if __name__ == "__main__":
    main()
