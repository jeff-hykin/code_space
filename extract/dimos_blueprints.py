#!/usr/bin/env python3
"""List dimos blueprints and describe their runtime topology (modules, streams, topics, rpcs, module refs).

Introspection only: blueprints are imported and composed, never built or run. Run with the dimos checkout's own python.
Reuses the dimos gateway's serializer (experimental/gateway/introspect.py, what GET /blueprints/{name} serves) when the
checkout has it, so stream topics match what runtime wires up after remappings.
"""

from __future__ import annotations

import _fallback  # noqa: F401  (snapshots can import generated modules from the checkout)
import argparse
import contextlib
import importlib
import io
import json
import os
from pathlib import Path
import re
import sys
import traceback


def gateway():
    """The gateway's introspect module, or None on checkouts without it."""
    try:
        return importlib.import_module("experimental.gateway.introspect")
    except Exception:
        return None


def type_name(kind) -> str:
    module = getattr(kind, "__module__", "")
    name = getattr(kind, "__qualname__", None) or getattr(kind, "__name__", None) or repr(kind)
    return str(name) if module in ("builtins", "") else f"{module}.{name}"


def blueprint_source(name: str) -> dict:
    """File and line of a registered blueprint, found without importing it."""
    introspect = gateway()
    if introspect is not None:
        return introspect.blueprint_source(name)
    import importlib.util

    from dimos.robot.all_blueprints import all_blueprints

    module_path, _, attribute = all_blueprints.get(name, "").partition(":")
    spec = importlib.util.find_spec(module_path) if module_path else None
    if spec is None or not spec.origin:
        return {"file": None, "line": None}
    lines = Path(spec.origin).read_text("utf-8", "replace").splitlines()
    pattern = re.compile(rf"{re.escape(attribute)}\s*(:|=(?!=))")
    line = next((number for number, text in enumerate(lines, 1) if pattern.match(text)), 1)
    return {"file": relative_file(spec.origin), "line": line}


def relative_file(file: str) -> str:
    path = Path(file).resolve()
    root = Path.cwd().resolve()
    return str(path.relative_to(root)) if path.is_relative_to(root) else str(path)


def list_blueprints() -> dict:
    from dimos.robot.all_blueprints import all_blueprints

    found = []
    for name in sorted(all_blueprints):
        try:
            source = blueprint_source(name)
        except Exception:
            source = {"file": None, "line": None}
        found.append({"name": name, "file": source["file"], "line": source["line"]})
    return {"blueprints": found}


def composed_blueprint(name: str):
    """The blueprint as runtime resolves it: autoconnected, choices at their defaults."""
    from dimos.robot.get_all_blueprints import get_by_name

    introspect = gateway()
    if introspect is not None:
        return introspect.solid_blueprint(get_by_name(name))
    from dimos.core.coordination.blueprints import autoconnect

    composed = autoconnect(get_by_name(name))
    return composed.solidify(choices={}) if hasattr(composed, "solidify") else composed


def fallback_streams(blueprint) -> list[list[dict]]:
    """Per active module, its streams with the name they're wired under and their topic (gateway logic, copied)."""
    remap, pinned = dict(blueprint.remapping_map), dict(blueprint.transport_map)
    wired: dict[str, set] = {}

    def wire(atom, stream):
        effective = remap.get((atom.name, stream.name), stream.name)
        return effective if isinstance(effective, str) else None

    for atom in blueprint.active_blueprints:
        for stream in atom.streams:
            if wire(atom, stream) is not None:
                wired.setdefault(wire(atom, stream), set()).add(stream.type)

    def topic(atom, stream):
        effective = wire(atom, stream)
        if effective is None:
            return None
        spec = pinned.get((effective, stream.type))
        if spec is not None:
            raw = getattr(spec, "topic", None) or (spec.kwargs.get("topic") if isinstance(getattr(spec, "kwargs", None), dict) else None)
            raw = getattr(raw, "topic", raw)
            return "/" + raw.removeprefix("dimos/").lstrip("/") if isinstance(raw, str) else None
        return f"/{effective}" if len(wired[effective]) == 1 else None

    return [
        [
            {"name": stream.name, "type": type_name(stream.type), "direction": stream.direction, "wire": wire(atom, stream), "topic": topic(atom, stream)}
            for stream in atom.streams
        ]
        for atom in blueprint.active_blueprints
    ]


def module_refs(blueprint) -> dict[str, list[dict]]:
    """Caller atom name -> its resolved module refs (which module provides them, which methods)."""
    try:
        from dimos.core.introspection.blueprint.dot import _resolve_rpc_connections
    except Exception:
        return {}
    atoms = blueprint.active_blueprints
    # RpcConnection names classes; map back to the atom names used for modules
    atom_by_class = {}
    for atom in atoms:
        atom_by_class.setdefault(atom.module.__name__, atom.name)
    refs: dict[str, list[dict]] = {}
    for connection in _resolve_rpc_connections(blueprint):
        caller = atom_by_class.get(connection.caller, connection.caller)
        refs.setdefault(caller, []).append({
            "name": connection.ref_name,
            "provider": atom_by_class.get(connection.provider, connection.provider),
            "contract": connection.contract_name,
            "methods": list(connection.methods),
        })
    return refs


def doc_of(cls) -> str:
    introspect = gateway()
    if introspect is not None:
        return introspect.own_doc(cls)
    import inspect

    return inspect.cleandoc(cls.__dict__.get("__doc__") or "")


def source_of(cls) -> dict:
    introspect = gateway()
    if introspect is not None:
        return introspect.source_of(cls)
    import inspect

    try:
        return {"file": relative_file(inspect.getsourcefile(cls)), "line": inspect.getsourcelines(cls)[1]}
    except (TypeError, OSError):
        return {"file": None, "line": None}


def rpc_names(cls) -> list[str]:
    introspect = gateway()
    if introspect is not None:
        return [rpc["name"] for rpc in introspect.rpcs(cls)]
    from dimos.core.module import Module

    base = set(dict(Module.rpcs))
    return sorted(name for name, function in dict(getattr(cls, "rpcs", {}) or {}).items() if name not in base or getattr(function, "__skill__", False))


def describe_blueprint(name: str) -> dict:
    blueprint = composed_blueprint(name)
    introspect = gateway()
    if introspect is not None:
        streams_per_atom = [entry["streams"] for entry in introspect.blueprint_modules(blueprint, {})]
    else:
        streams_per_atom = fallback_streams(blueprint)
    refs = module_refs(blueprint)
    modules = []
    for atom, streams in zip(blueprint.active_blueprints, streams_per_atom):
        doc = doc_of(atom.module)
        modules.append({
            "name": atom.name,
            "class": type_name(atom.module),
            **source_of(atom.module),
            "doc": doc,
            "summary": doc.split("\n\n")[0].replace("\n", " ")[:300],
            "streams": streams,
            "rpcs": rpc_names(atom.module),
            "refs": refs.get(atom.name, []),
        })
    return {"modules": modules}


def blueprint_entry(name: str) -> dict:
    """One blueprint's record; failures land in `error` instead of stopping the run."""
    entry = {"name": name, "file": None, "line": None, "modules": [], "error": None}
    try:
        entry.update(blueprint_source(name))
    except Exception:
        pass
    try:
        entry.update(describe_blueprint(name))
    except BaseException as error:
        if isinstance(error, KeyboardInterrupt):
            raise
        entry["error"] = f"{type(error).__name__}: {error}"
        entry["traceback"] = traceback.format_exc(limit=6)
    return entry


def main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, help="the dimos checkout")
    parser.add_argument("--list", action="store_true", help="names, files and lines only (no blueprint imports)")
    parser.add_argument("--names", help="comma-separated blueprint names to describe")
    parser.add_argument("--all", action="store_true", help="describe every registered blueprint")
    options = parser.parse_args(argv)

    root = Path(options.root).expanduser().resolve()
    os.chdir(root)
    sys.path.insert(0, str(root))
    # keep fd 1 for our JSON: dimos logging and native libs write to stderr instead
    json_out = os.dup(1)
    os.dup2(2, 1)
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            if options.list:
                result = list_blueprints()
            else:
                if options.all:
                    from dimos.robot.all_blueprints import all_blueprints

                    names = sorted(all_blueprints)
                elif options.names:
                    names = [name.strip() for name in options.names.split(",") if name.strip()]
                else:
                    parser.error("pass --list, --names or --all")
                result = {"blueprints": [blueprint_entry(name) for name in names]}
    except Exception as error:
        result = {"blueprints": [], "error": f"{type(error).__name__}: {error}"}
    with contextlib.suppress(BrokenPipeError), os.fdopen(json_out, "wb") as json_file:
        json_file.write((json.dumps(result, default=str) + "\n").encode())
    sys.stderr.flush()
    # composed blueprints may leave threads behind; don't wait on them
    os._exit(0)


if __name__ == "__main__":
    main(sys.argv[1:])
