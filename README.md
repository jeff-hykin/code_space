# code_space

Point it at a Python or Rust **PR, branch, folder, file or function** and walk around the code in 3D.
Inspired by (and borrowing the visual language of) [mustafab0/code-space](https://github.com/mustafab0/code-space), but
generic: no agent has to write a map first. Everything is extracted from the source.

```sh
deno run -A main.js 5766 --repo ~/repos/dimos                                       # a PR
deno run -A main.js jeff/feat/python_native_rpc --repo ~/repos/dimos                # a branch
deno run -A main.js ~/repos/dimos                                                   # a whole repo
deno run -A main.js ~/repos/dimos/dimos/core/module.py                              # a file
deno run -A main.js ~/repos/dimos/dimos/mapping/occupancy/path_resampling.py::smooth_resample_path   # a function
```

PRs and branches are read from git objects (`git cat-file`), so your checkout is never touched.

## Views

- **Universe**: every file is a building in its folder's block (height = lines). Imports are arcs; red arcs and red rings
  mark import cycles. External packages are **planets** sized by installed size (from the venv's dist-info RECORDs and the
  cargo registry; declared in pyproject.toml / Cargo.toml / flake.nix). Env vars and files opened by a literal path are
  **satellites**. URDF robots stand over their folder, and images and meshes float above theirs. Layouts: City (folder
  treemap), Import tree (layered by import depth, back edges red), Galaxy (folder clusters).
- **Changes** (PRs and branches): only the changed files plus their import neighbors, colored added / modified / deleted,
  with a tour that walks the changed files foundations-first.
- **File**: classes are platforms and functions are buildings. Rings are loops, color is complexity, tanks are constants,
  beacons are env vars. Calls arc between buildings, and gates lead to other files (callers come in from the left).
  A call-tree layout is also available.
- **Function**: the call tree hangs downward across files. Recursion shows as a red arc climbing back up; calls already
  drawn elsewhere get a thin grey link. Callers can be shown upward.
- **Blueprints** (dimos): a blueprint's modules as buildings, each output a mast and each input a dish. Every topic flies
  at its own height, and pulses show which way data moves. RPC references are purple arches. Inputs nobody publishes are
  marked red. The data is the same as the dimos-desktop blueprint graph's (the gateway's introspection).

## Connections ("spectrums") you can switch on and off

Imports, function calls, env vars and key files, constants, structure (class → method → loop), packages, topic flow,
RPC references, and assets. Simplify with: hide tests, **only big imports** (the target reaches more files than 80% of
the repo and isn't a util, or the edge is part of an import cycle), hide stdlib, and heat maps for hardcoded values,
tangled folders and complexity.

## Details on demand

Hovering shows one name and one line. Clicking opens the inspector, with short lists and "show more" buttons; source
appears only when you ask for it. Double-click goes inside, Escape comes back.

## Simulate

The Simulate tab shows which inputs a function takes and lets you pick a sample for each (point clouds, paths, matrices,
images, numbers, dimos `PointCloud2` / `Path` / `Pose` / `Image` / `Twist`). Hovering a sample previews it. **Run**
executes the real function once in the repo's own `.venv` and draws the output: 3D points or a path, a heatmap, an image,
or a number.

## Custom visuals

Agents can add a per-file visual page: see [VISUALS.md](VISUALS.md).

## Layout

`main.js` (CLI) → `lib/git.js` (targets) → `lib/analyze.js` (extract with a cache, then build the model) →
`lib/server.js` (API). The extractors are `extract/python.py` (stdlib `ast`), `extract/rust.js` (tree-sitter),
`extract/deps.js`, `extract/simulate.py` and `extract/dimos_blueprints.py`. The web app (`web/`) is plain JS and three.js
with no build step.

Tests: `deno test -A test/` and `python3 test/test_helpers.py`.

Everything is best effort: Python can import and call things dynamically, and calls are resolved by name (same file,
then imports, then a unique global name, marked "best guess").
