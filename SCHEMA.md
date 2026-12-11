# Extractor output (per file)

Every language extractor turns one source file into one JSON object of this shape. Lines are 1-based. Unknown or
dynamic things are best effort: leave them out rather than guess.

```jsonc
{
    "path": "dimos/core/module.py",          // repo-relative
    "language": "python",                    // "python" | "rust"
    "lines": 412,
    "summary": "first docstring line or //! line, may be empty",
    "imports": [
        // module: dotted python module / rust path ("crate::foo::bar", "std::env", "serde")
        // names: imported names ([] for plain `import x`), level: python relative-import dots (0 if absolute)
        { "module": "dimos.core.stream", "names": ["In", "Out"], "level": 0, "line": 12, "typeOnly": false }
    ],
    "symbols": [
        // kind: "function" | "class" | "method" | "struct" | "enum" | "trait" | "impl" | "mod"
        // qualname is unique within the file: "Module.start", "impl Foo.new" -> "Foo.new"
        {
            "name": "start", "qualname": "Module.start", "kind": "method", "parent": "Module",
            "line": 40, "endLine": 77, "summary": "docstring first line",
            "params": [{ "name": "points", "type": "np.ndarray", "default": null }],
            "returns": "PointCloud2",             // annotation text or null
            "decorators": ["rpc"],                // python decorators / rust attributes (no #[...] wrapper)
            "bases": [],                          // classes: base class names; impl: trait name if `impl Trait for X`
            "isAsync": false,
            // control structure inside the body, nested
            "blocks": [{ "kind": "for", "line": 50, "endLine": 60, "label": "for p in points", "children": [] }],
            // kind: "for" | "while" | "loop" | "if" | "match" | "try" | "with" | "closure"
            "calls": [{ "name": "self._publish", "line": 55 }],   // callee as written (dotted text), no args
            "complexity": 6                       // 1 + number of branch/loop blocks (rough cyclomatic)
        }
    ],
    "consts": [
        // module-level (python UPPER_CASE = literal, rust const/static) and class-level constants
        { "name": "DEFAULT_PORT", "value": "7779", "line": 9, "scope": "" , "usedBy": ["Module.start"] }
    ],
    "env": [
        // os.environ["X"], os.environ.get("X"), os.getenv("X"), std::env::var("X"), env!("X"), option_env!("X")
        { "name": "DIMOS_DEBUG", "line": 30, "scope": "Module.start", "how": "os.getenv", "default": "0" }
    ],
    "files": [
        // reads/writes of literal file paths: open("x"), Path("x").read_text(), fs::read_to_string("x"), include_str!
        { "path": "config/robot.yaml", "line": 88, "scope": "load", "mode": "read" }
    ],
    "hardcoded": [
        // magic numbers inside function bodies (not 0, 1, -1, 2, not in a const definition, not default args),
        // literal URLs, absolute paths, IPs
        { "kind": "number" , "value": "0.35", "line": 61, "scope": "Module.start" }
        // kind: "number" | "url" | "path" | "ip"
    ]
}
```

`calls[].name` is resolved later by `model.js` (same file first, then imported names, then a unique global name).
