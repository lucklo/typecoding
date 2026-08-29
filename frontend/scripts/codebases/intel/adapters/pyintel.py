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

    pyintel.py env                       -> {"python", "stdlibDir", "sitePackages", "dists", "versions"}
    pyintel.py inspect < symbols.json    -> {id: {kind, signature, doc, file, line, dist, version} | {error}}

symbols.json = [{"id", "module", "qualname", "param"?}, ...]
"""
import ast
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
ADDR_RE = re.compile(r" at 0x[0-9a-fA-F]+")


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
def _parsed(path: str):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return ast.parse(fh.read(), filename=path)
    except (OSError, SyntaxError, UnicodeDecodeError, ValueError):
        return None


def ast_line(path: str, qualname: str):
    """Exact 1-based line of the `class`/`def` named `qualname` (dotted) in the
    file at `path`, walking nested bodies; None when absent. Deterministic
    source lookup, used when inspect cannot name the line itself."""
    tree = _parsed(path)
    if tree is None or not qualname:
        return None
    body = tree.body
    parts = qualname.split(".")
    for i, part in enumerate(parts):
        node = None
        for n in body:
            if isinstance(n, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == part:
                node = n
                break
        if node is None:
            return None
        if i == len(parts) - 1:
            return node.lineno
        body = node.body
    return None


def abs_source_file(obj):
    try:
        f = inspect.getsourcefile(obj) or inspect.getfile(obj)
    except (TypeError, OSError):
        return None
    return os.path.realpath(f) if f else None


def rel_file(obj, env: dict, qualname: str = ""):
    """(relative file, line) of obj's definition, relative to the stdlib or
    site-packages root; (None, None) for C-implemented objects. `qualname`
    (dotted, relative to the module) enables the exact AST lookup when inspect
    has no own line for the object."""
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


def describe(entry: dict, env: dict) -> dict:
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
        out.update({"kind": "parameter", "signature": clean(str(prm)), "doc": []})
        f, line = rel_file(target, env)
        if f:
            out["file"] = f
            if line:
                out["line"] = line
        return out
    if inspect.ismodule(obj):
        out["kind"] = "module"
        out["signature"] = "module " + obj.__name__
    elif inspect.isclass(obj):
        out["kind"] = "class"
        bases = [b.__name__ for b in obj.__bases__ if b is not object]
        out["signature"] = "class %s(%s)" % (name, ", ".join(bases)) if bases else "class %s" % name
    elif isinstance(obj, property):
        out["kind"] = "field"
        ann = ""
        try:
            ra = inspect.signature(obj.fget).return_annotation if obj.fget else inspect.Signature.empty
            if ra is not inspect.Signature.empty:
                ann = ra if isinstance(ra, str) else getattr(ra, "__name__", repr(ra))
        except (ValueError, TypeError):
            pass
        out["signature"] = "@property %s%s" % (name, (": " + clean(ann)) if ann else "")
    elif inspect.isroutine(obj):
        out["kind"] = "method" if (parent is not None and inspect.isclass(parent)) else "function"
        out["signature"] = signature_of_routine(obj, name)
    else:
        out["kind"] = "constant" if name.isupper() else ("field" if parent is not None and inspect.isclass(parent) else "variable")
        tn = type(obj).__name__
        r = simple_repr(obj)
        out["signature"] = "%s: %s%s" % (name, tn, (" = " + r) if r else "")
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
