// Inspector panels: a short header first, details behind "show more", source only on request.
import { h, fill, api, baseName, plural, fmtBytes, fmtLines, touches, escapeHtml } from "./util.js"
import { fileDetail, navigate, select, openSource, openDiff, showTab } from "./app.js"

/** A list that shows `limit` rows and a "show N more" button. */
function shortList(items, render, limit = 6) {
    const container = h("div", { class: "list" })
    const draw = (count) => {
        fill(container, ...items.slice(0, count).map(render))
        if (items.length > count) {
            container.append(h("button", { class: "more", onclick: () => draw(items.length) }, `show ${items.length - count} more`))
        }
    }
    draw(limit)
    return container
}

const row = (label, note, onclick, title) => h("button", { onclick, title: title ?? label }, h("span", {}, label), note ? h("small", {}, note) : null)
const stat = (value, label) => h("div", {}, h("b", {}, value), h("span", {}, label))
const chip = (text, className = "") => h("span", { class: `kind ${className}` }, text)

export async function inspectFile(app, info, panel) {
    const path = info.id
    const node = app.filesByPath.get(path)
    if (!node) {
        fill(panel, h("div", { class: "empty" }, path))
        return
    }
    fill(panel, h("h2", {}, baseName(path)), h("small", {}, path), h("div", { class: "empty" }, "Loading…"))
    const detail = node.changed === "deleted" ? { symbols: [], imports: [], env: [], files: [], hardcoded: [], consts: [], callers: [] } : await fileDetail(path)
    const imports = app.model.edges.filter((edge) => edge.from === path)
    const importedBy = app.model.edges.filter((edge) => edge.to === path)
    const externals = app.model.externalEdges.filter((edge) => edge.from === path)
    const symbols = (detail.symbols ?? []).filter((symbol) => symbol.kind !== "impl")
    const changedSymbols = symbols.filter((symbol) => touches(node.changedLines, symbol.line, symbol.endLine ?? symbol.line))
    fill(panel, 
        h("h2", {}, baseName(path)),
        h("small", {}, path),
        h("div", { style: { margin: "6px 0" } },
            chip(node.language),
            node.changed ? chip(node.changed, node.changed) : null,
            node.isTest ? chip("test") : null,
            node.isUtil ? chip("util") : null,
            node.isBig ? chip("big import") : null,
            node.cycle !== null ? chip("import cycle", "danger") : null,
            app.model.visuals.includes(path) ? chip("custom visual") : null,
        ),
        node.summary ? h("p", {}, node.summary) : null,
        h("div", { class: "stats" }, stat(node.lines, "lines"), stat(node.counts.functions, "functions"), stat(node.counts.classes, "classes"), stat(node.metrics.fanIn, "imported by"), stat(node.metrics.fanOut, "imports"), stat(node.metrics.transitive, "reaches")),
        h("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
            h("button", { class: "primary", onclick: () => navigate({ view: "file", path }) }, "Go inside"),
            node.changed !== "deleted" ? h("button", { onclick: () => openSource(path, null, null, node.changedLines) }, "Source") : null,
            node.changed ? h("button", { onclick: () => openDiff(path) }, "Diff") : null,
            app.model.visuals.includes(path) ? h("button", { onclick: () => showTab("visual") }, "Custom visual") : null,
        ),
        changedSymbols.length ? h("h3", {}, `CHANGED HERE (${changedSymbols.length})`) : null,
        changedSymbols.length ? shortList(changedSymbols, (symbol) => row(symbol.qualname, symbol.kind, () => navigate({ view: "function", path, symbol: symbol.qualname }))) : null,
        h("h3", {}, `SYMBOLS (${symbols.length})`),
        shortList(symbols.filter((symbol) => !symbol.parent || symbol.kind === "class"), (symbol) => row(symbol.qualname, symbol.kind, () => navigate(symbol.kind === "function" || symbol.kind === "method" ? { view: "function", path, symbol: symbol.qualname } : { view: "file", path }))),
        imports.length ? h("h3", {}, `IMPORTS (${imports.length})`) : null,
        imports.length ? shortList(imports, (edge) => row(edge.to, edge.back || edge.inCycle ? "cycle" : edge.typeOnly ? "types" : "", () => select({ type: "file", id: edge.to }, { fly: true }))) : null,
        importedBy.length ? h("h3", {}, `IMPORTED BY (${importedBy.length})`) : null,
        importedBy.length ? shortList(importedBy, (edge) => row(edge.from, "", () => select({ type: "file", id: edge.from }, { fly: true }))) : null,
        externals.length ? h("h3", {}, `PACKAGES (${new Set(externals.map((edge) => edge.to)).size})`) : null,
        externals.length ? shortList([...new Set(externals.map((edge) => edge.to))], (id) => row(app.model.externals.find((external) => external.id === id)?.name ?? id, "", () => select({ type: "external", id, external: app.model.externals.find((external) => external.id === id) }))) : null,
        detail.env?.length ? h("h3", {}, `ENV VARS (${detail.env.length})`) : null,
        detail.env?.length ? shortList(detail.env, (env) => row(env.name, `line ${env.line}`, () => openSource(path, env.line, env.line))) : null,
        detail.files?.length ? h("h3", {}, `FILES READ (${detail.files.length})`) : null,
        detail.files?.length ? shortList(detail.files, (file) => row(file.path, `${file.mode} · line ${file.line}`, () => openSource(path, file.line, file.line))) : null,
        detail.hardcoded?.length ? h("h3", {}, `HARDCODED VALUES (${detail.hardcoded.length})`) : null,
        detail.hardcoded?.length ? shortList(detail.hardcoded, (item) => row(item.value, `${item.kind} · ${item.scope || "module"}:${item.line}`, () => openSource(path, item.line, item.line)), 4) : null,
    )
}

export async function inspectFolder(app, info, panel) {
    const folder = info.info ?? app.model.folders.find((candidate) => candidate.id === info.id)
    const files = app.model.files.filter((file) => file.folder === info.id || file.folder.startsWith(`${info.id}/`))
    const paths = new Set(files.map((file) => file.path))
    const outbound = new Map()
    const inbound = new Map()
    for (const edge of app.model.edges) {
        if (paths.has(edge.from) && !paths.has(edge.to)) {
            const key = edge.to.split("/").slice(0, -1).join("/")
            outbound.set(key, (outbound.get(key) ?? 0) + 1)
        }
        if (paths.has(edge.to) && !paths.has(edge.from)) {
            const key = edge.from.split("/").slice(0, -1).join("/")
            inbound.set(key, (inbound.get(key) ?? 0) + 1)
        }
    }
    const cycles = new Set(files.map((file) => file.cycle).filter((cycle) => cycle !== null))
    fill(panel, 
        h("h2", {}, `${info.id}/`),
        h("small", {}, "folder"),
        h("div", { class: "stats" }, stat(files.length, "files"), stat(files.reduce((sum, file) => sum + file.lines, 0), "lines"), stat(cycles.size, "cycles"), stat(folder ? Math.round(folder.tangle * 100) : "—", "tangle %"), stat(outbound.size, "uses folders"), stat(inbound.size, "used by")),
        h("p", { class: "muted" }, "Tangle is how densely the files in this folder import each other, plus import cycles. High tangle = spaghetti."),
        h("h3", {}, "IMPORTS MOST FROM"),
        shortList([...outbound.entries()].sort((a, b) => b[1] - a[1]), ([key, count]) => row(`${key}/`, `${count}`, () => {}), 5),
        h("h3", {}, "IMPORTED MOST BY"),
        shortList([...inbound.entries()].sort((a, b) => b[1] - a[1]), ([key, count]) => row(`${key}/`, `${count}`, () => {}), 5),
        h("h3", {}, "BIGGEST FILES"),
        shortList([...files].sort((a, b) => b.lines - a.lines), (file) => row(baseName(file.path), `${file.lines} lines`, () => select({ type: "file", id: file.path }, { fly: true })), 5),
    )
}

export async function inspectExternal(app, info, panel) {
    const external = info.external ?? app.model.externals.find((candidate) => candidate.id === info.id)
    const importers = [...new Set(app.model.externalEdges.filter((edge) => edge.to === external.id).map((edge) => edge.from))]
    fill(panel, 
        h("h2", {}, external.name),
        h("small", {}, external.stdlib ? "standard library" : `${external.ecosystem} package${external.version ? ` ${external.version}` : ""}`),
        h("div", { class: "stats" }, stat(external.loc ? fmtLines(external.loc).replace(" lines", "") : "?", "lines upstream"), stat(fmtBytes(external.bytes).replace("size unknown", "?"), "installed"), stat(importers.length, "importers")),
        external.upstream?.length ? h("p", { class: "muted" }, "Code: ", external.upstream.map((repo) => h("a", { href: `https://github.com/${repo}`, target: "_blank" }, repo)).flatMap((link, index) => (index ? [" + ", link] : [link])), external.languages?.length ? ` · ${external.languages.join(", ")}` : "") : null,
        external.declaredIn?.length ? h("p", { class: "muted" }, `Declared in ${external.declaredIn.join(", ")}`) : !external.stdlib ? h("p", { class: "muted" }, "Not declared in any manifest — imported without being a listed dependency.") : null,
        h("h3", {}, "IMPORTED BY"),
        shortList(importers, (path) => row(path, "", () => select({ type: "file", id: path }, { fly: true }))),
    )
}

export async function inspectEnv(app, info, panel) {
    const item = info.item ?? app.model.env.find((env) => env.id === info.id)
    fill(panel, 
        h("h2", {}, item.name),
        h("small", {}, "environment variable"),
        h("p", { class: "muted" }, `Read in ${plural(item.readers.length, "place")}. Defaults differ between readers when they disagree below.`),
        h("h3", {}, "READ BY"),
        shortList(item.readers, (reader) => row(`${baseName(reader.file)}:${reader.line}`, reader.default ? `default ${reader.default}` : "no default", () => openSource(reader.file, reader.line, reader.line), `${reader.file} · ${reader.scope}`), 8),
    )
}

export async function inspectKeyFile(app, info, panel) {
    const item = info.item ?? app.model.keyFiles.find((file) => file.id === info.id)
    fill(panel, 
        h("h2", {}, item.path ?? item.name),
        h("small", {}, "file opened by a literal path"),
        h("h3", {}, "OPENED BY"),
        shortList(item.readers, (reader) => row(`${baseName(reader.file)}:${reader.line}`, reader.mode, () => openSource(reader.file, reader.line, reader.line)), 8),
    )
}

export async function inspectAsset(app, info, panel) {
    const asset = info.asset
    fill(panel, 
        h("h2", {}, baseName(asset.path)),
        h("small", {}, asset.path),
        h("div", { style: { margin: "6px 0" } }, chip(asset.kind)),
        asset.kind === "urdf" ? h("div", { class: "stats" }, stat(asset.links, "links"), stat(asset.joints, "joints"), stat(asset.meshes?.length ?? 0, "meshes")) : h("div", { class: "stats" }, stat(fmtBytes(asset.bytes), "size")),
        asset.kind === "image" ? h("img", { src: `/repo/${asset.path}`, style: { width: "100%", borderRadius: "8px", marginTop: "8px" } }) : null,
        h("button", { onclick: () => window.open(`/repo/${asset.path}`) }, "Open file"),
    )
}

/** Function / method / class inside a file. */
export async function inspectSymbol(app, info, panel) {
    const [path, qualname] = info.id.split("::")
    const detail = await fileDetail(path)
    const symbol = (detail.symbols ?? []).find((candidate) => candidate.qualname === qualname)
    if (!symbol) {
        fill(panel, h("h2", {}, qualname), h("p", { class: "muted" }, `Defined outside the analyzed code (${path || "unknown"}).`))
        return
    }
    const node = app.filesByPath.get(path)
    const changed = touches(node?.changedLines, symbol.line, symbol.endLine ?? symbol.line)
    const calls = detail.calls?.[qualname] ?? []
    const resolved = calls.filter((call) => call.target)
    const callers = (detail.callers ?? []).filter((caller) => caller.to === info.id)
    const internalCallers = Object.entries(detail.calls ?? {}).filter(([, list]) => list.some((call) => call.target === info.id)).map(([from]) => `${path}::${from}`)
    const signature = symbol.kind === "function" || symbol.kind === "method" ? `${symbol.isAsync ? "async " : ""}${symbol.name}(${symbol.params.map((param) => `${param.name}${param.type ? `: ${param.type}` : ""}`).join(", ")})${symbol.returns ? ` -> ${symbol.returns}` : ""}` : `${symbol.kind} ${symbol.name}${symbol.bases?.length ? `(${symbol.bases.join(", ")})` : ""}`
    const snippet = h("pre", { class: "snippet" }, "…")
    fill(panel, 
        h("h2", {}, symbol.qualname),
        h("small", {}, `${path}:${symbol.line}`),
        h("div", { style: { margin: "6px 0" } }, chip(symbol.kind), changed ? chip("changed", "modified") : null, symbol.decorators?.slice(0, 3).map((decorator) => chip(`@${decorator.slice(0, 24)}`))),
        h("pre", { class: "snippet", style: { whiteSpace: "pre-wrap" } }, signature),
        symbol.summary ? h("p", {}, symbol.summary) : null,
        h("div", { class: "stats" }, stat((symbol.endLine ?? symbol.line) - symbol.line + 1, "lines"), stat(symbol.complexity ?? 1, "complexity"), stat(resolved.length, "calls")),
        h("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
            symbol.kind === "function" || symbol.kind === "method" ? h("button", { class: "primary", onclick: () => navigate({ view: "function", path, symbol: qualname }) }, "Call tree") : null,
            h("button", { onclick: () => openSource(path, symbol.line, symbol.endLine, node?.changedLines ?? []) }, "Full source"),
            symbol.kind === "function" || symbol.kind === "method" ? h("button", { onclick: () => showTab("simulate") }, "Simulate") : null,
        ),
        symbol.blocks?.length ? h("h3", {}, "SHAPE") : null,
        symbol.blocks?.length ? flowchart(symbol) : null,
        h("h3", {}, "SOURCE"),
        snippet,
        resolved.length ? h("h3", {}, `CALLS (${resolved.length})`) : null,
        resolved.length ? shortList(dedupe(resolved, (call) => call.target), (call) => row(call.target.split("::")[1] ?? call.name, call.confidence === "guess" ? "best guess" : call.target.split("::")[0] === path ? "" : baseName(call.target.split("::")[0]), () => goToSymbol(call.target))) : null,
        callers.length + internalCallers.length ? h("h3", {}, `CALLED BY (${callers.length + internalCallers.length})`) : null,
        callers.length + internalCallers.length ? shortList([...internalCallers, ...callers.map((caller) => caller.from)], (id) => row(id.split("::")[1], baseName(id.split("::")[0]), () => goToSymbol(id))) : null,
    )
    // a short snippet: the first 18 lines, changed lines marked
    const end = Math.min(symbol.endLine ?? symbol.line, symbol.line + 17)
    const source = await api(`/api/source?path=${encodeURIComponent(path)}&from=${symbol.line}&to=${end}`)
    snippet.innerHTML = (source.text ?? "").split("\n").map((line, index) => {
        const number = symbol.line + index
        const mark = touches(node?.changedLines, number, number)
        return `<span class="${mark ? "changed" : ""}"><span class="ln">${number}</span>${escapeHtml(line)}</span>`
    }).join("\n") + ((symbol.endLine ?? 0) > end ? `\n<span class="muted">… ${(symbol.endLine - end)} more lines</span>` : "")
}

function goToSymbol(id) {
    const [path, symbol] = id.split("::")
    navigate({ view: "function", path, symbol })
}

const dedupe = (items, key) => {
    const seen = new Set()
    return items.filter((item) => {
        const value = key(item)
        if (seen.has(value)) {
            return false
        }
        seen.add(value)
        return true
    })
}

/** The function's control shape as nested boxes: loops round, branches diamond-ish, try dashed. */
export function flowchart(symbol) {
    const rows = []
    const walk = (blocks, depth) => {
        for (const block of blocks) {
            rows.push({ block, depth })
            walk(block.children ?? [], depth + 1)
        }
    }
    walk(symbol.blocks, 0)
    const shown = rows.slice(0, 40)
    const height = shown.length * 22 + 10
    const colors = { for: "#50ce68", while: "#50ce68", loop: "#50ce68", if: "#f2bd46", match: "#f2bd46", try: "#ff8585", with: "#83bbf4", closure: "#b79cff" }
    const parts = shown.map(({ block, depth }, index) => {
        const x = 6 + depth * 16
        const y = 5 + index * 22
        const color = colors[block.kind] ?? "#93a1b0"
        const radius = ["for", "while", "loop"].includes(block.kind) ? 9 : 3
        const dash = block.kind === "try" ? ` stroke-dasharray="4 3"` : ""
        return `<rect x="${x}" y="${y}" width="${290 - x}" height="18" rx="${radius}" fill="${color}22" stroke="${color}"${dash}/><text x="${x + 7}" y="${y + 13}">${escapeHtml(`${block.label}`.slice(0, 46 - depth * 2))}</text><text x="282" y="${y + 13}" text-anchor="end" opacity=".55">${block.line}</text>`
    })
    const more = rows.length > shown.length ? `<text x="6" y="${height + 10}" opacity=".6">… ${rows.length - shown.length} more blocks</text>` : ""
    const container = h("div", { class: "flowchart" })
    container.innerHTML = `<svg viewBox="0 0 296 ${height + (more ? 16 : 0)}" xmlns="http://www.w3.org/2000/svg">${parts.join("")}${more}</svg>`
    return container
}
