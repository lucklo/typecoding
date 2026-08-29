#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Python ground truth via jedi (design-runtimeEval §4.2).

usage: truth-python.py <project_root> <abs_path> <line 1-based> <col 0-based>
prints one JSON object: {where, defPath, defLine, signature, doc, kind, name, fullName}
or {"error": "..."}.
"""
import json
import os
import sys
import sysconfig


def main() -> None:
    try:
        import jedi  # type: ignore
    except ImportError:
        print(json.dumps({"error": "jedi not installed in this interpreter"}))
        return
    root, path, line, col = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
    stdlib = sysconfig.get_paths().get("stdlib", "")
    try:
        script = jedi.Script(path=path, project=jedi.Project(root))
        names = script.goto(line, col, follow_imports=True)
        if not names:
            names = script.infer(line, col)
        if not names:
            print(json.dumps({"error": "no definition"}))
            return
        n = names[0]
        mod = str(n.module_path) if n.module_path else ""
        if mod.startswith(root):
            where = "corpus"
            def_path = os.path.relpath(mod, root)
        elif stdlib and mod.startswith(stdlib):
            where = "stdlib"
            def_path = mod.replace(stdlib, "$STDLIB")
        elif "site-packages" in mod:
            where = "external"
            def_path = mod.split("site-packages" + os.sep, 1)[-1]
        elif n.in_builtin_module():
            where = "stdlib"
            def_path = "builtins"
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
        sig = ""
        try:
            sigs = n.get_signatures()
            if sigs:
                sig = sigs[0].to_string()
        except Exception:  # noqa: BLE001
            sig = ""
        if not sig:
            sig = n.description
        doc = n.docstring(raw=True) or ""
        print(
            json.dumps(
                {
                    "where": where,
                    "defPath": def_path,
                    "defLine": n.line,
                    "signature": " ".join(sig.split()),
                    "doc": doc.strip(),
                    "kind": kind,
                    "name": n.name,
                    "fullName": n.full_name,
                }
            )
        )
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"error": str(e)[:200]}))


if __name__ == "__main__":
    main()
