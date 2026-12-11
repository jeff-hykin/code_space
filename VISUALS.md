# Custom visuals for a file

Any file can have its own visual, written by an agent (or by hand). code_space finds it automatically and shows it in the
**Visual** tab whenever that file, or something inside it, is selected.

## Where to put it

The first of these that exists is used:

1. `<repo>/.code_space/visuals/<path/to/file.py>.html`
2. `<repo>/<path/to/file.py>.visual.html`, next to the file
3. In this tool's repo: `.code_space/visuals/<repo folder name>/<path/to/file.py>.html`. Use this for visuals you
   don't want to commit to the target repo. The example `.code_space/visuals/dimos/dimos/mapping/occupancy/path_resampling.py.html` lives here.

## What the page gets

The page runs in an iframe. Once it has loaded it receives one message:

```js
addEventListener("message", (event) => {
    if (event.data?.type === "code_space:file") {
        // event.data.detail: the file's symbols, imports, consts, env reads, calls, callers (see SCHEMA.md)
        // event.data.selection: what is selected (e.g. { type: "symbol", id: "path::Class.method" })
    }
})
```

The page can also send requests to code_space:

| send | reply |
|---|---|
| `{ type: "code_space:simulate", id, request: { path, function, inputs } }` | `{ type: "code_space:simulate:result", id, result }`. This really runs the function. `inputs` maps each param to `{ sample: "<id>" }` or `{ value: <json> }`. |
| `{ type: "code_space:source", id, path, from, to }` | `{ type: "code_space:source:result", id, result: { text } }` |
| `{ type: "code_space:select", info: { type: "symbol", id: "path::qualname" } }` | none (code_space selects that item and flies to it) |

Sample ids for each kind are listed by `/api/simulate/list?path=...&function=...`: point clouds `cube`, `sphere`, `plane_noise`, `two_rooms`; paths `line`, `circle`, `zigzag`, `spiral`; and so on.
