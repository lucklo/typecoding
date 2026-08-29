#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""pyintel — the Python source-set program of the intel v3 pipeline (intel-per-language-sources plan, python row).

Sources (all deterministic, all ingest-time, no project code is ever imported):
  * scip-python 0.6.6 (run by the TypeScript adapter) — occurrences + symbol identity;
  * griffe 2.2.0, STATIC (`allow_inspection=False`) — structured signatures (kind / default /
    annotation with resolved names), docstring sections → per-parameter docs, class shape,
    bases, members incl. inherited (MRO), definition file:line — for the corpus (clone), the
    installed dependencies (site-packages of the per-repo venv), the pure-Python stdlib
    (the pinned interpreter's lib/python3.13) and typeshed stubs (scip-python's bundle) for
    builtins / C modules;
  * the pinned interpreter — `env` (distribution versions, stdlib module names, roots) and
    `cdocs` (docstrings of C-implemented stdlib objects; imports STDLIB modules only);
  * pyright-langserver 1.1.411 — `hover` for the inferred type of unannotated locals
    (`with … as client`, `for x in …`, `x = f()`), the v2 defect D2.

Sub-commands (every output is sorted, relative-path-only, a pure function of its inputs):
  pyintel.py env                                      (under the PROJECT venv python) → env.json
  pyintel.py structure --clone C --env env.json --names names.json --typeshed TS
                       [--parser google|sphinx|numpy|auto] --out structure.json     (tools venv python)
  pyintel.py cdocs --names cdocs.json --out cdocs.json                                (tools venv python)
  pyintel.py hover --clone C --python <project venv python> --server <pyright-langserver>
                   --positions positions.json --out hover.json                        (any python 3)

names.json  = {"files": [served repo-relative paths], "names": [{"module", "qualname", "param"?}]}
structure.json = {"<module> <qualname>[ (<param>)]": Describe}   (see `describe_object`)
positions.json = [{"path", "line", "col", "name"}]  (0-based line, UTF-16 col of the identifier)
hover.json = {"<path>:<line>:<col>": {"kind": "variable|parameter", "type": "Client"}}
"""
from __future__ import annotations

import argparse
import inspect
import json
import logging
import os
import re
import subprocess
import sys
import sysconfig
from pathlib import Path

MAX_DOC_LINES = 12
MAX_DOC_CHARS = 900
MEMBER_CAP = 60
KEEP_DUNDERS = ("__init__", "__new__", "__call__", "__enter__", "__exit__", "__aenter__", "__aexit__", "__getitem__", "__iter__", "__next__", "__anext__", "__len__")
ENUM_BASES = ("Enum", "IntEnum", "StrEnum", "Flag", "IntFlag", "ReprEnum")
RECORD_BASES = ("TypedDict", "NamedTuple")
MODIFIER_DECORATORS = ("staticmethod", "classmethod", "property", "abstractmethod", "overload", "final", "override", "cached_property", "contextmanager", "asynccontextmanager")
SPHINX_PARAM_RE = re.compile(r"^\s*:param\s+(?:[\w.\[\], |]+\s+)?(\*{0,2}\w+)\s*:\s*(.*)$")
MARKDOWN_ITEM_RE = re.compile(r"^\s*[*-]\s+\*\*(\*{0,2}\w+)\*\*\s*[-–:]\s*(.*)$")


# ----------------------------------------------------------------------------- shared helpers

def clean(s: str) -> str:
    return " ".join(str(s).split())


def first_paragraphs(doc: str | None) -> list[str]:
    """cleandoc → lines, first paragraph first, ≤ MAX_DOC_LINES / MAX_DOC_CHARS."""
    if not isinstance(doc, str) or not doc.strip():
        return []
    text = inspect.cleandoc(doc)
    out: list[str] = []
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


def first_doc_line(doc: str | None) -> str:
    if not isinstance(doc, str):
        return ""
    for l in inspect.cleandoc(doc).split("\n"):
        if l.strip():
            return l.strip()
    return ""


def markdown_param_docs(doc: str | None) -> dict[str, str]:
    """httpx-style `**Parameters:**\\n* **name** - text` lists and Sphinx `:param x:` lines →
    {name: first doc line}; the docstring styles griffe parses (google/numpy/sphinx sections)
    are handled by griffe itself, this is the fallback for conventions it does not know."""
    if not isinstance(doc, str) or not doc.strip():
        return {}
    out: dict[str, str] = {}
    lines = inspect.cleandoc(doc).split("\n")
    i = 0
    while i < len(lines):
        m = MARKDOWN_ITEM_RE.match(lines[i]) or SPHINX_PARAM_RE.match(lines[i])
        if m:
            desc = clean(m.group(2))
            i += 1
            while i < len(lines) and lines[i].strip() and not MARKDOWN_ITEM_RE.match(lines[i]) \
                    and not SPHINX_PARAM_RE.match(lines[i]) and not lines[i].lstrip().startswith(("* ", "- ", ":")) and len(desc) < 240:
                desc = clean(desc + " " + lines[i])
                i += 1
            if desc:
                out.setdefault(m.group(1).lstrip("*"), desc)
            continue
        i += 1
    return out


def is_public_member_name(name: str) -> bool:
    if name.startswith("__") and name.endswith("__"):
        return name in KEEP_DUNDERS
    return True


# ----------------------------------------------------------------------------- env

def cmd_env(_args) -> None:
    import importlib.metadata as md
    import builtins

    paths = sysconfig.get_paths()
    dists: dict[str, list[str]] = {}
    for top, ds in md.packages_distributions().items():
        dists[top] = sorted(ds)
    versions: dict[str, str] = {}
    for ds in dists.values():
        for d in ds:
            if d not in versions:
                try:
                    versions[d] = md.version(d)
                except md.PackageNotFoundError:
                    pass
    out = {
        "builtins": sorted(n for n in dir(builtins) if not n.startswith("_")),
        # `_typeshed` (typeshed-only helper stubs: `_typeshed.wsgi.WSGIApplication`) is stdlib for
        # every consumer: classification, urls, griffe stub lookups
        "stdlibModules": sorted(set(sys.stdlib_module_names) | {"_typeshed"}),
        "python": "%d.%d.%d" % sys.version_info[:3],
        "stdlibDir": os.path.realpath(paths["stdlib"]),
        "sitePackages": os.path.realpath(paths["purelib"]),
        "dists": dict(sorted(dists.items())),
        "versions": dict(sorted(versions.items())),
    }
    json.dump(out, sys.stdout, indent=1, sort_keys=True)
    sys.stdout.write("\n")


# ----------------------------------------------------------------------------- structure (griffe)

class StubGriffeLoader:
    """`griffe.GriffeLoader` for the typeshed bundle: every stub is run through
    `prune_stub_source()` before griffe visits it, so the `sys.version_info` / `sys.platform`
    arm that is live for the pinned interpreter wins instead of the textually last one.
    Built lazily as a subclass so the module imports without griffe on the PATH."""

    _cls = None

    @classmethod
    def make(cls, griffe, stats: dict, **kwargs):
        if cls._cls is None:
            class _Loader(griffe.GriffeLoader):  # noqa: N801
                prune_stats: dict = {}

                def _visit_module(self, module_name, module_path, parent=None):
                    code = module_path.read_text(encoding="utf-8-sig")
                    if self.store_source:
                        self.lines_collection[module_path] = code.splitlines(keepends=False)
                    return griffe.visit(
                        module_name,
                        filepath=module_path,
                        code=prune_stub_source(code, self.prune_stats),
                        extensions=self.extensions,
                        parent=parent,
                        docstring_parser=self.docstring_parser,
                        docstring_options=self.docstring_options,
                        lines_collection=self.lines_collection,
                        modules_collection=self.modules_collection,
                    )

            cls._cls = _Loader
        loader = cls._cls(**kwargs)
        loader.prune_stats = stats
        return loader


class Structure:
    def __init__(self, clone: Path, env: dict, typeshed: Path, parser: str, files: list[str]) -> None:
        import griffe

        self.g = griffe
        self.prune_stats: dict = {}
        self.clone = clone.resolve()
        self.env = env
        self.typeshed = typeshed.resolve()
        self.stdlib_dir = Path(env["stdlibDir"]).resolve()
        self.site = Path(env["sitePackages"]).resolve()
        self.stdlib_modules = set(env["stdlibModules"]) | {"builtins"}
        self.files = files
        self.corpus_roots, self.module_of_file = self._corpus_layout(files)
        self.corpus_tops = {m.split(".")[0] for m in self.module_of_file.values()}
        # corpus roots first (src/lib layouts), then the clone, then the deps, then the pure-Python stdlib
        search = [str(self.clone / r) if r else str(self.clone) for r in self.corpus_roots]
        if str(self.clone) not in search:
            search.append(str(self.clone))
        search += [str(self.site), str(self.stdlib_dir)]
        dp = griffe.Parser(parser) if parser != "auto" else "auto"
        self.src = griffe.GriffeLoader(search_paths=search, docstring_parser=dp, allow_inspection=False, force_inspection=False)
        # the same parser for stubs (they carry no docstrings anyway); the stub loader prunes
        # dead `sys.version_info` / `sys.platform` arms for the pin before visiting
        self.stub = StubGriffeLoader.make(griffe, self.prune_stats, search_paths=[str(self.typeshed)],
                                          docstring_parser=dp, allow_inspection=False, force_inspection=False)
        self.loaded: dict[str, bool] = {}
        self.stub_loaded: dict[str, bool] = {}
        self.wildcards_done: set[str] = set()
        self._prime_stubs()
        self.out: dict[str, dict] = {}
        self.pending: list[tuple[str, str]] = []
        self.stats = {"requested": 0, "described": 0, "unresolved": 0, "closure": 0, "stubOnly": 0}

    # --- layout -----------------------------------------------------------------------------
    def _corpus_layout(self, files: list[str]) -> tuple[list[str], dict[str, str]]:
        """Module name per served file the way pyright names it (package chain must be
        `__init__.py`-complete; the directory above the outermost package is the import
        root — `lib/sqlalchemy/x.py` → root `lib`, module `sqlalchemy.x`)."""
        roots: list[str] = []
        module_of: dict[str, str] = {}
        fileset = set(files)
        has_init = lambda d: (d + "/__init__.py" if d else "__init__.py") in fileset or (self.clone / d / "__init__.py").exists()
        for f in files:
            if not f.endswith((".py", ".pyi")):
                continue
            parts = f.rsplit(".", 1)[0].split("/")
            dirs, stem = parts[:-1], parts[-1]
            chosen = None
            for i in range(len(dirs) + 1):
                if all(has_init("/".join(dirs[: j + 1])) for j in range(i, len(dirs))):
                    chosen = i
                    break
            if chosen is None:
                chosen = len(dirs)
            root = "/".join(dirs[:chosen])
            mod = ".".join(dirs[chosen:] + ([] if stem == "__init__" else [stem]))
            if root not in roots:
                roots.append(root)
            module_of[f] = mod
        roots.sort(key=lambda r: (r != "", r))
        return roots, module_of

    # --- loading ----------------------------------------------------------------------------
    def _prime_stubs(self) -> None:
        """griffe's finder cannot see single-file stub modules (`builtins.pyi`, `_io.pyi`,
        `_collections_abc.pyi`), yet packages star-import them (`collections/abc.pyi` =
        `from _collections_abc import *`) and aliases chain through them (`io.BytesIO` →
        `_io.BytesIO`): visit every top-level single-file stub once, in sorted order, so
        every later package load and alias hop resolves inside one collection."""
        for p in sorted(self.typeshed.glob("*.pyi")):
            name = p.stem
            if name in self.stub_loaded:
                continue
            try:
                mod = self.g.visit(name, filepath=p, code=prune_stub_source(p.read_text(encoding="utf-8"), self.prune_stats), lines_collection=self.stub.lines_collection, modules_collection=self.stub.modules_collection)
                self.stub.modules_collection.set_member(name, mod)
                self.stub_loaded[name] = True
            except Exception:  # noqa: BLE001
                self.stub_loaded[name] = False

    def _load_src_top(self, top: str) -> bool:
        if top in self.loaded:
            return self.loaded[top]
        ok = False
        try:
            # try_relative_path=False: griffe otherwise resolves a bare name against the CWD
            # first (`sys` → `/sys` when the ingest runs from `/` in a container)
            self.src.load(top, try_relative_path=False)
            ok = True
        except Exception:  # noqa: BLE001 — ModuleNotFoundError, LoadingError, ...
            ok = False
        self.loaded[top] = ok
        return ok

    def _load_stub_top(self, top: str) -> bool:
        if top in self.stub_loaded:
            return self.stub_loaded[top]
        ok = False
        try:
            self.stub.load(top, try_relative_path=False)
            ok = True
        except Exception:  # noqa: BLE001
            # single-file stubs (`builtins.pyi`, `ssl.pyi`) are invisible to griffe's finder
            p = self.typeshed / f"{top}.pyi"
            if p.exists():
                try:
                    mod = self.g.visit(top, filepath=p, code=prune_stub_source(p.read_text(encoding="utf-8"), self.prune_stats), lines_collection=self.stub.lines_collection, modules_collection=self.stub.modules_collection)
                    self.stub.modules_collection.set_member(top, mod)
                    ok = True
                except Exception:  # noqa: BLE001
                    ok = False
        self.stub_loaded[top] = ok
        return ok

    def _get(self, loader, module: str, qualname: str, stub: bool):
        top = module.split(".")[0]
        if not (self._load_stub_top(top) if stub else self._load_src_top(top)):
            return None
        path = f"{module}.{qualname}" if qualname else module
        try:
            obj = loader.modules_collection[path]
        except Exception:  # noqa: BLE001
            # a `from x import *` griffe could not expand when the module was loaded because the
            # target package was not in the collection yet (`_typeshed.wsgi` re-exports
            # `wsgiref.types` for 3.11+): load the target top, expand, retry once
            if self._expand_wildcards(loader, module):
                try:
                    return self._final(loader.modules_collection[path])
                except Exception:  # noqa: BLE001
                    pass
            # overload-only names (`str.lower`, `typing.cast` in stubs) live in the parent's
            # `overloads`, not in `members`: the first overload stands in for the signature
            if "." not in path:
                return None
            ppath, name = path.rsplit(".", 1)
            try:
                parent = self._final(loader.modules_collection[ppath])
                ov = getattr(parent, "overloads", None) or {}
                if name in ov and ov[name]:
                    return ov[name][0]
            except Exception:  # noqa: BLE001
                pass
            return None
        return self._final(obj)

    def _expand_wildcards(self, loader, module: str) -> bool:
        """Expand the `from x import *` members of `module` that griffe left unexpanded, after
        loading each wildcard target's top-level module into the same collection (griffe expands
        wildcards only at load time, and only for packages already collected). Returns True when
        something was expanded, so the caller can retry the lookup. Deterministic: the requested
        names drive it and each module is expanded at most once."""
        if module in self.wildcards_done:
            return False
        self.wildcards_done.add(module)
        try:
            mod = loader.modules_collection[module]
            targets = sorted({m.wildcard for m in mod.members.values()
                              if getattr(m, "is_alias", False) and getattr(m, "wildcard", None)})
        except Exception:  # noqa: BLE001
            return False
        if not targets:
            return False
        loaded = False
        for target in targets:
            top = str(target).split(".")[0]
            ok = self._load_stub_top(top) if loader is self.stub else self._load_src_top(top)
            loaded = loaded or ok
        if not loaded:
            return False
        try:
            loader.expand_wildcards(mod, external=False)
        except Exception:  # noqa: BLE001
            return False
        return True

    def _owner(self, obj):
        """The loader whose collection holds `obj` (stub vs source), by file path."""
        node = obj
        for _ in range(12):  # expressions carry no filepath: walk up to the owning object
            if getattr(node, "is_alias", False):
                # an alias's `filepath` would resolve its target (and may raise): the module
                # that DECLARES the alias is what decides the collection
                node = getattr(node, "parent", None)
                if node is None:
                    break
                continue
            fp = getattr(node, "filepath", None)
            if fp is not None:
                try:
                    if str(fp if not isinstance(fp, list) else fp[0]).startswith(str(self.typeshed)):
                        return self.stub
                except Exception:  # noqa: BLE001
                    pass
                return self.src
            node = getattr(node, "parent", None)
            if node is None:
                break
        return self.src

    def _final(self, obj):
        """Alias → its final target; loads the target's top-level module into the
        alias's own collection on a first miss; None when it cannot be resolved."""
        if obj is None:
            return None
        if not getattr(obj, "is_alias", False):
            return obj
        tried: set[str] = set()
        for _ in range(6):
            try:
                return obj.final_target
            except self.g.AliasResolutionError as e:
                # follow the hop that failed (`collections.abc.X` → `_collections_abc.X`)
                failing = getattr(e, "alias", None) or obj
                tp = getattr(failing, "target_path", None)
                top = str(tp).split(".")[0] if tp else ""
                if not top or top in tried:
                    return None
                tried.add(top)
                loader = self._owner(failing)
                ok = self._load_stub_top(top) if loader is self.stub else self._load_src_top(top)
                if not ok:
                    return None
            except Exception:  # noqa: BLE001 — CyclicAliasError and friends
                return None
        return None

    # --- origin / paths ---------------------------------------------------------------------
    def rel_file(self, obj) -> tuple[str | None, str | None]:
        """(origin, relative file) of the object's defining file: corpus (repo-relative),
        external (`<dist>@<version>/<rel to site-packages>`), stdlib (`<rel to stdlib>` or
        `typeshed/stdlib/<rel>`)."""
        fp = getattr(obj, "filepath", None)
        if fp is None:
            return None, None
        if isinstance(fp, list):
            fp = fp[0]
        try:
            fp = Path(fp).resolve()
        except Exception:  # noqa: BLE001
            return None, None
        for root, origin in ((self.clone, "corpus"), (self.site, "external"), (self.stdlib_dir, "stdlib"), (self.typeshed, "typeshed")):
            try:
                rel = fp.relative_to(root).as_posix()
            except ValueError:
                continue
            if origin == "external":
                # relative to site-packages; the adapter prefixes `<dist>@<version>/`
                top = rel.split("/")[0].removesuffix(".py")
                if (self.env["dists"].get(top) or [None])[0] is None:
                    return None, None
                return "external", rel
            if origin == "typeshed":
                return "stdlib", f"typeshed/stdlib/{rel}"
            return origin, rel
        return None, None

    def origin_of_module(self, module: str) -> str:
        top = module.split(".")[0]
        if top in self.corpus_tops:
            return "corpus"
        if module == "builtins" or top in self.stdlib_modules:
            return "stdlib"
        if top in self.env["dists"]:
            return "external"
        return "corpus" if self.module_of_file and top in {m.split(".")[0] for m in self.module_of_file.values()} else "unknown"

    # --- expressions → TypeRef --------------------------------------------------------------
    def kind_hint(self, obj) -> str:
        k = getattr(obj, "kind", None)
        v = k.value if k is not None else ""
        if v == "class":
            return "class"
        if v == "function":
            return "function"
        if v == "module":
            return "module"
        if v == "type alias":
            return "class"
        return "variable"

    def typeref(self, expr) -> dict | None:
        """griffe expression → {text, names: [{at, module, qualname, hint}]} with UTF-16 offsets
        of every resolvable name inside the text (canonical paths through the collection)."""
        if expr is None:
            return None
        text = str(expr)
        if not text:
            return None
        names: list[dict] = []
        if isinstance(expr, str):
            return {"text": text}
        pos = 0
        try:
            pieces = list(expr.iterate(flat=True))
        except Exception:  # noqa: BLE001
            return {"text": text}
        for piece in pieces:
            s = str(piece)
            if not isinstance(piece, str):
                cp = None
                try:
                    cp = piece.canonical_path
                except Exception:  # noqa: BLE001
                    cp = None
                if cp and getattr(piece, "name", None) and cp not in ("None",):
                    target = None
                    mod, qual = self.split_canonical(cp)
                    if mod:
                        try:
                            target = self._final(self._owner(piece).modules_collection[cp])
                        except Exception:  # noqa: BLE001
                            target = None
                        if target is None and self.origin_of_module(mod) == "stdlib":
                            target = self._get(self.stub, mod, qual, stub=True)
                        hint = self.kind_hint(target) if target is not None else ("class" if s[:1].isupper() else "variable")
                        rt = self.runtime_of(target) if target is not None else None
                        if rt is not None:
                            mod, qual = rt["module"], rt["qualname"]
                        names.append({"at": [pos, pos + len(s)], "module": mod, "qualname": qual, "hint": hint})
            pos += len(s)
        out: dict = {"text": text}
        if names:
            out["names"] = names
        return out

    def split_canonical(self, cp: str) -> tuple[str, str]:
        """`httpx._client.Client.request` → (module, qualname) using the loaded modules."""
        parts = cp.split(".")
        if cp in self.stdlib_modules or cp == "builtins":
            return cp, ""
        for i in range(len(parts), 0, -1):
            mod = ".".join(parts[:i])
            try:
                o = self.src.modules_collection[mod]
                if getattr(o, "kind", None) is not None and o.kind.value == "module":
                    return mod, ".".join(parts[i:])
            except Exception:  # noqa: BLE001
                continue
        if len(parts) == 1:
            return "builtins", cp
        return ".".join(parts[:-1]), parts[-1]

    def runtime_of(self, obj) -> dict | None:
        try:
            mod = obj.module.path
        except Exception:  # noqa: BLE001
            return None
        path = obj.path
        if path == mod:
            return {"module": mod, "qualname": ""}
        if path.startswith(mod + "."):
            return {"module": mod, "qualname": path[len(mod) + 1:]}
        return {"module": mod, "qualname": obj.name}

    # --- signatures -------------------------------------------------------------------------
    def decorator_names(self, obj) -> list[str]:
        out = []
        for d in getattr(obj, "decorators", []) or []:
            try:
                out.append(clean(str(d.value)))
            except Exception:  # noqa: BLE001
                pass
        return out

    def param_docs_of(self, obj) -> dict[str, str]:
        ds = getattr(obj, "docstring", None)
        if ds is None:
            return {}
        out: dict[str, str] = {}
        try:
            for sec in ds.parse():
                if sec.kind.value in ("parameters", "other parameters"):
                    for p in sec.value:
                        line = first_doc_line(p.description)
                        if line:
                            out.setdefault(p.name.lstrip("*"), line)
        except Exception:  # noqa: BLE001
            pass
        if not out:
            out = markdown_param_docs(ds.value)
        return out

    def sig_of(self, fn, owner=None) -> dict:
        g = self.g
        decos = self.decorator_names(fn)
        deco_heads = [d.split("(")[0].split(".")[-1] for d in decos]
        labels = set(getattr(fn, "labels", set()) or set())
        is_async = "async" in labels
        static = "staticmethod" in deco_heads or "staticmethod" in labels
        classmethod_ = "classmethod" in deco_heads or "classmethod" in labels
        in_class = owner is not None and getattr(owner, "kind", None) is not None and owner.kind.value == "class"
        pdocs = self.param_docs_of(fn)
        params: list[dict] = []
        receiver = None
        seen_kw_marker = False
        plist = list(fn.parameters)
        for i, p in enumerate(plist):
            k = p.kind.value if p.kind is not None else "positional or keyword"
            if i == 0 and in_class and not static and k in ("positional or keyword", "positional-only"):
                rec: dict = {"name": p.name}
                if owner is not None:
                    rt = self.runtime_of(owner)
                    if classmethod_:
                        rec["type"] = {"text": f"type[{owner.name}]", "names": [{"at": [5, 5 + len(owner.name)], "module": rt["module"], "qualname": rt["qualname"], "hint": "class"}]} if rt else {"text": f"type[{owner.name}]"}
                    else:
                        rec["type"] = {"text": owner.name, "names": [{"at": [0, len(owner.name)], "module": rt["module"], "qualname": rt["qualname"], "hint": "class"}]} if rt else {"text": owner.name}
                receiver = rec
                continue
            if k == "keyword-only" and not seen_kw_marker:
                if not any(q.kind is not None and q.kind.value == "variadic positional" for q in plist):
                    params.append({"name": "*"})
                seen_kw_marker = True
            if k == "variadic positional":
                seen_kw_marker = True
            out: dict = {}
            if k == "variadic positional":
                out["name"] = "*" + p.name
                out["variadic"] = True
            elif k == "variadic keyword":
                out["name"] = "**" + p.name
                out["variadic"] = True
            else:
                out["name"] = p.name
            ref = self.typeref(p.annotation)
            if ref is not None:
                out["type"] = ref
            if p.default is not None and k not in ("variadic positional", "variadic keyword"):
                out["default"] = clean(str(p.default))
                out["optional"] = True
            d = pdocs.get(p.name)
            if d:
                out["doc"] = d
            params.append(out)
            if k == "positional-only" and (i + 1 >= len(plist) or plist[i + 1].kind is None or plist[i + 1].kind.value != "positional-only"):
                params.append({"name": "/"})
        returns: list[dict] = []
        rref = self.typeref(fn.returns)
        if rref is not None:
            returns.append({"type": rref})
        mods = [d for d in deco_heads if d in MODIFIER_DECORATORS]
        if is_async:
            mods.insert(0, "async")
        sig: dict = {"keyword": "async def" if is_async else "def", "params": params, "returns": returns}
        if mods:
            sig["modifiers"] = sorted(set(mods), key=mods.index)
        if receiver is not None:
            sig["receiver"] = receiver
        tps = []
        try:
            for tp in getattr(fn, "type_parameters", []) or []:
                tps.append(clean(str(tp)))
        except Exception:  # noqa: BLE001
            tps = []
        if tps:
            sig["typeParams"] = tps
        return sig

    def sig_text(self, fn, name: str, sig: dict) -> str:
        parts = []
        if sig.get("receiver") is not None:
            parts.append(sig["receiver"]["name"])
        for p in sig["params"]:
            s = p.get("name", "")
            if p.get("type") is not None:
                s += ": " + p["type"]["text"]
            if p.get("default") is not None:
                s += (" = " if p.get("type") else "=") + p["default"]
            parts.append(s)
        ret = f" -> {sig['returns'][0]['type']['text']}" if sig["returns"] else ""
        return f"{sig.get('keyword', 'def')} {name}({', '.join(parts)}){ret}"

    # --- classes ----------------------------------------------------------------------------
    def shape_of(self, cls) -> str:
        decos = [d.split("(")[0].split(".")[-1] for d in self.decorator_names(cls)]
        if "dataclass" in decos:
            return "record"
        for b in cls.bases:
            name = str(b).split("[")[0].split(".")[-1]
            if name == "Protocol":
                return "protocol"
            if name in ENUM_BASES:
                return "enum"
            if name in RECORD_BASES:
                return "record"
        return "class"

    def all_members(self, cls) -> dict:
        try:
            members = dict(cls.all_members)
        except Exception:  # noqa: BLE001
            members = dict(cls.members)
        for name, ov in (getattr(cls, "overloads", None) or {}).items():
            if name not in members and ov:
                members[name] = ov[0]
        return members

    def member_of(self, cls, name: str, m, shape: str) -> dict | None:
        try:
            return self._member_of(cls, name, m, shape)
        except Exception:  # noqa: BLE001
            return None

    def _member_of(self, cls, name: str, m, shape: str) -> dict | None:
        target = self._final(m)
        if target is None:
            return None
        kind = getattr(target, "kind", None)
        kv = kind.value if kind is not None else ""
        out: dict = {"name": name}
        if kv == "function":
            out["kind"] = "constructor" if name in ("__init__", "__new__") else "method"
            labels = set(getattr(target, "labels", set()) or set())
            decos = [d.split("(")[0].split(".")[-1] for d in self.decorator_names(target)]
            if "property" in decos or "property" in labels or "cached_property" in decos:
                out["kind"] = "property"
                rref = self.typeref(target.returns)
                if rref is not None:
                    out["type"] = rref
            else:
                sig = self.sig_of(target, cls)
                out["sig"] = sig
                out["sigText"] = self.sig_text(target, name, sig)
                if "staticmethod" in decos or "staticmethod" in labels or "classmethod" in decos or "classmethod" in labels:
                    out["static"] = True
        elif kv == "attribute":
            labels = set(getattr(target, "labels", set()) or set())
            if shape == "enum" and "class-attribute" in labels:
                out["kind"] = "variant"
            elif "property" in labels:
                out["kind"] = "property"
            elif name.isupper() and "instance-attribute" not in labels:
                out["kind"] = "constant"
            else:
                out["kind"] = "field"
            ref = self.typeref(getattr(target, "annotation", None))
            if ref is not None:
                out["type"] = ref
            if "class-attribute" in labels and "instance-attribute" not in labels and out["kind"] != "variant":
                out["static"] = True
        elif kv == "class":
            out["kind"] = "type"
        elif kv == "type alias":
            out["kind"] = "type"
        else:
            return None
        ds = getattr(target, "docstring", None)
        line = first_doc_line(ds.value) if ds is not None else ""
        if line:
            out["doc"] = line
        out["exported"] = not name.startswith("_")
        rt = self.runtime_of(target)
        if rt is not None:
            out["runtime"] = rt
        return out

    def type_of(self, cls, with_members: bool = True) -> dict:
        shape = self.shape_of(cls)
        out: dict = {"shape": shape, "members": []}
        ext = []
        for b in cls.bases:
            ref = self.typeref(b)
            if ref is not None:
                ext.append(ref)
        if ext:
            out["extends"] = ext
        tps = []
        try:
            for tp in getattr(cls, "type_parameters", []) or []:
                tps.append(clean(str(tp)))
        except Exception:  # noqa: BLE001
            pass
        if not tps:
            for b in cls.bases:
                s = str(b)
                if s.startswith(("Generic[", "typing.Generic[", "Protocol[", "typing.Protocol[")):
                    tps = [t.strip() for t in s[s.index("[") + 1:-1].split(",")]
        if tps:
            out["typeParams"] = tps
        if with_members:
            members = []
            for name, m in self.all_members(cls).items():
                if not is_public_member_name(name):
                    continue
                d = self.member_of(cls, name, m, shape)
                if d is not None:
                    members.append(d)
            members.sort(key=lambda m: (0 if m["exported"] else 1, m["name"]))
            out["memberTotal"] = len(members)
            out["members"] = members[:MEMBER_CAP]
        return out

    # --- describe ---------------------------------------------------------------------------
    def describe_object(self, obj, module: str, qualname: str, stub_obj=None) -> dict:
        """One PyDescribe record (the shape `py-structure.ts` consumes). `stub_obj` = the
        typeshed twin for stdlib names: its signature / members win, the source object supplies
        the docstring and the definition line."""
        g = self.g
        sigsrc = stub_obj if stub_obj is not None else obj
        docsrc = obj if obj is not None else stub_obj
        name = qualname.split(".")[-1] if qualname else module.split(".")[-1]
        kind_v = sigsrc.kind.value if getattr(sigsrc, "kind", None) is not None else ""
        parent = getattr(sigsrc, "parent", None)
        parent_is_class = parent is not None and getattr(parent, "kind", None) is not None and parent.kind.value == "class"
        out: dict = {}
        ds = getattr(docsrc, "docstring", None)
        doc = first_paragraphs(ds.value) if ds is not None else []
        if doc:
            out["doc"] = doc
        origin, rel = self.rel_file(docsrc) if docsrc is not None else (None, None)
        if rel is None and stub_obj is not None:
            origin, rel = self.rel_file(stub_obj)
            line = getattr(stub_obj, "lineno", None)
        else:
            line = getattr(docsrc, "lineno", None)
        if rel is not None:
            out["file"] = rel
            if isinstance(line, int) and kind_v != "module":
                out["line"] = line
            if origin == "external":
                self._dist_of(rel, out)
        rt = self.runtime_of(sigsrc if obj is None else obj)
        if rt is not None:
            out["runtime"] = rt
        try:
            out["exported"] = bool(sigsrc.is_public)
        except Exception:  # noqa: BLE001
            out["exported"] = not name.startswith("_")
        if kind_v == "module":
            out["kind"] = "module"
            out["signature"] = f"module {module}"
        elif kind_v == "class":
            out["kind"] = "class"
            t = self.type_of(sigsrc)
            # docs of stub members from the source class (stubs have none)
            if stub_obj is not None and obj is not None and getattr(obj, "kind", None) is not None and obj.kind.value == "class":
                srcm = self.all_members(obj)
                for m in t["members"]:
                    if "doc" not in m and m["name"] in srcm:
                        sm = self._final(srcm[m["name"]])
                        sds = getattr(sm, "docstring", None)
                        line1 = first_doc_line(sds.value) if sds is not None else ""
                        if line1:
                            m["doc"] = line1
            out["type"] = t
            bases = ", ".join(e["text"] for e in t.get("extends", []))
            out["signature"] = f"class {name}({bases})" if bases else f"class {name}"
        elif kind_v == "function":
            labels = set(getattr(sigsrc, "labels", set()) or set())
            decos = [d.split("(")[0].split(".")[-1] for d in self.decorator_names(sigsrc)]
            if "property" in decos or "property" in labels or "cached_property" in decos:
                out["kind"] = "field"
                rref = self.typeref(sigsrc.returns)
                if rref is not None:
                    out["declaredType"] = rref
                out["signature"] = f"@property {name}" + (f": {rref['text']}" if rref else "")
            else:
                out["kind"] = "method" if parent_is_class else "function"
                fn = sigsrc
                ov = getattr(parent, "overloads", None) if parent is not None else None
                if fn.parameters is not None and len(list(fn.parameters)) == 0 and ov and name in ov and ov[name]:
                    fn = ov[name][0]
                sig = self.sig_of(fn, parent if parent_is_class else None)
                out["sig"] = sig
                out["signature"] = self.sig_text(fn, name, sig)
                if "staticmethod" in decos or "classmethod" in decos or "staticmethod" in labels or "classmethod" in labels:
                    out["static"] = True
        elif kind_v == "attribute":
            labels = set(getattr(sigsrc, "labels", set()) or set())
            if parent_is_class:
                out["kind"] = "field"
            elif name.isupper():
                out["kind"] = "constant"
            else:
                out["kind"] = "variable"
            ann = self.typeref(getattr(sigsrc, "annotation", None))
            val = getattr(sigsrc, "value", None)
            val_text = clean(str(val)) if val is not None else None
            if ann is not None and ann["text"] in ("TypeAlias", "typing.TypeAlias", "t.TypeAlias") and val is not None:
                out["kind"] = "type"
                out["alias"] = self.typeref(val)
                out["signature"] = f"{name} = {val_text}"
            elif ann is not None:
                out["declaredType"] = ann
                out["signature"] = f"{name}: {ann['text']}" + (f" = {val_text}" if val_text and len(val_text) < 80 else "")
            elif val_text is not None and not parent_is_class and re.match(r"^[\w.]+(\[.*\])?$|^(Union|Optional|Callable|Literal)\[", val_text) and name[:1].isupper():
                # `TimeoutTypes = Union[...]` — an old-style type alias
                out["kind"] = "type"
                out["alias"] = self.typeref(val)
                out["signature"] = f"{name} = {val_text}"
            else:
                out["signature"] = f"{name} = {val_text}" if val_text and len(val_text) < 120 else name
        elif kind_v == "type alias":
            out["kind"] = "type"
            val = getattr(sigsrc, "value", None)
            out["alias"] = self.typeref(val)
            out["signature"] = f"type {name} = {clean(str(val))}" if val is not None else f"type {name}"
        else:
            out["kind"] = "unknown"
            out["signature"] = name
        return out

    def describe_param(self, obj, module: str, qualname: str, param: str) -> dict | None:
        fn = self._final(obj)
        if fn is None or getattr(fn, "kind", None) is None or fn.kind.value != "function":
            return None
        try:
            p = fn.parameters[param]
        except Exception:  # noqa: BLE001
            return None
        out: dict = {"kind": "parameter"}
        ref = self.typeref(p.annotation)
        text = param
        if ref is not None:
            out["declaredType"] = ref
            text += f": {ref['text']}"
        if p.default is not None:
            out["default"] = clean(str(p.default))
            text += (" = " if ref else "=") + out["default"]
        out["signature"] = text
        d = self.param_docs_of(fn).get(param)
        if d:
            out["doc"] = [d]
            out["paramDoc"] = d
        origin, rel = self.rel_file(fn)
        if rel is not None:
            out["file"] = rel
            if isinstance(fn.lineno, int):
                out["line"] = fn.lineno
            if origin == "external":
                self._dist_of(rel, out)
        return out

    def _dist_of(self, rel: str, out: dict) -> None:
        top = rel.split("/")[0].removesuffix(".py")
        dist = (self.env["dists"].get(top) or [None])[0]
        if dist is not None:
            out["dist"] = dist
            out["version"] = self.env["versions"].get(dist, "")

    # --- driver -----------------------------------------------------------------------------
    def key(self, module: str, qualname: str, param: str | None = None) -> str:
        k = f"{module} {qualname}"
        return f"{k} ({param})" if param else k

    def describe_name(self, module: str, qualname: str, param: str | None = None) -> dict | None:
        try:
            return self._describe_name(module, qualname, param)
        except Exception as e:  # noqa: BLE001 — one unresolvable object never kills the run
            self.stats.setdefault("errors", 0)
            self.stats["errors"] += 1
            if self.stats["errors"] <= 5:
                print(f"pyintel: {module}.{qualname}: {type(e).__name__}: {str(e)[:160]}", file=sys.stderr)
                if os.environ.get("PYINTEL_DEBUG"):
                    import traceback

                    traceback.print_exc(limit=6, file=sys.stderr)
            return None

    def _describe_name(self, module: str, qualname: str, param: str | None = None) -> dict | None:
        origin = self.origin_of_module(module)
        obj = self._get(self.src, module, qualname, stub=False)
        stub_obj = self._get(self.stub, module, qualname, stub=True) if origin == "stdlib" else None
        if obj is None and stub_obj is None:
            return None
        if param is not None:
            return self.describe_param(stub_obj or obj, module, qualname, param)
        # stdlib: a source object of a different kind than the stub (`typing.Mapping = _alias(...)`)
        # must not override the stub's class shape — keep the stub as the signature source and the
        # source only as a docstring provider when kinds agree
        if stub_obj is not None and obj is not None:
            ok = getattr(obj, "kind", None) is not None and getattr(stub_obj, "kind", None) is not None and obj.kind.value == stub_obj.kind.value
            if not ok:
                obj = None
        if obj is None and stub_obj is not None:
            self.stats["stubOnly"] += 1
        return self.describe_object(obj, module, qualname, stub_obj)

    def collect_refs(self, d: dict) -> list[tuple[str, str]]:
        found: list[tuple[str, str]] = []

        def ref(r):
            for n in (r or {}).get("names", []) or []:
                if n.get("qualname") and n.get("hint") != "module":
                    found.append((n["module"], n["qualname"]))

        def sig(s):
            if not s:
                return
            ref((s.get("receiver") or {}).get("type"))
            for p in s.get("params", []):
                ref(p.get("type"))
            for p in s.get("returns", []):
                ref(p.get("type"))

        sig(d.get("sig"))
        ref(d.get("declaredType"))
        ref(d.get("alias"))
        t = d.get("type")
        if t:
            for e in t.get("extends", []) or []:
                ref(e)
            for m in t.get("members", []):
                ref(m.get("type"))
                sig(m.get("sig"))
                rt = m.get("runtime")
                if rt and rt.get("qualname") and self.origin_of_module(rt["module"]) != "stdlib":
                    found.append((rt["module"], rt["qualname"]))
        return found

    def run(self, names: list[dict]) -> dict:
        for n in names:
            self.stats["requested"] += 1
            k = self.key(n["module"], n["qualname"], n.get("param"))
            if k in self.out:
                continue
            d = self.describe_name(n["module"], n["qualname"], n.get("param"))
            if d is None:
                self.out[k] = {"error": "unresolved"}
                self.stats["unresolved"] += 1
                continue
            self.out[k] = d
            self.stats["described"] += 1
        # depth-1 closure: every type a described record names (annotations, bases, member types,
        # non-stdlib members) gets its own record so the panel can drill one level down
        closure: dict[str, tuple[str, str]] = {}
        for k, d in list(self.out.items()):
            if "error" in d:
                continue
            for mod, qual in self.collect_refs(d):
                ck = self.key(mod, qual)
                if ck not in self.out and ck not in closure:
                    closure[ck] = (mod, qual)
        for ck, (mod, qual) in sorted(closure.items()):
            d = self.describe_name(mod, qual)
            if d is None:
                continue
            if d.get("kind") == "class" and d.get("type") is not None:
                pass  # members already capped
            d["closure"] = True
            self.out[ck] = d
            self.stats["closure"] += 1
        return dict(sorted(self.out.items()))


def cmd_structure(args) -> None:
    logging.disable(logging.CRITICAL)
    env = json.load(open(args.env, encoding="utf-8"))
    names = json.load(open(args.names, encoding="utf-8"))
    st = Structure(Path(args.clone), env, Path(args.typeshed), args.parser, names.get("files", []))
    out = st.run(names["names"])
    st.stats["prune"] = dict(sorted(st.prune_stats.items()))
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump({"stats": st.stats, "roots": st.corpus_roots, "records": out}, fh, indent=None, sort_keys=True, ensure_ascii=False)
        fh.write("\n")
    print(json.dumps(st.stats), file=sys.stderr)



# ----------------------------------------------------------------------------- typeshed platform filter

PIN_VERSION = (3, 13)
PIN_PLATFORMS = ("linux", "darwin")
BUILTIN_CLASS_NAMES = {"object", "tuple", "int", "str", "bytes", "float", "bool", "dict", "list", "set", "frozenset", "type",
                       "BaseException", "Exception", "complex", "bytearray", "memoryview", "range", "slice", "property"}


def _eval_stub_condition(test, platform: str):
    """True/False for a typeshed `if` test under (platform, PIN_VERSION); None when the form is unknown."""
    import ast

    def is_sys_attr(node, attr):
        return isinstance(node, ast.Attribute) and node.attr == attr and isinstance(node.value, ast.Name) and node.value.id == "sys"

    if isinstance(test, ast.Constant):
        return bool(test.value)
    if isinstance(test, ast.Name):
        return True if test.id == "TYPE_CHECKING" else None
    if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
        v = _eval_stub_condition(test.operand, platform)
        return None if v is None else not v
    if isinstance(test, ast.BoolOp):
        vals = [_eval_stub_condition(v, platform) for v in test.values]
        if any(v is None for v in vals):
            return None
        return all(vals) if isinstance(test.op, ast.And) else any(vals)
    if isinstance(test, ast.Call) and isinstance(test.func, ast.Attribute) and test.func.attr == "startswith" \
            and is_sys_attr(test.func.value, "platform") and len(test.args) == 1 and isinstance(test.args[0], ast.Constant):
        return platform.startswith(str(test.args[0].value))
    if isinstance(test, ast.Compare) and len(test.ops) == 1 and len(test.comparators) == 1:
        op, rhs = test.ops[0], test.comparators[0]
        if is_sys_attr(test.left, "platform") and isinstance(rhs, ast.Constant):
            if isinstance(op, ast.Eq):
                return platform == rhs.value
            if isinstance(op, ast.NotEq):
                return platform != rhs.value
            return None
        if is_sys_attr(test.left, "version_info") and isinstance(rhs, ast.Tuple) and all(isinstance(e, ast.Constant) for e in rhs.elts):
            want = tuple(int(e.value) for e in rhs.elts)
            have = PIN_VERSION[: len(want)]
            return {ast.GtE: have >= want, ast.Gt: have > want, ast.Lt: have < want, ast.LtE: have <= want,
                    ast.Eq: have == want, ast.NotEq: have != want}.get(type(op))
    return None


def _branch_verdict(test) -> bool | None:
    """True/False only when the test has the same value on EVERY pinned platform at PIN_VERSION;
    None when it is unknown or platform-dependent (so the pruning below can bail out and stay
    identical on macOS and Linux)."""
    verdicts = [_eval_stub_condition(test, pl) for pl in PIN_PLATFORMS]
    if all(v is True for v in verdicts):
        return True
    if all(v is False for v in verdicts):
        return False
    return None


def _stmt_start(stmt) -> int:
    """First source line of a statement, decorators included."""
    return min([stmt.lineno, *[d.lineno for d in getattr(stmt, "decorator_list", None) or []]])


def _body_span(body) -> tuple[int, int]:
    return _stmt_start(body[0]), max(int(getattr(s, "end_lineno", None) or s.lineno) for s in body)


def _prune_chain(node, lines: list[str], stats: dict) -> None:
    """Blank the branches of one `if/elif/else` chain that are false for the pin, keeping line
    numbers intact (`def.line` and the panel's source links must stay correct)."""
    import ast

    branches: list[dict] = []
    cur, prev_end = node, None
    while True:
        start, end = _body_span(cur.body)
        branches.append({"test": cur.test, "header": cur.lineno if prev_end is None else prev_end + 1,
                         "start": start, "end": end, "body": cur.body})
        prev_end = end
        orelse = cur.orelse
        if len(orelse) == 1 and isinstance(orelse[0], ast.If) and _stmt_start(orelse[0]) > prev_end:
            cur = orelse[0]  # `elif`, or `else:` + a lone nested `if` — same chain either way
            continue
        if orelse:
            start, end = _body_span(orelse)
            branches.append({"test": None, "header": prev_end + 1, "start": start, "end": end, "body": orelse})
            prev_end = end
        break
    chain_start, chain_end = node.lineno, prev_end
    # one-liners (`if x: y`) and any branch whose body shares a line with its header are left alone
    if any(br["start"] <= br["header"] for br in branches):
        stats["skipped"] = stats.get("skipped", 0) + 1
        for br in branches:
            _prune_body(br["body"], lines, stats)
        return
    taken = None
    for i, br in enumerate(branches):
        verdict = True if br["test"] is None else _branch_verdict(br["test"])
        if verdict is None:  # unknown/platform-dependent: keep griffe's default, prune inside
            stats["unknown"] = stats.get("unknown", 0) + 1
            for b in branches:
                _prune_body(b["body"], lines, stats)
            return
        if verdict:
            taken = i
            break
    indent = " " * node.col_offset
    if taken is None:  # every branch is false for the pin — the names simply do not exist
        for ln in range(chain_start, chain_end + 1):
            lines[ln - 1] = ""
        lines[chain_start - 1] = indent + "pass"
        stats["dropped"] = stats.get("dropped", 0) + 1
        return
    keep = branches[taken]
    if len(branches) > 1:
        stats["pruned"] = stats.get("pruned", 0) + 1
    for ln in range(chain_start, chain_end + 1):
        if keep["start"] <= ln <= keep["end"]:
            continue
        lines[ln - 1] = ""
    lines[chain_start - 1] = indent + "if True:"
    _prune_body(keep["body"], lines, stats)


def _prune_body(body, lines: list[str], stats: dict) -> None:
    import ast

    for stmt in body:
        if isinstance(stmt, ast.If):
            _prune_chain(stmt, lines, stats)
            continue
        for attr in ("body", "orelse", "finalbody"):
            sub = getattr(stmt, attr, None)
            if isinstance(sub, list) and sub:
                _prune_body(sub, lines, stats)
        for handler in getattr(stmt, "handlers", None) or []:
            _prune_body(handler.body, lines, stats)


def prune_stub_source(code: str, stats: dict | None = None) -> str:
    """Resolve typeshed's `sys.version_info` / `sys.platform` conditionals for the pinned
    interpreter (PIN_VERSION on every PIN_PLATFORMS) *before* griffe visits the stub.

    griffe's static visitor walks both arms of an `if` and the LAST definition wins, so for
    `if sys.version_info >= (3, 9): def sha1(string=b"", *, usedforsecurity=True) … else: def
    sha1(__string=...)` it served the pre-3.8 signature for a 3.13 pin. The rewrite blanks the
    dead arms and rewrites the chain header to `if True:` / `pass`, **preserving the line count**
    so every `def.line` still points at the real stub line. A chain whose condition is unknown or
    differs between linux and darwin is left exactly as griffe found it (determinism first)."""
    import ast

    stats = stats if stats is not None else {}
    try:
        tree = ast.parse(code)
    except SyntaxError:
        stats["parseFail"] = stats.get("parseFail", 0) + 1
        return code
    lines = code.splitlines()
    before = list(lines)
    _prune_body(tree.body, lines, stats)
    if lines == before:
        return code
    out = "\n".join(lines) + ("\n" if code.endswith("\n") else "")
    try:  # a rewrite that does not parse is a bug in the pruner — never let it reach griffe
        ast.parse(out)
    except SyntaxError:
        stats["rewriteFail"] = stats.get("rewriteFail", 0) + 1
        return code
    stats["files"] = stats.get("files", 0) + 1
    return out


def _stub_body_names(body, out: set[str]) -> None:
    """Names a stub class body declares for EVERY pinned platform (a member inside an `if` whose
    truth differs between linux and darwin — `st_birthtime`, `sendmsg_afalg` — is left out, so
    the docs attached to it can never depend on the ingest host)."""
    import ast

    for node in body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            out.add(node.name)
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            out.add(node.target.id)
        elif isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Name):
                    out.add(t.id)
        elif isinstance(node, ast.If):
            verdicts = [_eval_stub_condition(node.test, pl) for pl in PIN_PLATFORMS]
            if all(v is True for v in verdicts):
                _stub_body_names(node.body, out)
            elif all(v is False for v in verdicts):
                _stub_body_names(node.orelse, out)
            # mixed / unknown: neither branch is platform-neutral


def stub_class_members(typeshed: Path, module: str, qualname: str, cache: dict) -> set[str] | None:
    """Platform-neutral member names of `module.qualname` from its typeshed stub (own body +
    bases declared in the same stub / builtins / imported stubs, depth-limited); None = no stub."""
    import ast

    key = (module, qualname)
    if key in cache:
        return cache[key]
    cache[key] = None
    rel = module.replace(".", "/")
    stub = typeshed / f"{rel}.pyi"
    if not stub.exists():
        stub = typeshed / rel / "__init__.pyi"
    if not stub.exists():
        return None
    try:
        tree = ast.parse(stub.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return None
    imports: dict[str, tuple[str, str]] = {}
    for node in tree.body:
        if isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            for a in node.names:
                imports[a.asname or a.name] = (node.module, a.name)
    # locate the (possibly nested) class; conditional top-level definitions are accepted when
    # the condition is platform-neutral
    def find(body, parts):
        for node in body:
            if isinstance(node, ast.ClassDef) and node.name == parts[0]:
                return node if len(parts) == 1 else find(node.body, parts[1:])
            if isinstance(node, ast.If):
                verdicts = [_eval_stub_condition(node.test, pl) for pl in PIN_PLATFORMS]
                branch = node.body if all(v is True for v in verdicts) else node.orelse if all(v is False for v in verdicts) else []
                hit = find(branch, parts)
                if hit is not None:
                    return hit
        return None

    cls = find(tree.body, qualname.split("."))
    if cls is None:
        return None
    names: set[str] = set()
    _stub_body_names(cls.body, names)
    for base in cls.bases:
        b = base.value if isinstance(base, ast.Subscript) else base
        if isinstance(b, ast.Name):
            bname = b.id
            if bname in imports:
                bmod, bqual = imports[bname]
                more = stub_class_members(typeshed, bmod, bqual, cache)
            elif bname in BUILTIN_CLASS_NAMES and module != "builtins":
                more = stub_class_members(typeshed, "builtins", bname, cache)
            else:
                more = stub_class_members(typeshed, module, bname, cache) if bname != qualname else None
            if more:
                names |= more
        elif isinstance(b, ast.Attribute) and isinstance(b.value, ast.Name):
            more = stub_class_members(typeshed, b.value.id, b.attr, cache)
            if more:
                names |= more
    cache[key] = names
    return names

# ----------------------------------------------------------------------------- cdocs (stdlib C objects)

def cmd_cdocs(args) -> None:
    """Docstrings (+ text signatures) of stdlib objects griffe found no docstring for, by importing
    STDLIB modules under the pinned interpreter (never a third-party or corpus module)."""
    import importlib

    names = json.load(open(args.names, encoding="utf-8"))
    stdlib = set(sys.stdlib_module_names) | {"builtins"}
    typeshed = Path(args.typeshed).resolve() if getattr(args, "typeshed", None) else None
    stub_cache: dict = {}
    out: dict[str, dict] = {}
    cache: dict[str, object] = {}
    for n in sorted(names, key=lambda n: (n["module"], n["qualname"])):
        module, qualname = n["module"], n["qualname"]
        top = module.split(".")[0]
        if top not in stdlib:
            continue
        key = f"{module} {qualname}"
        try:
            if module not in cache:
                cache[module] = importlib.import_module(module)
            obj = cache[module]
            for part in qualname.split(".") if qualname else []:
                obj = getattr(obj, part)
        except Exception:  # noqa: BLE001
            continue
        rec: dict = {}
        doc = None
        d = getattr(obj, "__doc__", None)
        if isinstance(d, str) and d.strip():
            if inspect.isclass(obj) and d == object.__doc__:
                d = None
            elif inspect.ismodule(obj) is False and inspect.isclass(obj) is False and inspect.isroutine(obj) is False and not isinstance(obj, property) and d == type(obj).__doc__:
                d = None
        if isinstance(d, str) and d.strip():
            doc = first_paragraphs(d)
            # C signatures repeat the name on the leading doc lines: `sqrt(x, /)`,
            # `str(object='') -> str` — keep them out of the doc
            short = qualname.split(".")[-1] if qualname else module.split(".")[-1]
            while doc and (doc[0] == "" or re.match(rf"^{re.escape(short)}\(", doc[0])):
                doc.pop(0)
        if doc:
            rec["doc"] = doc
        if inspect.isclass(obj):
            mdocs: dict[str, str] = {}
            for name in dir(obj):
                if not is_public_member_name(name):
                    continue
                try:
                    m = inspect.getattr_static(obj, name)
                    md_ = getattr(m, "__doc__", None)
                except Exception:  # noqa: BLE001
                    continue
                if not isinstance(md_, str) or not md_.strip():
                    continue
                # generic docs: `object.__init__`'s boilerplate, a data attribute's TYPE doc (`str(object='')`)
                generic = getattr(getattr(object, name, None), "__doc__", None)
                if md_ == generic:
                    continue
                if not (inspect.isroutine(m) or inspect.isclass(m) or isinstance(m, (property, classmethod, staticmethod))) and md_ == type(m).__doc__:
                    continue
                lines = [l for l in first_paragraphs(md_) if l and not re.match(rf"^{re.escape(name)}\(", l)]
                if lines:
                    mdocs[name] = lines[0]
            if mdocs and typeshed is not None:
                # only members typeshed declares for every pinned platform (linux AND darwin):
                # `dir()` on the ingest host would otherwise add/drop `st_birthtime` (macOS) or
                # `sendmsg_afalg` (Linux) and the shared doc would differ between hosts
                allowed = stub_class_members(typeshed, module, qualname, stub_cache)
                if allowed is not None:
                    mdocs = {k: v for k, v in mdocs.items() if k in allowed}
            if mdocs:
                rec["memberDocs"] = dict(sorted(mdocs.items()))
        ts = getattr(obj, "__text_signature__", None)
        if isinstance(ts, str):
            rec["textSignature"] = clean(ts.replace("$self", "self").replace("$type", "cls").replace("$module, /, ", "").replace("$module, /", ""))
        if rec:
            out[key] = rec
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(dict(sorted(out.items())), fh, indent=None, sort_keys=True, ensure_ascii=False)
        fh.write("\n")


# ----------------------------------------------------------------------------- hover (pyright-langserver)

class Lsp:
    def __init__(self, server: str, root: Path, python: str) -> None:
        self.p = subprocess.Popen([server, "--stdio"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.idc = 0
        self.root = root
        self.call("initialize", {"processId": os.getpid(), "rootUri": root.as_uri(), "capabilities": {"textDocument": {"hover": {"contentFormat": ["markdown", "plaintext"]}}}, "initializationOptions": {}})
        self.send("initialized", {}, notify=True)
        self.send("workspace/didChangeConfiguration", {"settings": {"python": {"pythonPath": python, "analysis": {"autoSearchPaths": True, "diagnosticMode": "openFilesOnly", "logLevel": "Error"}}}}, notify=True)

    def send(self, method: str, params: dict, notify: bool = False):
        msg: dict = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notify:
            self.idc += 1
            msg["id"] = self.idc
        b = json.dumps(msg).encode()
        self.p.stdin.write(b"Content-Length: %d\r\n\r\n" % len(b) + b)
        self.p.stdin.flush()
        return None if notify else self.idc

    def recv(self) -> dict:
        hdr = b""
        while not hdr.endswith(b"\r\n\r\n"):
            c = self.p.stdout.read(1)
            if not c:
                raise RuntimeError("pyright-langserver exited")
            hdr += c
        n = int([l for l in hdr.decode().split("\r\n") if l.lower().startswith("content-length")][0].split(":")[1])
        return json.loads(self.p.stdout.read(n))

    def call(self, method: str, params: dict):
        i = self.send(method, params)
        while True:
            m = self.recv()
            if m.get("id") == i and "method" not in m:
                return m.get("result")
            if "id" in m and "method" in m:  # server → client request (e.g. workspace/configuration)
                res = [None] * len(m.get("params", {}).get("items", [])) if m["method"] == "workspace/configuration" else None
                b = json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": res}).encode()
                self.p.stdin.write(b"Content-Length: %d\r\n\r\n" % len(b) + b)
                self.p.stdin.flush()

    def close(self) -> None:
        try:
            self.p.kill()
        except Exception:  # noqa: BLE001
            pass


HOVER_RE = re.compile(r"^\((variable|parameter|function|method|class|module|property|constant|type)\)\s+(.*)$", re.S)


def parse_hover(value: str) -> dict | None:
    m = re.search(r"```[\w+-]*\n([\s\S]*?)\n?```", value)
    body = (m.group(1) if m else value).strip()
    h = HOVER_RE.match(body)
    if not h:
        return None
    kind, rest = h.group(1), h.group(2)
    if kind not in ("variable", "parameter"):
        return None
    mm = re.match(r"^[\w*]+\s*:\s*([\s\S]+)$", rest)
    if not mm:
        return None
    t = clean(mm.group(1))
    if t in ("Any", "Unknown", "None") or t.startswith(("Unknown", "Literal[")) or "Unknown" in t or t.startswith("(") or "partially unknown" in t.lower():
        return None
    # `x: int = 3` → `int`
    t = re.sub(r"\s*=\s*.*$", "", t)
    return {"kind": kind, "type": t}


def cmd_hover(args) -> None:
    """One hover per position, files in sorted order. pyright-langserver keeps the program
    state of every file it has seen (sqlalchemy: 6.9 GB RSS after 380 files in one server), so
    the server is restarted every PYINTEL_HOVER_BATCH files (default 20): a hover is a pure
    function of (file, position, program), so the batch boundary cannot change a result."""
    root = Path(args.clone).resolve()
    positions = json.load(open(args.positions, encoding="utf-8"))
    by_file: dict[str, list[dict]] = {}
    for p in positions:
        by_file.setdefault(p["path"], []).append(p)
    batch = max(1, int(os.environ.get("PYINTEL_HOVER_BATCH", "20")))
    lsp = None
    out: dict[str, dict] = {}
    n = 0
    opened = 0
    restarts = 0
    try:
        for rel in sorted(by_file):
            abs_ = root / rel
            try:
                src = abs_.read_text(encoding="utf-8")
            except OSError:
                continue
            if lsp is None:
                lsp = Lsp(args.server, root, args.python)
                restarts += 1
            uri = abs_.as_uri()
            lsp.send("textDocument/didOpen", {"textDocument": {"uri": uri, "languageId": "python", "version": 1, "text": src}}, notify=True)
            for p in sorted(by_file[rel], key=lambda q: (q["line"], q["col"])):
                res = lsp.call("textDocument/hover", {"textDocument": {"uri": uri}, "position": {"line": p["line"], "character": p["col"]}})
                n += 1
                val = ((res or {}).get("contents") or {})
                text = val.get("value", "") if isinstance(val, dict) else (val if isinstance(val, str) else "")
                h = parse_hover(text) if text else None
                if h is not None:
                    out[f"{rel}:{p['line']}:{p['col']}"] = h
            lsp.send("textDocument/didClose", {"textDocument": {"uri": uri}}, notify=True)
            opened += 1
            if opened >= batch:
                lsp.close()
                lsp = None
                opened = 0
    finally:
        if lsp is not None:
            lsp.close()
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(dict(sorted(out.items())), fh, indent=None, sort_keys=True, ensure_ascii=False)
        fh.write("\n")
    print(json.dumps({"positions": n, "typed": len(out), "files": len(by_file), "servers": restarts}), file=sys.stderr)


# ----------------------------------------------------------------------------- main

def main() -> None:
    ap = argparse.ArgumentParser(prog="pyintel")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("env")
    s = sub.add_parser("structure")
    s.add_argument("--clone", required=True)
    s.add_argument("--env", required=True)
    s.add_argument("--names", required=True)
    s.add_argument("--typeshed", required=True)
    s.add_argument("--parser", default="auto")
    s.add_argument("--out", required=True)
    c = sub.add_parser("cdocs")
    c.add_argument("--names", required=True)
    c.add_argument("--typeshed", default=None, help="typeshed stdlib dir: member docs are limited to platform-neutral stub members")
    c.add_argument("--out", required=True)
    h = sub.add_parser("hover")
    h.add_argument("--clone", required=True)
    h.add_argument("--python", required=True)
    h.add_argument("--server", required=True)
    h.add_argument("--positions", required=True)
    h.add_argument("--out", required=True)
    args = ap.parse_args()
    {"env": cmd_env, "structure": cmd_structure, "cdocs": cmd_cdocs, "hover": cmd_hover}[args.cmd](args)


if __name__ == "__main__":
    main()
