#!/usr/bin/env python3
"""Plain-assert tests for extract/simulate.py sample generation and VIZ serialization. Run: python test/test_helpers.py"""

from __future__ import annotations

import ast
import base64
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import zlib

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "extract"))
import simulate  # noqa: E402


def decode_png(text: str) -> tuple[int, int, int, bytes]:
    """(width, height, color type, raw pixel bytes without filter bytes) from a base64 PNG."""
    data = base64.b64decode(text)
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    offset, idat, header = 8, b"", None
    while offset < len(data):
        (length,) = struct.unpack(">I", data[offset : offset + 4])
        tag = data[offset + 4 : offset + 8]
        body = data[offset + 8 : offset + 8 + length]
        (crc,) = struct.unpack(">I", data[offset + 8 + length : offset + 12 + length])
        assert crc == zlib.crc32(tag + body) & 0xFFFFFFFF, f"bad crc on {tag}"
        if tag == b"IHDR":
            header = struct.unpack(">IIBBBBB", body)
        elif tag == b"IDAT":
            idat += body
        offset += 12 + length
    width, height, _, color_type = header[:4]
    raw = zlib.decompress(idat)
    row = len(raw) // height
    return width, height, color_type, b"".join(raw[r * row + 1 : (r + 1) * row] for r in range(height))


def test_point_samples_are_nx3_floats():
    for sample_id, (_, factory) in simulate.POINTCLOUD_SAMPLES.items():
        points = factory()
        assert points.ndim == 2 and points.shape[1] == 3, sample_id
        assert points.dtype.kind == "f" and len(points) > 100, sample_id
        assert np.isfinite(points).all(), sample_id
    sphere = simulate.cloud_sphere()
    assert np.allclose(np.linalg.norm(sphere, axis=1), 1.0)
    rooms = simulate.cloud_two_rooms()
    assert rooms[:, 0].max() > 7.9 and rooms[:, 2].max() > 2.0


def test_path_samples_follow_dims():
    for dims in (2, 3):
        for sample_id, (_, factory) in simulate.path_samples(dims).items():
            path = factory()
            assert path.shape[1] == dims, (sample_id, dims)
            assert simulate.looks_ordered(path), sample_id


def test_matrix_and_image_samples():
    shapes = {sample_id: factory().shape for sample_id, (_, factory) in simulate.MATRIX_SAMPLES.items()}
    assert shapes == {"identity4": (4, 4), "rot_z30": (4, 4), "random8": (8, 8), "gaussian64": (64, 64)}
    rotation = simulate.matrix_rot_z30()
    assert np.allclose(rotation[:3, :3] @ rotation[:3, :3].T, np.eye(3))
    assert np.isclose(rotation[1, 0], 0.5)
    for sample_id, (_, factory) in simulate.IMAGE_SAMPLES.items():
        image = factory()
        assert image.ndim == 3 and image.shape[2] == 3 and image.dtype == np.uint8, sample_id


def test_samples_are_deterministic():
    assert np.array_equal(simulate.cloud_cube(), simulate.cloud_cube())


def test_scalar_samples():
    assert list(simulate.samples_for("float")) == ["0.0", "0.5", "1.0", "-3.2", "100.0"]
    assert list(simulate.samples_for("int")) == ["0", "1", "10", "1000"]
    assert [factory() for _, factory in simulate.samples_for("bool").values()] == [True, False]
    assert all(isinstance(factory(), str) for _, factory in simulate.samples_for("str").values())


def test_kind_for():
    origins = {"Path": "pathlib", "PointCloud2": "dimos.msgs.sensor_msgs.PointCloud2"}
    nav_origins = {"Path": "dimos.msgs.nav_msgs.Path"}
    cases = [
        (("np.ndarray", "points", None), "pointcloud"),
        (("NDArray[np.float64]", "waypoints", None), "path"),
        (("np.ndarray", "T", None), "matrix"),
        (("np.ndarray", "img", None), "image"),
        (("np.ndarray", "data", None), "array"),
        (("float", "spacing", None), "float"),
        (("int | None", "count", None), "int"),
        (("Optional[bool]", "flag", None), "bool"),
        ((None, "cloud", None), "pointcloud"),
        ((None, "scale", 2.5), "float"),
        ((None, "verbose", False), "bool"),
        (("PointCloud2", "scan", None), "PointCloud2"),
        (("Path", "output", None), None),  # pathlib
        (("Transform", "tf", None), None),  # unknown class: no matrix guess
        (("list[str]", "names", None), None),
    ]
    for (annotation, name, default), expected in cases:
        got = simulate.kind_for(annotation, name, default, origins)
        assert got == expected, (annotation, name, got, expected)
    assert simulate.kind_for("Path", "path", None, nav_origins) == "Path"


def test_path_dims_hint():
    assert simulate.path_dims("np.ndarray", "path", "an Nx2 array") == 2
    assert simulate.path_dims("np.ndarray", "xy_path", "") == 2
    assert simulate.path_dims("np.ndarray", "path", "(N, 3) points") == 3


def test_viz_points_downsample_and_bounds():
    points = np.random.default_rng(1).uniform(-5, 5, (50000, 3))
    viz = simulate.to_viz(points, "pointcloud")
    assert viz["kind"] == "points" and len(viz["points"]) == simulate.MAX_POINTS
    low, high = np.array(viz["bounds"])
    assert (low >= -5).all() and (high <= 5).all()


def test_viz_path_vs_cloud_without_hint():
    assert simulate.to_viz(simulate.path_spiral(3))["kind"] == "path"
    assert simulate.to_viz(simulate.cloud_cube())["kind"] == "points"
    flat = simulate.to_viz(simulate.path_circle(2))
    assert flat["kind"] == "path" and len(flat["poses"][0]) == 3 and flat["poses"][0][2] == 0


def test_viz_matrix_downsample():
    viz = simulate.to_viz(np.arange(200 * 300, dtype=float).reshape(200, 300))
    assert viz["kind"] == "matrix" and viz["shape"] == [200, 300]
    assert len(viz["data"]) <= 64 and len(viz["data"][0]) <= 64
    assert viz["min"] == 0.0
    small = simulate.to_viz(np.eye(4))
    assert small["kind"] == "matrix" and small["data"][0] == [1.0, 0.0, 0.0, 0.0]
    with_nan = simulate.to_viz(np.array([[np.nan, 1.0], [2.0, np.inf]]))
    assert with_nan["data"][0][0] is None and with_nan["max"] == 2.0


def test_viz_image_png_roundtrip():
    image = simulate.image_gradient()
    viz = simulate.to_viz(image)
    assert viz["kind"] == "image" and viz["shape"] == [120, 160, 3]
    width, height, color_type, pixels = decode_png(viz["png"])
    assert (width, height, color_type) == (160, 120, 2)
    assert pixels == image.tobytes()
    gray = simulate.to_viz(np.linspace(0, 1, 100 * 80).reshape(100, 80), "image")
    width, height, color_type, _ = decode_png(gray["png"])
    assert (width, height, color_type) == (80, 100, 0)
    big = simulate.image_viz(np.zeros((2000, 1000, 3), np.uint8))
    assert max(decode_png(big["png"])[:2]) <= simulate.MAX_IMAGE_SIDE


def test_viz_scalars_text_none_containers():
    assert simulate.to_viz(None) == {"kind": "none"}
    assert simulate.to_viz(3) == {"kind": "scalar", "value": 3}
    assert simulate.to_viz(np.float32(0.5)) == {"kind": "scalar", "value": 0.5}
    assert simulate.to_viz(True) == {"kind": "scalar", "value": True}
    assert simulate.to_viz(float("nan"))["value"] == "nan"
    assert simulate.to_viz("x" * 10000)["kind"] == "text" and len(simulate.to_viz("x" * 10000)["text"]) <= simulate.MAX_TEXT + 1
    listed = simulate.to_viz(list(range(100)))
    assert listed["kind"] == "list" and len(listed["items"]) == simulate.MAX_ITEMS
    nested = simulate.to_viz({"a": 1, "b": [np.eye(2)], "c": object()})
    assert nested["kind"] == "dict" and nested["entries"]["a"]["value"] == 1
    assert nested["entries"]["b"]["items"][0]["kind"] == "matrix"
    assert nested["entries"]["c"]["kind"] == "text" and "0x" not in nested["entries"]["c"]["text"]
    assert simulate.to_viz([[0, 0, 0], [1, 0, 0], [2, 0, 0]], "path")["kind"] == "path"


def test_viz_dimos_shaped_objects_by_duck_typing():
    class Position:
        def __init__(self, x, y, z):
            self.x, self.y, self.z = x, y, z

    class PoseStamped:
        def __init__(self, x):
            self.position = Position(x, 0, 0)

    class Path:
        def __init__(self):
            self.poses = [PoseStamped(index) for index in range(5)]

    class PointCloud2:
        def as_numpy(self):
            return simulate.cloud_cube(), None

    assert simulate.to_viz(Path())["poses"][4] == [4.0, 0.0, 0.0]
    assert simulate.to_viz(PointCloud2())["kind"] == "points"
    assert simulate.to_viz(PoseStamped(2))["poses"] == [[2.0, 0.0, 0.0]]


def test_viz_is_json_safe():
    values = [simulate.cloud_two_rooms(), np.array([np.nan, np.inf]), {"m": np.full((3, 3), np.nan)}, float("inf")]
    for value in values:
        json.dumps(simulate.to_viz(value), allow_nan=False)


SAMPLE_MODULE = '''
import numpy as np

def scale(points: np.ndarray, factor: float = 2.0) -> np.ndarray:
    """Scale an Nx3 cloud."""
    return points * factor

def needs_widget(widget: "Widget") -> int:
    return 1

class Tools:
    @staticmethod
    def spin(path: np.ndarray, turns: int) -> np.ndarray:
        return path[::-1]

    def area(self, w: float, h: float) -> float:
        return w * h

    def noisy(self) -> str:
        print("hello from target")
        return "done"
'''


def run_cli(root: str, *args: str) -> dict:
    out = subprocess.run([sys.executable, str(HERE.parent / "extract" / "simulate.py"), "--root", root, *args], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def test_cli_scan_list_and_run():
    with tempfile.TemporaryDirectory() as root:
        Path(root, "sample_mod.py").write_text(SAMPLE_MODULE)
        scanned = {entry["qualname"]: entry for entry in run_cli(root, "--file", "sample_mod.py", "--scan")["functions"]}
        assert set(scanned) == {"scale", "needs_widget", "Tools.spin"}
        assert scanned["scale"]["simulatable"] and scanned["scale"]["kinds"] == ["float", "pointcloud"]
        assert not scanned["needs_widget"]["simulatable"] and "widget" in scanned["needs_widget"]["reason"]

        listed = run_cli(root, "--file", "sample_mod.py", "--function", "scale", "--list")
        assert listed["simulatable"] and listed["returns"] == "np.ndarray"
        assert listed["params"][1]["samples"][0]["id"] == "default"

        ran = run_cli(root, "--file", "sample_mod.py", "--function", "scale", "--inputs", '{"points": {"sample": "sphere"}, "factor": {"value": 3}}')
        assert ran["ok"], ran["error"]
        assert ran["output"]["kind"] == "points" and abs(ran["output"]["bounds"][1][0] - 3.0) < 0.1

        method = run_cli(root, "--file", "sample_mod.py", "--function", "Tools.area", "--inputs", '{"w": {"value": 2}, "h": {"sample": "0.5"}}')
        assert method["ok"] and method["output"] == {"kind": "scalar", "value": 1.0}

        spun = run_cli(root, "--file", "sample_mod.py", "--function", "Tools.spin", "--inputs", '{"path": {"sample": "circle"}, "turns": {"sample": "1"}}')
        assert spun["ok"] and spun["output"]["kind"] == "path"

        noisy = run_cli(root, "--file", "sample_mod.py", "--function", "Tools.noisy")
        assert noisy["ok"] and "hello from target" in noisy["stdout"]

        refused = run_cli(root, "--file", "sample_mod.py", "--function", "needs_widget", "--list")
        assert not refused["simulatable"]


def test_cli_timeout():
    with tempfile.TemporaryDirectory() as root:
        Path(root, "slow_mod.py").write_text("import time\ndef forever(x: float):\n    while True:\n        time.sleep(0.01)\n")
        ran = run_cli(root, "--file", "slow_mod.py", "--function", "forever", "--timeout", "0.5")
        assert not ran["ok"] and "timed out" in ran["error"]


def main() -> None:
    tests = [(name, value) for name, value in globals().items() if name.startswith("test_") and callable(value)]
    failed = 0
    for name, test in tests:
        try:
            test()
            print(f"ok    {name}")
        except Exception as error:
            failed += 1
            print(f"FAIL  {name}: {type(error).__name__}: {error}")
    print(f"{len(tests) - failed}/{len(tests)} passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
