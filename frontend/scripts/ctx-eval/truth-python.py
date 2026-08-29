#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Python ground truth via jedi (design-runtimeEval §4.2).

usage: truth-python.py <project_root> <abs_path> <line 1-based> <col 0-based> [<environment python>]

<environment python> = the interpreter of the venv that has the clone's dependencies
installed (results/env.json venvs.venv-httpx); jedi runs its inference subprocess in
that interpreter so external (site-packages) symbols resolve. jedi itself only has
to be importable by THIS interpreter (the pyenv venv).

prints one JSON object: {where, defPath, defLine, signature, doc, kind, name, fullName, pkg?}
or {"error": "..."}.
"""
import json
import os
import re
import sys
import sysconfig


def main() -> None:
    try:
        import jedi  # type: ignore
    except ImportError:
        print(json.dumps({"error": "jedi not installed in this interpreter"}))
        return
    root, path, line, col = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
    env_python = sys.argv[5] if len(sys.argv) > 5 else None
    stdlib = sysconfig.get_paths().get("stdlib", "")
    try:
        if env_python:
            project = jedi.Project(root, environment_path=env_python)
            env = project.get_environment()
            # stdlib of the environment's interpreter (same major version here, but be exact)
            for p in env.get_sys_path():
                if p.endswith("lib/python%d.%d" % env.version_info[:2]):
                    stdlib = p
                    break
        else:
            project = jedi.Project(root)
        script = jedi.Script(path=path, project=project)
        warmed = False
        src_line = open(path, encoding="utf-8").read().split("\n")[line - 1]
        m = re.search(r"([A-Za-z_]\w*)\s*\.\s*$", src_line[:col])
        if m:
            # jedi is order-dependent on `with X(...) as y: y.m()`: the FIRST query that touches
            # such a with-block in a fresh process trips its recursion guard and the miss is
            # cached for that block. Priming the cache by inferring every OTHER reference of the
            # receiver name (other lines) before the real query makes goto succeed; recorded as
            # `warmup: true` on the result.
            receiver = m.group(1)
            for n in script.get_names(all_scopes=True, definitions=True, references=True):
                if n.name == receiver and n.line != line:
                    try:
                        script.infer(n.line, n.column)
                        warmed = True
                    except Exception:  # noqa: BLE001
                        pass
        names = script.goto(line, col, follow_imports=True)
        if not names:
            names = script.infer(line, col)
        if not names:
            print(json.dumps({"error": "no definition"}))
            return
        n = names[0]
        mod = str(n.module_path) if n.module_path else ""
        pkg = None
        if mod.startswith(root + os.sep):
            where = "corpus"
            def_path = os.path.relpath(mod, root)
        elif stdlib and mod.startswith(stdlib):
            where = "stdlib"
            def_path = mod.replace(stdlib, "$STDLIB")
            rel = os.path.relpath(mod, stdlib)
            pkg = rel.split(os.sep)[0].removesuffix(".py")
        elif "/typeshed/stdlib/" in mod:
            # jedi answers builtins / C modules from its bundled typeshed stubs
            # (jedi/third_party/typeshed/stdlib/builtins.pyi): that is the stdlib,
            # not an external package; `_hashlib.pyi` is the C half of `hashlib`
            where = "stdlib"
            rel = mod.split("/typeshed/stdlib/", 1)[1]
            def_path = "$STDLIB/" + rel
            pkg = rel.split("/")[0].removesuffix(".pyi")
            if pkg.startswith("_") and not pkg.startswith("__"):
                pkg = pkg[1:]
        elif "site-packages" in mod:
            where = "external"
            def_path = mod.split("site-packages" + os.sep, 1)[-1]
            pkg = def_path.split(os.sep)[0].removesuffix(".py")
        elif n.in_builtin_module():
            where = "stdlib"
            def_path = "builtins"
            pkg = "builtins"
        else:
            where = "other"
            def_path = mod
        kind_map = {
            "function": "function",
            "class": "class",
            "module": "module",
            "instance": "variable",
            "statement": "variable",
            "param": "parameter",
            "property": "field",
        }
        kind = kind_map.get(n.type, "unknown")
        if kind == "function" and n.parent() is not None and n.parent().type == "class":
            kind = "method"
        if kind == "module":
            pkg = (n.full_name or n.name or "").split(".")[0] or pkg
        sig = ""
        if kind in ("function", "method", "class"):
            try:
                sigs = n.get_signatures()
                if sigs:
                    sig = sigs[0].to_string()
            except Exception:  # noqa: BLE001
                sig = ""
        if not sig:
            # statements/params: jedi's description is the declaring statement ("param x: T = …",
            # "TimeoutTypes = Union[…]"); for a with-statement target it is the whole block — keep
            # only `with Call(…) as name`
            sig = n.description
            w = re.match(r"with\s+([\w.]+)\(.*?\)\s+as\s+(\w+)\s*:", " ".join(sig.split()))
            if w:
                sig = "with %s(…) as %s" % (w.group(1), w.group(2))
        doc = n.docstring(raw=True) or ""
        out = {
            "where": where,
            "defPath": def_path,
            "defLine": n.line,
            "signature": " ".join(sig.split())[:400],
            "doc": doc.strip(),
            "kind": kind,
            "name": n.name,
            "fullName": n.full_name,
        }
        if pkg:
            out["pkg"] = pkg
        if warmed:
            out["warmup"] = True
        print(json.dumps(out))
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"error": str(e)[:200]}))


if __name__ == "__main__":
    main()
