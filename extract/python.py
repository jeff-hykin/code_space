#!/usr/bin/env python3
"""Turn Python files into the per-file JSON described in SCHEMA.md (stdlib only, never imports the target code).

Usage: python.py ROOT REL_PATH... | python.py ROOT --stdin  (paths one per line)  → JSON array on stdout
"""

from __future__ import annotations

import ast
import json
import re
import sys
from pathlib import Path

SMALL_NUMBERS = {0, 1, 2, -1, 0.0, 1.0, 2.0, -1.0, 0.5, 10, 100, 1000, 3, 4}
URL_PATTERN = re.compile(r"^[a-z][a-z0-9+.-]*://", re.I)
IP_PATTERN = re.compile(r"^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(:\d+)?$")
FILE_READERS = {"read_text": "read", "read_bytes": "read", "write_text": "write", "write_bytes": "write", "open": "read"}
LOOP_NODES = (ast.For, ast.AsyncFor, ast.While)
BLOCK_KIND = {ast.For: "for", ast.AsyncFor: "for", ast.While: "while", ast.If: "if", ast.Try: "try", ast.With: "with", ast.AsyncWith: "with", ast.Lambda: "closure"}
if hasattr(ast, "Match"):
    BLOCK_KIND[ast.Match] = "match"
if hasattr(ast, "TryStar"):
    BLOCK_KIND[ast.TryStar] = "try"


def text_of(node: ast.AST | None) -> str | None:
    if node is None:
        return None
    try:
        return ast.unparse(node)
    except Exception:
        return None


def first_line(doc: str | None) -> str:
    return (doc or "").strip().split("\n")[0][:200]


def literal_string(node: ast.AST | None) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        return text_of(node)
    return None


def block_label(node: ast.AST) -> str:
    if isinstance(node, (ast.For, ast.AsyncFor)):
        return f"for {text_of(node.target)} in {text_of(node.iter)}"[:80]
    if isinstance(node, ast.While):
        return f"while {text_of(node.test)}"[:80]
    if isinstance(node, ast.If):
        return f"if {text_of(node.test)}"[:80]
    if isinstance(node, (ast.With, ast.AsyncWith)):
        return ("with " + ", ".join(text_of(item.context_expr) or "" for item in node.items))[:80]
    if hasattr(ast, "Match") and isinstance(node, ast.Match):
        return f"match {text_of(node.subject)}"[:80]
    if isinstance(node, ast.Lambda):
        return "lambda"
    return BLOCK_KIND.get(type(node), "block")


class FileVisitor:
    def __init__(self, path: str, source: str):
        self.path = path
        self.source = source
        self.tree = ast.parse(source, filename=path)
        self.result = {
            "path": path, "language": "python", "lines": source.count("\n") + 1,
            "summary": first_line(ast.get_docstring(self.tree)),
            "imports": [], "symbols": [], "consts": [], "env": [], "files": [], "hardcoded": [],
        }
        self.const_names: set[str] = set()

    def run(self) -> dict:
        self.collect_imports(self.tree, type_only=False)
        for statement in self.tree.body:
            self.top_statement(statement)
        self.scan_scope(self.tree.body, "")
        self.link_consts()
        return self.result

    # imports anywhere in the file (including inside functions and TYPE_CHECKING blocks)
    def collect_imports(self, root: ast.AST, type_only: bool) -> None:
        for node in ast.walk(root):
            if isinstance(node, ast.If) and "TYPE_CHECKING" in (text_of(node.test) or ""):
                for child in node.body:
                    for sub in ast.walk(child):
                        sub._type_only = True
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.result["imports"].append({"module": alias.name, "names": [], "level": 0, "line": node.lineno, "typeOnly": getattr(node, "_type_only", False)})
            elif isinstance(node, ast.ImportFrom):
                self.result["imports"].append({
                    "module": node.module or "", "names": [alias.name for alias in node.names], "level": node.level,
                    "line": node.lineno, "typeOnly": getattr(node, "_type_only", False),
                })

    def top_statement(self, statement: ast.stmt) -> None:
        if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef)):
            self.add_function(statement, parent=None)
        elif isinstance(statement, ast.ClassDef):
            self.add_class(statement, parent=None)
        elif isinstance(statement, (ast.Assign, ast.AnnAssign)):
            self.maybe_const(statement, scope="")
        elif isinstance(statement, (ast.If, ast.Try)):
            for child in getattr(statement, "body", []) + getattr(statement, "orelse", []):
                self.top_statement(child)

    def maybe_const(self, statement: ast.stmt, scope: str) -> None:
        targets = statement.targets if isinstance(statement, ast.Assign) else [statement.target]
        value = statement.value
        if value is None:
            return
        for target in targets:
            if not isinstance(target, ast.Name):
                continue
            name = target.id
            is_upper = name.isupper() or (name.lstrip("_").isupper() and len(name.strip("_")) > 1)
            is_literal = isinstance(value, (ast.Constant, ast.Tuple, ast.List, ast.Set, ast.Dict, ast.UnaryOp, ast.BinOp))
            if is_upper and is_literal:
                self.const_names.add(name)
                self.result["consts"].append({"name": name, "value": (text_of(value) or "")[:80], "line": statement.lineno, "scope": scope, "usedBy": []})

    def add_class(self, node: ast.ClassDef, parent: str | None) -> None:
        qualname = f"{parent}.{node.name}" if parent else node.name
        self.result["symbols"].append({
            "name": node.name, "qualname": qualname, "kind": "class", "parent": parent, "line": node.lineno,
            "endLine": node.end_lineno, "summary": first_line(ast.get_docstring(node)), "params": [], "returns": None,
            "decorators": [text_of(d) for d in node.decorator_list], "bases": [text_of(b) for b in node.bases],
            "isAsync": False, "blocks": [], "calls": [], "complexity": 1,
        })
        for statement in node.body:
            if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef)):
                self.add_function(statement, parent=qualname, is_method=True)
            elif isinstance(statement, ast.ClassDef):
                self.add_class(statement, parent=qualname)
            elif isinstance(statement, (ast.Assign, ast.AnnAssign)):
                self.maybe_const(statement, scope=qualname)

    def add_function(self, node: ast.FunctionDef | ast.AsyncFunctionDef, parent: str | None, is_method: bool = False) -> None:
        qualname = f"{parent}.{node.name}" if parent else node.name
        args = node.args
        positional = args.posonlyargs + args.args
        defaults = [None] * (len(positional) - len(args.defaults)) + list(args.defaults)
        params = [{"name": a.arg, "type": text_of(a.annotation), "default": text_of(d)} for a, d in zip(positional, defaults)]
        params += [{"name": a.arg, "type": text_of(a.annotation), "default": text_of(d)} for a, d in zip(args.kwonlyargs, args.kw_defaults)]
        if args.vararg:
            params.append({"name": "*" + args.vararg.arg, "type": text_of(args.vararg.annotation), "default": None})
        if args.kwarg:
            params.append({"name": "**" + args.kwarg.arg, "type": text_of(args.kwarg.annotation), "default": None})
        symbol = {
            "name": node.name, "qualname": qualname, "kind": "method" if is_method else "function", "parent": parent,
            "line": node.lineno, "endLine": node.end_lineno, "summary": first_line(ast.get_docstring(node)),
            "params": params, "returns": text_of(node.returns), "decorators": [text_of(d) for d in node.decorator_list],
            "bases": [], "isAsync": isinstance(node, ast.AsyncFunctionDef), "blocks": [], "calls": [], "complexity": 1,
        }
        self.result["symbols"].append(symbol)
        symbol["blocks"] = self.blocks_of(node.body, symbol)
        for statement in node.body:
            # nested defs become their own symbols (closures)
            for child in ast.walk(statement):
                if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)) and child is not node and getattr(child, "_seen", False) is False:
                    child._seen = True
                    self.add_function(child, parent=qualname)
        calls = []
        for child in self.walk_own(node):
            if isinstance(child, ast.Call):
                name = text_of(child.func)
                if name and len(name) < 120 and "(" not in name:
                    calls.append({"name": name, "line": child.lineno})
        symbol["calls"] = calls
        self.scan_scope(node.body, qualname, function_args=node.args)

    def walk_own(self, root: ast.AST):
        """ast.walk, but not into nested defs or classes (they own their calls)."""
        stack = list(ast.iter_child_nodes(root))
        while stack:
            node = stack.pop()
            yield node
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                continue
            stack.extend(ast.iter_child_nodes(node))

    def blocks_of(self, statements: list[ast.AST], symbol: dict) -> list[dict]:
        blocks = []
        for statement in statements:
            if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                continue
            kind = BLOCK_KIND.get(type(statement))
            if kind is None:
                continue
            symbol["complexity"] += 1
            children_source = []
            for field in ("body", "orelse", "finalbody", "handlers", "cases"):
                for child in getattr(statement, field, []) or []:
                    if isinstance(child, ast.ExceptHandler) or (hasattr(ast, "match_case") and isinstance(child, ast.match_case)):
                        symbol["complexity"] += 1
                        children_source.extend(child.body)
                    else:
                        children_source.append(child)
            # elif chains read better as siblings
            blocks.append({"kind": kind, "line": statement.lineno, "endLine": getattr(statement, "end_lineno", statement.lineno), "label": block_label(statement), "children": self.blocks_of(children_source, symbol)})
        return blocks

    def scope_at(self, line: int) -> str:
        best = ""
        best_span = 10**9
        for symbol in self.result["symbols"]:
            if symbol["kind"] in ("function", "method") and symbol["line"] <= line <= (symbol["endLine"] or symbol["line"]):
                span = (symbol["endLine"] or symbol["line"]) - symbol["line"]
                if span < best_span:
                    best, best_span = symbol["qualname"], span
        return best

    def scan_scope(self, statements: list[ast.stmt], scope: str, function_args: ast.arguments | None = None) -> None:
        """Env reads, literal file access and hardcoded values in a body (top-level when scope is '')."""
        default_nodes = set()
        if function_args is not None:
            for default in list(function_args.defaults) + [d for d in function_args.kw_defaults if d is not None]:
                default_nodes.update(id(n) for n in ast.walk(default))
        const_nodes = set()
        for statement in statements:
            if scope == "" and isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                continue
            nodes = list(self.walk_own(statement)) + [statement]
            for node in nodes:
                if isinstance(node, (ast.Assign, ast.AnnAssign)) and isinstance(getattr(node, "targets", [getattr(node, "target", None)])[0], ast.Name):
                    target = node.targets[0] if isinstance(node, ast.Assign) else node.target
                    if target.id in self.const_names or target.id.isupper():
                        const_nodes.update(id(n) for n in ast.walk(node))
            for node in nodes:
                if scope == "" and isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    continue
                self.check_env(node, scope)
                self.check_file(node, scope)
                if scope and id(node) not in default_nodes and id(node) not in const_nodes:
                    self.check_hardcoded(node, scope)

    def check_env(self, node: ast.AST, scope: str) -> None:
        how = None
        name = None
        default = None
        if isinstance(node, ast.Subscript) and text_of(node.value) in ("os.environ", "environ"):
            how, name = "os.environ[]", literal_string(node.slice)
        elif isinstance(node, ast.Call):
            func = text_of(node.func) or ""
            if func in ("os.getenv", "getenv", "os.environ.get", "environ.get", "os.environ.setdefault"):
                how = func
                name = literal_string(node.args[0]) if node.args else None
                if len(node.args) > 1:
                    default = text_of(node.args[1])
        if how and name:
            self.result["env"].append({"name": name, "line": node.lineno, "scope": scope or self.scope_at(node.lineno), "how": how, "default": default})

    def check_file(self, node: ast.AST, scope: str) -> None:
        if not isinstance(node, ast.Call):
            return
        func = node.func
        path = None
        mode = "read"
        if isinstance(func, ast.Name) and func.id == "open" and node.args:
            path = literal_string(node.args[0])
            mode_text = literal_string(node.args[1]) if len(node.args) > 1 else None
            for keyword in node.keywords:
                if keyword.arg == "mode":
                    mode_text = literal_string(keyword.value)
            if mode_text and any(c in mode_text for c in "wax"):
                mode = "write"
        elif isinstance(func, ast.Attribute) and func.attr in FILE_READERS:
            inner = func.value
            if isinstance(inner, ast.Call) and text_of(inner.func) in ("Path", "pathlib.Path") and inner.args:
                path = literal_string(inner.args[0])
                mode = FILE_READERS[func.attr]
        elif isinstance(func, ast.Attribute) and func.attr in ("safe_load", "load") and node.args and isinstance(node.args[0], ast.Call):
            return
        if path:
            self.result["files"].append({"path": path, "line": node.lineno, "scope": scope or self.scope_at(node.lineno), "mode": mode})

    def check_hardcoded(self, node: ast.AST, scope: str) -> None:
        if not isinstance(node, ast.Constant) or isinstance(node.value, bool):
            return
        value = node.value
        if isinstance(value, (int, float)):
            if value in SMALL_NUMBERS:
                return
            self.result["hardcoded"].append({"kind": "number", "value": repr(value), "line": node.lineno, "scope": scope})
        elif isinstance(value, str) and len(value) < 300:
            kind = None
            if URL_PATTERN.match(value):
                kind = "url"
            elif IP_PATTERN.match(value):
                kind = "ip"
            elif value.startswith(("/", "~/")) and "/" in value[1:] and " " not in value and "\n" not in value:
                kind = "path"
            if kind:
                self.result["hardcoded"].append({"kind": kind, "value": value[:120], "line": node.lineno, "scope": scope})

    def link_consts(self) -> None:
        by_name = {const["name"]: const for const in self.result["consts"]}
        if not by_name:
            return
        for symbol in self.result["symbols"]:
            if symbol["kind"] not in ("function", "method"):
                continue
            start, end = symbol["line"], symbol["endLine"] or symbol["line"]
            body = "\n".join(self.source.split("\n")[start - 1:end])
            for name, const in by_name.items():
                if re.search(rf"\b{re.escape(name)}\b", body):
                    const["usedBy"].append(symbol["qualname"])


def extract(root: Path, rel: str) -> dict:
    source = (root / rel).read_text(encoding="utf-8", errors="replace")
    try:
        return FileVisitor(rel, source).run()
    except SyntaxError as error:
        return {"path": rel, "language": "python", "lines": source.count("\n") + 1, "summary": "", "error": f"syntax error line {error.lineno}",
                "imports": [], "symbols": [], "consts": [], "env": [], "files": [], "hardcoded": []}


def main() -> None:
    root = Path(sys.argv[1])
    paths = sys.stdin.read().split("\n") if sys.argv[2:] == ["--stdin"] else sys.argv[2:]
    results = [extract(root, rel) for rel in paths if rel.strip()]
    json.dump(results, sys.stdout)


if __name__ == "__main__":
    main()
