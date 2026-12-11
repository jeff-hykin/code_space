// Simulate: pick sample inputs for a function (hover a sample to preview it), run it for real, see the output.
import { h, api, baseName } from "./util.js"
import { renderViz } from "./viz.js"
import { select, navigate } from "./app.js"

export async function renderSimulate(app, panel) {
    const selection = app.selection
    let path = null
    let qualname = null
    if (selection?.type === "symbol") {
        ;[path, qualname] = selection.id.split("::")
    } else if (app.route.view === "function") {
        path = app.route.path
        qualname = app.route.symbol
    }
    const filePath = path ?? (selection?.type === "file" ? selection.id : app.route.path)
    if (!qualname) {
        // no function chosen: list the runnable ones in this file
        if (!filePath || !filePath.endsWith(".py")) {
            panel.replaceChildren(h("div", { class: "empty" }, "Select a Python function to run it on sample data."))
            return
        }
        panel.replaceChildren(h("h2", {}, baseName(filePath)), h("div", { class: "empty" }, "Looking for functions that can run on sample data…"))
        const scan = await api(`/api/simulate/scan?path=${encodeURIComponent(filePath)}`)
        const runnable = (scan.functions ?? []).filter((item) => item.simulatable)
        panel.replaceChildren(
            h("h2", {}, baseName(filePath)),
            h("p", { class: "muted" }, runnable.length ? "These can run on generated sample data:" : "Nothing here takes inputs we can generate (point clouds, paths, matrices, images, numbers, dimos messages)."),
            h("div", { class: "list" }, runnable.map((item) => h("button", { onclick: () => select({ type: "symbol", id: `${filePath}::${item.qualname}` }).then(() => renderSimulate(app, panel)) }, h("span", {}, item.qualname), h("small", {}, item.kinds.join(", "))))),
        )
        return
    }
    if (!path.endsWith(".py")) {
        panel.replaceChildren(h("h2", {}, qualname), h("div", { class: "empty" }, "Simulation runs Python functions. Rust functions are shown structurally only."))
        return
    }
    panel.replaceChildren(h("h2", {}, `${qualname}()`), h("div", { class: "empty" }, "Reading parameters…"))
    const info = await api(`/api/simulate/list?path=${encodeURIComponent(path)}&function=${encodeURIComponent(qualname)}`)
    if (!info.simulatable) {
        panel.replaceChildren(h("h2", {}, `${qualname}()`), h("p", { class: "muted" }, `Can't run this one on sample data: ${info.reason ?? info.error ?? "unknown"}.`))
        return
    }
    const choices = {}
    const preview = h("div")
    const output = h("div")
    const params = info.params.map((param) => {
        const buttons = []
        const pick = (sample, button) => {
            choices[param.name] = { sample: sample.id }
            buttons.forEach((other) => other.setAttribute("aria-pressed", String(other === button)))
        }
        for (const sample of param.samples) {
            const button = h("button", {
                "aria-pressed": "false",
                onclick: () => pick(sample, button),
                onmouseenter: async () => {
                    // hover = preview the sample, nothing runs
                    preview.replaceChildren(h("div", { class: "muted" }, `${param.name} = ${sample.label}`))
                    const result = await api(`/api/simulate/preview?kind=${encodeURIComponent(param.kind)}&id=${encodeURIComponent(sample.id)}`)
                    if (result.ok) {
                        preview.replaceChildren(renderViz(result.viz, `preview: ${param.name} = ${sample.label}`))
                    }
                },
            }, sample.label)
            buttons.push(button)
        }
        // start from the declared default, else an interesting sample (not a straight line or zero)
        const preferred = ["default", "zigzag", "two_rooms", "offset", "0.5", "10", "gradient", "rot_z30", "forward"]
        const index = Math.max(0, param.samples.findIndex((sample) => preferred.some((id) => sample.id === id || sample.id.startsWith(id))))
        if (param.samples[index]) {
            pick(param.samples[index], buttons[index])
        }
        return h("div", { class: "sim-param" }, h("b", {}, param.name), h("small", { style: { display: "inline", marginLeft: "6px" } }, `${param.type ?? ""} → ${param.kind}`), h("div", { class: "samples" }, buttons))
    })
    const run = h("button", { class: "primary", onclick: async () => {
        run.disabled = true
        run.textContent = "Running…"
        output.replaceChildren(h("div", { class: "muted" }, "Running the real function in the repo's Python…"))
        const result = await api("/api/simulate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, function: qualname, inputs: choices }) })
        run.disabled = false
        run.textContent = "Run again"
        if (!result.ok) {
            output.replaceChildren(h("h3", {}, "ERROR"), h("pre", { class: "snippet", style: { whiteSpace: "pre-wrap" } }, (result.error ?? "failed").slice(-1500)))
            return
        }
        output.replaceChildren(
            h("h3", {}, `OUTPUT · ${result.seconds?.toFixed?.(2) ?? "?"} s`),
            renderViz(result.output, info.returns ? `returns ${info.returns}` : "returns"),
            h("h3", {}, "INPUTS USED"),
            ...Object.entries(result.inputs ?? {}).map(([name, viz]) => renderViz(viz, name)),
            result.stdout ? h("h3", {}, "PRINTED") : null,
            result.stdout ? h("pre", { class: "snippet" }, result.stdout.slice(-2000)) : null,
        )
        app.lastSimulation = { path, qualname, result }
    } }, "Run on samples")
    panel.replaceChildren(
        h("h2", {}, `${qualname}()`),
        h("small", {}, path),
        h("p", { class: "muted" }, "Pick a sample per input (hover to preview). Run executes the real function once, with a timeout."),
        ...params,
        run,
        preview,
        output,
    )
}
