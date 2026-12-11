#!/usr/bin/env python3
"""Run one function of a target repo on sample data and print its inputs/output as visualizable JSON.

Run with the target repo's own python. Imports only stdlib + numpy up front; the target code is imported lazily.
"""

from __future__ import annotations

import _fallback  # noqa: F401  (snapshots can import generated modules from the checkout)
import argparse
import ast
import asyncio
import base64
import contextlib
import dataclasses
import importlib
import importlib.util
import inspect
import io
import itertools
import json
import math
import os
from pathlib import Path as FilePath
import re
import struct
import sys
import threading
import time
import traceback
import zlib

import numpy as np

MAX_POINTS = 20000
MAX_POSES = 5000
MAX_MATRIX = 64
MAX_IMAGE_SIDE = 512
MAX_ITEMS = 50
MAX_TEXT = 4000
MAX_DEPTH = 4

# dimos message types we know how to build, by the class name used in annotations
DIMOS_KINDS = ("PointCloud2", "PoseStamped", "Pose", "Path", "Image", "Vector3", "Twist")
NAME_HINTS = {
    "pointcloud": {"points", "point", "cloud", "pcd", "xyz", "pts", "pointcloud", "vertices"},
    "path": {"path", "waypoints", "trajectory", "traj"},
    "matrix": {"matrix", "transform", "rotation", "rot", "mat", "tf"},
    "image": {"image", "img", "frame", "rgb", "picture"},
}
EXACT_NAME_HINTS = {"T": "matrix", "R": "matrix"}
ARRAY_ANNOTATION = re.compile(r"\b(ndarray|NDArray|ArrayLike|array)\b")
PRIMITIVES = ("bool", "int", "float", "str")
# sample used when the caller doesn't pick one
PREFERRED_SAMPLE = {"float": "1.0", "int": "10", "bool": "true"}


# ---------- samples ----------

def _rng() -> np.random.Generator:
    return np.random.default_rng(0)


def cloud_cube() -> np.ndarray:
    return _rng().uniform(-1.0, 1.0, (4000, 3))


def cloud_sphere() -> np.ndarray:
    directions = _rng().normal(size=(4000, 3))
    return directions / np.linalg.norm(directions, axis=1, keepdims=True)


def cloud_plane_noise() -> np.ndarray:
    rng = _rng()
    plane = np.column_stack([rng.uniform(-3, 3, 4000), rng.uniform(-3, 3, 4000), rng.normal(0, 0.02, 4000)])
    outliers = rng.uniform(-3, 3, (200, 3))
    return np.vstack([plane, outliers])


def cloud_two_rooms() -> np.ndarray:
    # two 4x4 m rooms side by side, 2.5 m walls, a doorway in the shared wall, plus a floor
    rng = _rng()
    spacing = 0.05
    walls = []
    heights = np.arange(0.0, 2.5, spacing * 2)
    for x0, x1, y0, y1 in [(0, 8, 0, 0), (0, 8, 4, 4), (0, 0, 0, 4), (8, 8, 0, 4)]:
        length = max(abs(x1 - x0), abs(y1 - y0))
        steps = np.arange(0.0, length, spacing * 2)
        for s in steps:
            x = x0 + (x1 - x0) * s / length
            y = y0 + (y1 - y0) * s / length
            walls.extend((x, y, h) for h in heights)
    for y in np.arange(0.0, 4.0, spacing * 2):
        if not 1.5 < y < 2.5:  # doorway
            walls.extend((4.0, y, h) for h in heights)
    floor = np.column_stack([rng.uniform(0, 8, 3000), rng.uniform(0, 4, 3000), np.zeros(3000)])
    points = np.vstack([np.array(walls), floor])
    return points + rng.normal(0, 0.005, points.shape)


def path_line(dims: int) -> np.ndarray:
    t = np.linspace(0, 5, 50)
    return _path_dims(np.column_stack([t, 0.5 * t, np.zeros_like(t)]), dims)


def path_circle(dims: int) -> np.ndarray:
    t = np.linspace(0, 2 * np.pi, 100)
    return _path_dims(np.column_stack([2 * np.cos(t), 2 * np.sin(t), np.zeros_like(t)]), dims)


def path_zigzag(dims: int) -> np.ndarray:
    corners = np.array([[i, (i % 2) * 1.5, 0.0] for i in range(7)])
    dense = np.vstack([np.linspace(a, b, 10, endpoint=False) for a, b in zip(corners[:-1], corners[1:])] + [corners[-1:]])
    return _path_dims(dense, dims)


def path_spiral(dims: int) -> np.ndarray:
    t = np.linspace(0, 6 * np.pi, 200)
    radius = 0.2 + 0.15 * t
    return _path_dims(np.column_stack([radius * np.cos(t), radius * np.sin(t), 0.1 * t]), dims)


def _path_dims(points: np.ndarray, dims: int) -> np.ndarray:
    return points[:, :dims].copy()


def matrix_rot_z30() -> np.ndarray:
    angle = math.radians(30)
    matrix = np.eye(4)
    matrix[:2, :2] = [[math.cos(angle), -math.sin(angle)], [math.sin(angle), math.cos(angle)]]
    return matrix


def matrix_gaussian64() -> np.ndarray:
    axis = np.linspace(-3, 3, 64)
    xx, yy = np.meshgrid(axis, axis)
    return np.exp(-(xx**2 + yy**2) / 2)


def image_gradient() -> np.ndarray:
    height, width = 120, 160
    image = np.zeros((height, width, 3), np.uint8)
    image[..., 0] = np.linspace(0, 255, width)[None, :]
    image[..., 1] = np.linspace(0, 255, height)[:, None]
    image[..., 2] = 128
    return image


def image_checkerboard() -> np.ndarray:
    tile = 16
    yy, xx = np.mgrid[0:128, 0:128]
    board = (((yy // tile) + (xx // tile)) % 2 * 255).astype(np.uint8)
    return np.repeat(board[..., None], 3, axis=2)


def _samples(*pairs):
    # (id, label, factory) triples -> ordered dict
    return {sample_id: (label, factory) for sample_id, label, factory in pairs}


POINTCLOUD_SAMPLES = _samples(
    ("cube", "cube (4000 pts)", cloud_cube),
    ("sphere", "sphere shell (4000 pts)", cloud_sphere),
    ("plane_noise", "plane + noise + outliers", cloud_plane_noise),
    ("two_rooms", "two rooms with walls", cloud_two_rooms),
)
MATRIX_SAMPLES = _samples(
    ("identity4", "identity 4x4", lambda: np.eye(4)),
    ("rot_z30", "rotation 30° about z (4x4)", matrix_rot_z30),
    ("random8", "random 8x8", lambda: _rng().uniform(-1, 1, (8, 8))),
    ("gaussian64", "gaussian 64x64", matrix_gaussian64),
)
IMAGE_SAMPLES = _samples(
    ("gradient", "gradient 160x120", image_gradient),
    ("checkerboard", "checkerboard 128x128", image_checkerboard),
)


def path_samples(dims: int) -> dict:
    return _samples(
        ("line", f"line ({dims}D)", lambda: path_line(dims)),
        ("circle", f"circle ({dims}D)", lambda: path_circle(dims)),
        ("zigzag", f"zigzag ({dims}D)", lambda: path_zigzag(dims)),
        ("spiral", f"spiral ({dims}D)", lambda: path_spiral(dims)),
    )


def scalar_samples(values: list) -> dict:
    return _samples(*[(json.dumps(value) if not isinstance(value, float) else repr(value), repr(value), (lambda v=value: v)) for value in values])


def _dimos(module: str, name: str):
    return getattr(importlib.import_module(module), name)


def build_pointcloud2(points: np.ndarray):
    PointCloud2 = _dimos("dimos.msgs.sensor_msgs.PointCloud2", "PointCloud2")
    return PointCloud2.from_numpy(np.asarray(points, dtype=np.float32), frame_id="world")


def _yaw_quaternion(yaw: float) -> tuple[float, float, float, float]:
    return (0.0, 0.0, math.sin(yaw / 2), math.cos(yaw / 2))


def build_pose(x: float, y: float, z: float, yaw: float, stamped: bool):
    cls = _dimos("dimos.msgs.geometry_msgs.PoseStamped", "PoseStamped") if stamped else _dimos("dimos.msgs.geometry_msgs.Pose", "Pose")
    return cls(x, y, z, *_yaw_quaternion(yaw))


def build_path(points: np.ndarray):
    Path = _dimos("dimos.msgs.nav_msgs.Path", "Path")
    points = np.asarray(points, dtype=float)
    if points.shape[1] == 2:
        points = np.column_stack([points, np.zeros(len(points))])
    deltas = np.diff(points, axis=0, append=points[-1:] + (points[-1:] - points[-2:-1]))
    poses = [build_pose(*point, math.atan2(delta[1], delta[0]), stamped=True) for point, delta in zip(points, deltas)]
    return Path(frame_id="world", poses=poses)


def build_image(pixels: np.ndarray):
    Image = _dimos("dimos.msgs.sensor_msgs.Image", "Image")
    ImageFormat = _dimos("dimos.msgs.sensor_msgs.Image", "ImageFormat")
    return Image.from_numpy(pixels, format=ImageFormat.RGB, frame_id="camera")


def build_vector3(x: float, y: float, z: float):
    return _dimos("dimos.msgs.geometry_msgs.Vector3", "Vector3")(x, y, z)


def build_twist(linear: tuple, angular: tuple):
    return _dimos("dimos.msgs.geometry_msgs.Twist", "Twist")(linear=list(linear), angular=list(angular))


def _wrap(samples: dict, builder) -> dict:
    return {sample_id: (label, (lambda f=factory: builder(f()))) for sample_id, (label, factory) in samples.items()}


def samples_for(kind: str, dims: int = 3) -> dict:
    """Ordered {id: (label, factory)} for a sample kind."""
    if kind == "pointcloud":
        return POINTCLOUD_SAMPLES
    if kind == "path":
        return path_samples(dims)
    if kind == "matrix":
        return MATRIX_SAMPLES
    if kind == "image":
        return IMAGE_SAMPLES
    if kind == "array":
        return {**POINTCLOUD_SAMPLES, **MATRIX_SAMPLES}
    if kind == "float":
        return scalar_samples([0.0, 0.5, 1.0, -3.2, 100.0])
    if kind == "int":
        return scalar_samples([0, 1, 10, 1000])
    if kind == "bool":
        return scalar_samples([True, False])
    if kind == "str":
        return _samples(("hello", '"hello"', lambda: "hello"), ("empty", '""', lambda: ""), ("words", '"the quick brown fox"', lambda: "the quick brown fox"))
    if kind == "PointCloud2":
        return _wrap(POINTCLOUD_SAMPLES, build_pointcloud2)
    if kind == "Path":
        return _wrap(path_samples(3), build_path)
    if kind in ("Pose", "PoseStamped"):
        stamped = kind == "PoseStamped"
        return _samples(
            ("origin", "origin, facing +x", lambda: build_pose(0, 0, 0, 0, stamped)),
            ("offset", "(2, 1, 0), yaw 45°", lambda: build_pose(2, 1, 0, math.pi / 4, stamped)),
            ("behind", "(-1.5, -2, 0.5), yaw 180°", lambda: build_pose(-1.5, -2, 0.5, math.pi, stamped)),
        )
    if kind == "Image":
        return _wrap(IMAGE_SAMPLES, build_image)
    if kind == "Vector3":
        return _samples(
            ("zero", "(0, 0, 0)", lambda: build_vector3(0, 0, 0)),
            ("unit_x", "(1, 0, 0)", lambda: build_vector3(1, 0, 0)),
            ("xyz", "(1, 2, 3)", lambda: build_vector3(1, 2, 3)),
        )
    if kind == "Twist":
        return _samples(
            ("forward", "0.5 m/s forward", lambda: build_twist((0.5, 0, 0), (0, 0, 0))),
            ("turn", "turn 0.8 rad/s", lambda: build_twist((0, 0, 0), (0, 0, 0.8))),
            ("arc", "forward + turn", lambda: build_twist((0.5, 0, 0), (0, 0, 0.5))),
        )
    return {}


# ---------- choosing kinds ----------

def import_origins(tree: ast.Module) -> dict[str, str]:
    """name -> module it was imported from (any depth, so TYPE_CHECKING imports count)."""
    origins = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            for alias in node.names:
                origins[alias.asname or alias.name] = "." * node.level + (node.module or "")
        elif isinstance(node, ast.Import):
            for alias in node.names:
                origins[alias.asname or alias.name.split(".")[0]] = alias.name
    return origins


def strip_optional(annotation: str) -> str:
    text = annotation.strip().strip("'\"")
    optional = re.fullmatch(r"(?:typing\.)?Optional\[(.*)\]", text)
    if optional:
        text = optional.group(1)
    parts = [part.strip() for part in text.split("|") if part.strip() not in ("None", "")]
    return " | ".join(parts)


def name_hint(name: str) -> str | None:
    if name in EXACT_NAME_HINTS:
        return EXACT_NAME_HINTS[name]
    tokens = set(name.lower().split("_"))
    for kind, words in NAME_HINTS.items():
        if tokens & words:
            return kind
    return None


def is_dimos_name(word: str, origins: dict[str, str]) -> bool:
    origin = origins.get(word, "")
    if word == "Path":
        # pathlib.Path is a file, not a nav path
        return "dimos" in origin or "nav_msgs" in origin
    return "pathlib" not in origin


def kind_for(annotation: str | None, name: str, default: object, origins: dict[str, str]) -> str | None:
    """The sample kind for a param, from its annotation text, then its name, then its default."""
    if annotation:
        text = strip_optional(annotation)
        if text.startswith(("list[", "List[", "tuple[", "Tuple[", "dict[", "Dict[", "Sequence[", "Iterable[", "Callable")):
            return None
        for word in DIMOS_KINDS:
            if re.search(rf"\b{word}\b", text) and is_dimos_name(word, origins):
                return word
        if text in PRIMITIVES:
            return text
        if ARRAY_ANNOTATION.search(text):
            return name_hint(name) or "array"
        if text not in ("Any", "object", "typing.Any"):
            return None
    hinted = name_hint(name)
    if hinted:
        return hinted
    if isinstance(default, bool):
        return "bool"
    for primitive in (int, float, str):
        if type(default) is primitive:
            return primitive.__name__
    return None


def path_dims(annotation: str | None, name: str, doc: str) -> int:
    hint_text = f"{annotation or ''} {name} {doc}"
    if re.search(r"N\s*[x×]\s*2\b|\(\s*N\s*,\s*2\s*\)|(?<![A-Za-z0-9])2[dD](?![A-Za-z])|(?<![A-Za-z])xy(?![A-Za-z])", hint_text):
        return 2
    return 3


# ---------- ast description of a function ----------

def parse_file(path: FilePath) -> ast.Module:
    return ast.parse(path.read_text("utf-8", "replace"), filename=str(path))


def decorator_names(node) -> list[str]:
    return [ast.unparse(decorator).split("(")[0] for decorator in node.decorator_list]


def find_def(tree: ast.Module, qualname: str):
    """(def node, method kind) for a dotted qualname; method kind is None/'static'/'class'/'instance'."""
    body = tree.body
    parts = qualname.split(".")
    node = None
    for index, part in enumerate(parts):
        node = next((child for child in body if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and child.name == part), None)
        if node is None:
            return None, None
        if index < len(parts) - 1:
            if not isinstance(node, ast.ClassDef):
                return None, None
            body = node.body
    if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        return None, None
    if len(parts) == 1:
        return node, None
    names = decorator_names(node)
    if "staticmethod" in names:
        return node, "static"
    if "classmethod" in names:
        return node, "class"
    return node, "instance"


def literal_default(node) -> object:
    try:
        return ast.literal_eval(node)
    except (ValueError, SyntaxError, TypeError):
        return inspect.Parameter.empty


def describe(node, method_kind: str | None, origins: dict[str, str]) -> dict:
    """Params with sample kinds, read from the def's ast."""
    args = node.args
    positional = args.posonlyargs + args.args
    defaults = [None] * (len(positional) - len(args.defaults)) + list(args.defaults)
    entries = [(arg, default, "positional") for arg, default in zip(positional, defaults)]
    entries += [(arg, default, "keyword") for arg, default in zip(args.kwonlyargs, args.kw_defaults)]
    if method_kind in ("instance", "class") and entries:
        entries = entries[1:]  # self / cls
    doc = ast.get_docstring(node) or ""
    params = []
    missing = []
    for arg, default_node, passing in entries:
        annotation = ast.unparse(arg.annotation) if arg.annotation is not None else None
        has_default = default_node is not None
        default = literal_default(default_node) if has_default else inspect.Parameter.empty
        kind = kind_for(annotation, arg.arg, default, origins)
        samples = samples_for(kind, path_dims(annotation, arg.arg, doc)) if kind else {}
        sample_list = [{"id": sample_id, "label": label} for sample_id, (label, _) in samples.items()]
        if has_default:
            sample_list.insert(0, {"id": "default", "label": f"default ({ast.unparse(default_node)})"})
        if kind is None and not has_default:
            missing.append(f"{arg.arg}: {annotation or 'no annotation'}")
        params.append({
            "name": arg.arg,
            "type": annotation,
            "kind": kind or ("default" if has_default else None),
            "samples": sample_list,
            "_passing": passing,
            "_has_default": has_default,
            "_dims": path_dims(annotation, arg.arg, doc),
        })
    reason = f"no sample data for {', '.join(missing)}" if missing else None
    return {
        "params": params,
        "returns": ast.unparse(node.returns) if node.returns is not None else None,
        "reason": reason,
        "doc": doc,
    }


def public_params(params: list[dict]) -> list[dict]:
    return [{key: value for key, value in param.items() if not key.startswith("_")} for param in params]


def scan(root: FilePath, rel: str) -> dict:
    tree = parse_file(root / rel)
    origins = import_origins(tree)
    found = []

    def add(node, qualname: str, method_kind: str | None):
        description = describe(node, method_kind, origins)
        found.append({
            "qualname": qualname,
            "line": node.lineno,
            "simulatable": description["reason"] is None,
            "reason": description["reason"],
            "kinds": sorted({param["kind"] for param in description["params"] if param["kind"]}),
        })

    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            add(node, node.name, None)
        elif isinstance(node, ast.ClassDef):
            for child in node.body:
                if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    names = decorator_names(child)
                    if "staticmethod" in names:
                        add(child, f"{node.name}.{child.name}", "static")
                    elif "classmethod" in names:
                        add(child, f"{node.name}.{child.name}", "class")
    return {"functions": found}


# ---------- importing and resolving the target ----------

def import_target(root: FilePath, rel: str):
    """Import the file as a package module when it sits under root, else straight from its path."""
    root_text = str(root.resolve())
    if root_text not in sys.path:
        sys.path.insert(0, root_text)
    rel_path = FilePath(rel)
    parts = list(rel_path.with_suffix("").parts)
    if parts and parts[-1] == "__init__":
        parts = parts[:-1]
    dotted = ".".join(parts)
    if dotted and all(part.isidentifier() for part in parts):
        try:
            return importlib.import_module(dotted)
        except ModuleNotFoundError as error:
            if error.name and not dotted.startswith(error.name):
                raise
    spec = importlib.util.spec_from_file_location(rel_path.stem, root / rel)
    module = importlib.util.module_from_spec(spec)
    sys.modules[rel_path.stem] = module
    spec.loader.exec_module(module)
    return module


def is_dimos_module_class(cls) -> bool:
    return any(base.__name__ == "Module" and base.__module__.startswith("dimos.core") for base in getattr(cls, "__mro__", ()))


def resolve_callable(module, qualname: str, method_kind: str | None):
    """The callable to run; instance methods get a no-arg instance of their class."""
    parts = qualname.split(".")
    owner = module
    for part in parts[:-1]:
        owner = getattr(owner, part)
    if method_kind == "instance":
        if is_dimos_module_class(owner):
            raise RuntimeError(f"{owner.__name__} is a dimos Module; it needs a running blueprint, not a bare instance")
        try:
            owner = owner()
        except Exception as error:
            raise RuntimeError(f"can't construct {parts[-2]}() with no args: {type(error).__name__}: {error}") from error
    target = getattr(owner, parts[-1])
    return inspect.unwrap(target) if not callable(target) else target


# ---------- building inputs ----------

def build_input(param: dict, choice: dict | None):
    """The argument value for a param, or inspect.Parameter.empty to leave its default."""
    kind = param["kind"]
    if choice is None:
        if param["_has_default"]:
            return inspect.Parameter.empty
        samples = samples_for(kind, param["_dims"])
        sample_id = PREFERRED_SAMPLE.get(kind, next(iter(samples)))
        return samples[sample_id][1]()
    if "value" in choice:
        return value_for_kind(kind, choice["value"])
    sample_id = choice.get("sample")
    if sample_id == "default":
        return inspect.Parameter.empty
    samples = samples_for(kind, param["_dims"]) if kind else {}
    if sample_id not in samples:
        raise ValueError(f"no sample {sample_id!r} for {param['name']} (kind {kind})")
    return samples[sample_id][1]()


def value_for_kind(kind: str | None, value):
    if kind in ("pointcloud", "path", "matrix", "array") and isinstance(value, list):
        return np.asarray(value, dtype=float)
    if kind == "image" and isinstance(value, list):
        return np.asarray(value, dtype=np.uint8)
    if kind == "PointCloud2" and isinstance(value, list):
        return build_pointcloud2(np.asarray(value, dtype=float))
    if kind == "Path" and isinstance(value, list):
        return build_path(np.asarray(value, dtype=float))
    if kind == "Image" and isinstance(value, list):
        return build_image(np.asarray(value, dtype=np.uint8))
    if kind == "Vector3" and isinstance(value, list):
        return build_vector3(*value)
    if kind in ("float", "int") and isinstance(value, (int, float, str)):
        return float(value) if kind == "float" else int(value)
    return value


# ---------- VIZ serialization ----------

def finite(value: float):
    return float(value) if math.isfinite(value) else None


def png_base64(pixels: np.ndarray) -> str:
    """PNG-encode a HxW / HxWx{1,3,4} uint8 array with zlib + struct."""
    if pixels.ndim == 2:
        pixels = pixels[..., None]
    height, width, channels = pixels.shape
    color_type = {1: 0, 3: 2, 4: 6}[channels]
    raw = b"".join(b"\x00" + pixels[row].tobytes() for row in range(height))

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    header = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b"")
    return base64.b64encode(png).decode("ascii")


def to_uint8_image(pixels: np.ndarray) -> np.ndarray:
    pixels = np.asarray(pixels)
    if pixels.ndim == 3 and pixels.shape[2] == 2:
        pixels = pixels[..., 0]
    if pixels.dtype == np.bool_:
        pixels = pixels.astype(np.uint8) * 255
    elif pixels.dtype != np.uint8:
        values = pixels.astype(float)
        finite_values = values[np.isfinite(values)]
        low, high = (finite_values.min(), finite_values.max()) if finite_values.size else (0.0, 1.0)
        if 0 <= low and high <= 1.0 and pixels.dtype.kind == "f":
            low, high = 0.0, 1.0
        scale = 255.0 / (high - low) if high > low else 0.0
        pixels = np.nan_to_num((values - low) * scale, nan=0.0).clip(0, 255).astype(np.uint8)
    stride = max(1, math.ceil(max(pixels.shape[0], pixels.shape[1]) / MAX_IMAGE_SIDE))
    return np.ascontiguousarray(pixels[::stride, ::stride])


def image_viz(pixels: np.ndarray) -> dict:
    shape = list(np.asarray(pixels).shape)
    return {"kind": "image", "png": png_base64(to_uint8_image(pixels)), "shape": shape}


def points_viz(points: np.ndarray) -> dict:
    points = np.asarray(points, dtype=float)
    if points.shape[1] == 2:
        points = np.column_stack([points, np.zeros(len(points))])
    points = points[np.isfinite(points).all(axis=1)]
    if len(points) > MAX_POINTS:
        keep = np.sort(_rng().choice(len(points), MAX_POINTS, replace=False))
        points = points[keep]
    if len(points) == 0:
        return {"kind": "points", "points": [], "bounds": [[0, 0, 0], [0, 0, 0]]}
    return {
        "kind": "points",
        "points": np.round(points, 5).tolist(),
        "bounds": [points.min(axis=0).tolist(), points.max(axis=0).tolist()],
    }


def path_viz(poses: np.ndarray) -> dict:
    poses = np.asarray(poses, dtype=float)
    poses = poses.reshape(-1, poses.shape[-1] if poses.ndim > 1 else 3)
    if poses.shape[1] == 2:
        poses = np.column_stack([poses, np.zeros(len(poses))])
    poses = poses[np.isfinite(poses).all(axis=1)]
    if len(poses) > MAX_POSES:
        poses = poses[np.linspace(0, len(poses) - 1, MAX_POSES).astype(int)]
    return {"kind": "path", "poses": np.round(poses, 5).tolist()}


def matrix_viz(matrix: np.ndarray) -> dict:
    matrix = np.asarray(matrix)
    shape = list(matrix.shape)
    grid = matrix.reshape(1, -1) if matrix.ndim == 1 else matrix.reshape(matrix.shape[0], -1)
    row_stride = max(1, math.ceil(grid.shape[0] / MAX_MATRIX))
    col_stride = max(1, math.ceil(grid.shape[1] / MAX_MATRIX))
    grid = grid[::row_stride, ::col_stride].astype(float)
    finite_values = grid[np.isfinite(grid)]
    return {
        "kind": "matrix",
        "shape": shape,
        "data": [[finite(value) for value in row] for row in grid.tolist()],
        "min": float(finite_values.min()) if finite_values.size else None,
        "max": float(finite_values.max()) if finite_values.size else None,
    }


def looks_ordered(points: np.ndarray) -> bool:
    """A path has small steps compared to its extent; a cloud jumps around."""
    if len(points) < 3:
        return True
    steps = np.linalg.norm(np.diff(points, axis=0), axis=1)
    extent = np.linalg.norm(points.max(axis=0) - points.min(axis=0))
    # a sorted cloud also has small median steps, but it jumps back across the extent often
    return extent == 0 or (np.median(steps) < 0.1 * extent and np.percentile(steps, 95) < 0.25 * extent)


def array_viz(array: np.ndarray, hint: str | None) -> dict:
    if array.dtype == object:
        return list_viz(list(array.flat), hint, 0)
    if array.ndim == 0:
        return scalar_viz(array.item())
    if hint == "image" or (array.ndim == 3 and array.shape[2] in (1, 3, 4) and min(array.shape[:2]) > 4):
        if array.ndim in (2, 3):
            return image_viz(array)
    if array.ndim == 2 and array.shape[1] in (2, 3) and array.dtype.kind in "fiu" and hint != "matrix":
        if hint in ("path", "Path") and array.shape[0] >= 2:
            return path_viz(array)
        if array.shape[0] >= 8:
            cloud_hint = hint in ("pointcloud", "PointCloud2")
            if not cloud_hint and array.shape[0] <= MAX_POSES and looks_ordered(array.astype(float)):
                return path_viz(array)
            return points_viz(array)
    if array.dtype.kind in "fiub":
        return matrix_viz(array.astype(float) if array.dtype.kind == "b" else array)
    return text_viz(array)


def scalar_viz(value) -> dict:
    if isinstance(value, (bool, np.bool_)):
        return {"kind": "scalar", "value": bool(value)}
    if isinstance(value, (int, np.integer)):
        return {"kind": "scalar", "value": int(value)}
    number = float(value)
    return {"kind": "scalar", "value": number if math.isfinite(number) else str(number)}


def text_viz(value) -> dict:
    text = value if isinstance(value, str) else repr(value)
    text = re.sub(r" at 0x[0-9a-fA-F]+", "", text)
    return {"kind": "text", "text": text[:MAX_TEXT] + ("…" if len(text) > MAX_TEXT else "")}


def pose_xyz(pose) -> list[float] | None:
    position = getattr(pose, "position", None)
    if position is None and hasattr(pose, "pose"):
        position = getattr(pose.pose, "position", None)
    if position is None or not all(hasattr(position, axis) for axis in "xyz"):
        return None
    return [float(position.x), float(position.y), float(position.z)]


def list_viz(items: list, hint: str | None, depth: int) -> dict:
    if items and all(pose_xyz(item) is not None for item in items[:20]):
        return path_viz(np.array([pose_xyz(item) for item in items]))
    if len(items) >= 2 and all(isinstance(item, (list, tuple, np.ndarray)) for item in items[:20]):
        with contextlib.suppress(ValueError, TypeError):
            array = np.asarray(items, dtype=float)
            if array.ndim == 2:
                return array_viz(array, hint)
    return {"kind": "list", "items": [to_viz(item, None, depth + 1) for item in items[:MAX_ITEMS]]}


def dimos_viz(value, hint: str | None, depth: int) -> dict | None:
    """Known dimos message types, recognized by class name and shape rather than import."""
    name = type(value).__name__
    if name == "PointCloud2" and hasattr(value, "as_numpy"):
        points, _ = value.as_numpy()
        return points_viz(np.asarray(points).reshape(-1, 3))
    if name == "Path" and isinstance(getattr(value, "poses", None), list):
        xyz = [pose_xyz(pose) for pose in value.poses]
        return path_viz(np.array([p for p in xyz if p is not None]).reshape(-1, 3))
    if name in ("Image", "CompressedImage") and hasattr(value, "as_numpy"):
        pixels = np.asarray(value.as_numpy())
        image_format = str(getattr(getattr(value, "format", None), "value", getattr(value, "format", "")))
        if pixels.ndim == 3 and pixels.shape[2] >= 3 and image_format.startswith("BGR"):
            pixels = pixels[..., [2, 1, 0] + ([3] if pixels.shape[2] == 4 else [])]
        return image_viz(pixels)
    if name == "OccupancyGrid" and isinstance(getattr(value, "grid", None), np.ndarray):
        return matrix_viz(value.grid)
    if name in ("Pose", "PoseStamped", "Transform") and pose_xyz(value) is not None:
        return path_viz(np.array([pose_xyz(value)]))
    if name == "Vector3" and all(hasattr(value, axis) for axis in "xyz"):
        return {"kind": "dict", "entries": {axis: scalar_viz(getattr(value, axis)) for axis in "xyz"}}
    if name == "Twist" and hasattr(value, "linear"):
        return {"kind": "dict", "entries": {part: to_viz(getattr(value, part), None, depth + 1) for part in ("linear", "angular")}}
    return None


def to_viz(value, hint: str | None = None, depth: int = 0) -> dict:
    """Serialize anything to a small VIZ dict."""
    try:
        if value is None:
            return {"kind": "none"}
        if isinstance(value, (bool, int, float, np.number, np.bool_)):
            return scalar_viz(value)
        if isinstance(value, str):
            return text_viz(value)
        if depth > MAX_DEPTH:
            return text_viz(value)
        if isinstance(value, np.ndarray):
            return array_viz(value, hint)
        found = dimos_viz(value, hint, depth)
        if found is not None:
            return found
        if hasattr(value, "detach") and hasattr(value, "cpu"):  # torch tensor
            return array_viz(value.detach().cpu().numpy(), hint)
        if type(value).__module__.startswith("open3d") and hasattr(value, "points"):
            return points_viz(np.asarray(value.points))
        if isinstance(value, dict):
            entries = list(value.items())[:MAX_ITEMS]
            return {"kind": "dict", "entries": {str(key): to_viz(item, None, depth + 1) for key, item in entries}}
        if isinstance(value, (list, tuple, set, frozenset)):
            return list_viz(list(value), hint, depth)
        if dataclasses.is_dataclass(value) and not isinstance(value, type):
            fields = dataclasses.fields(value)[:MAX_ITEMS]
            return {"kind": "dict", "entries": {field.name: to_viz(getattr(value, field.name), None, depth + 1) for field in fields}}
        if hasattr(value, "__array__") and not isinstance(value, type):
            return array_viz(np.asarray(value), hint)
        return text_viz(value)
    except Exception as error:
        return text_viz(f"<unserializable {type(value).__name__}: {error}>")


def output_hint(returns: str | None) -> str | None:
    if not returns:
        return None
    for word, kind in (("Path", "path"), ("PointCloud2", "pointcloud"), ("Image", "image")):
        if re.search(rf"\b{word}\b", returns):
            return kind
    return name_hint(returns.split("[")[0].lower())


def input_hint(params: list[dict]) -> str | None:
    """An unhinted array output likely has the shape kind of the first cloud/path input."""
    return next((param["kind"] for param in params if param["kind"] in ("pointcloud", "path", "image")), None)


# ---------- running ----------

def call_with_timeout(function, args: list, kwargs: dict, timeout: float) -> tuple[object, str, str | None]:
    """(result, captured stdout, error text)."""
    captured = io.StringIO()
    outcome: dict = {}

    def run():
        try:
            with contextlib.redirect_stdout(captured):
                result = function(*args, **kwargs)
                if inspect.iscoroutine(result):
                    result = asyncio.run(result)
                if inspect.isgenerator(result):
                    result = list(itertools.islice(result, MAX_ITEMS))
            outcome["result"] = result
        except BaseException:
            outcome["error"] = traceback.format_exc(limit=8)

    worker = threading.Thread(target=run, daemon=True)
    worker.start()
    worker.join(timeout)
    if worker.is_alive():
        return None, captured.getvalue(), f"timed out after {timeout:g} s"
    return outcome.get("result"), captured.getvalue(), outcome.get("error")


def load_description(root: FilePath, rel: str, qualname: str) -> tuple[dict | None, str | None, str | None]:
    tree = parse_file(root / rel)
    node, method_kind = find_def(tree, qualname)
    if node is None:
        return None, None, f"no function {qualname} in {rel}"
    return describe(node, method_kind, import_origins(tree)), method_kind, None


def list_function(root: FilePath, rel: str, qualname: str) -> dict:
    description, method_kind, problem = load_description(root, rel, qualname)
    if description is None:
        return {"function": qualname, "simulatable": False, "reason": problem, "params": [], "returns": None}
    reason = description["reason"]
    if reason is None:
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                resolve_callable(import_target(root, rel), qualname, method_kind)
        except Exception as error:
            reason = f"{type(error).__name__}: {error}"
    return {
        "function": qualname,
        "simulatable": reason is None,
        "reason": reason,
        "params": public_params(description["params"]),
        "returns": description["returns"],
    }


def simulate(root: FilePath, rel: str, qualname: str, choices: dict, timeout: float) -> dict:
    started = time.monotonic()
    answer = {"ok": False, "inputs": {}, "output": {"kind": "none"}, "stdout": "", "error": None, "seconds": 0.0}
    captured = io.StringIO()
    try:
        description, method_kind, problem = load_description(root, rel, qualname)
        if description is None:
            raise LookupError(problem)
        unknown = set(choices) - {param["name"] for param in description["params"]}
        if unknown:
            raise ValueError(f"unknown params: {', '.join(sorted(unknown))}")
        with contextlib.redirect_stdout(captured):
            function = resolve_callable(import_target(root, rel), qualname, method_kind)
            args, kwargs = [], {}
            # after a positional param keeps its default, later ones must go by keyword
            skipped_positional = False
            for param in description["params"]:
                choice = choices.get(param["name"])
                if param["kind"] in (None, "default") and choice is not None and "value" not in choice and choice.get("sample") != "default":
                    raise ValueError(f"no samples for {param['name']}")
                if param["kind"] is None and not param["_has_default"] and choice is None:
                    raise ValueError(f"no sample data for {param['name']}: {param['type']}")
                value = build_input(param, choice)
                if value is inspect.Parameter.empty:
                    skipped_positional = skipped_positional or param["_passing"] == "positional"
                    continue
                if param["_passing"] == "positional" and not skipped_positional:
                    args.append(value)
                else:
                    kwargs[param["name"]] = value
                answer["inputs"][param["name"]] = to_viz(value, param["kind"])
        result, call_stdout, error = call_with_timeout(function, args, kwargs, timeout)
        answer["stdout"] = (captured.getvalue() + call_stdout)[-MAX_TEXT:]
        answer["error"] = error
        if error is None:
            answer["output"] = to_viz(result, output_hint(description["returns"]) or input_hint(description["params"]))
            answer["ok"] = True
    except Exception:
        answer["stdout"] = captured.getvalue()[-MAX_TEXT:]
        answer["error"] = traceback.format_exc(limit=8)
    answer["seconds"] = round(time.monotonic() - started, 4)
    return answer


def main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True)
    parser.add_argument("--file", default="", help="path relative to --root")
    parser.add_argument("--function", help="qualname, e.g. foo or Cls.method")
    parser.add_argument("--list", action="store_true", help="describe params and their samples")
    parser.add_argument("--scan", action="store_true", help="every function in the file (ast only, no import)")
    parser.add_argument("--inputs", default="{}", help='{"param": {"sample": "id"} | {"value": <json>}}')
    parser.add_argument("--timeout", type=float, default=20.0)
    parser.add_argument("--preview", nargs=2, metavar=("KIND", "ID"), help="one sample as VIZ, for hover previews")
    options = parser.parse_args(argv)

    # keep fd 1 for our JSON: anything the target writes (even from C) goes to stderr
    json_out = os.dup(1)
    os.dup2(2, 1)
    root = FilePath(options.root).expanduser()
    if options.preview:
        kind, sample_id = options.preview
        entry = samples_for(kind).get(sample_id)
        result = {"ok": True, "viz": to_viz(entry[1](), kind)} if entry else {"ok": False, "error": f"no sample {kind}/{sample_id}"}
    elif options.scan:
        result = scan(root, options.file)
    elif not options.function:
        parser.error("--function is required unless --scan")
    elif options.list:
        result = list_function(root, options.file, options.function)
    else:
        result = simulate(root, options.file, options.function, json.loads(options.inputs), options.timeout)
    with contextlib.suppress(BrokenPipeError), os.fdopen(json_out, "wb") as json_file:
        json_file.write((json.dumps(result, allow_nan=False, default=str) + "\n").encode())
    sys.stderr.flush()
    # target code may leave threads running; don't wait for them
    os._exit(0)


if __name__ == "__main__":
    main(sys.argv[1:])
