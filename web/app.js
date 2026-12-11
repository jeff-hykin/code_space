// App shell: state, routing between views, explorer controls, inspector tabs, tooltip, search, tour.
import { World, THREE } from "./scene.js"
import { $, h, fill, api, baseName, plural, escapeHtml } from "./util.js"
import { universeView } from "./views/universe.js"
import { fileView } from "./views/file.js"
import { callTreeView } from "./views/calltree.js"
import { blueprintView } from "./views/blueprint.js"
import { inspectFile, inspectFolder, inspectSymbol, inspectExternal, inspectEnv, inspectKeyFile, inspectAsset } from "./inspector.js"
import { renderSimulate } from "./simulate.js"
import { sliceView } from "./views/slice.js"
import { overviewView } from "./views/overview.js"
import { userState, loadUserState, actionBar, addBookmark, onUserStateChange, slice, groupColor } from "./userstate.js"

const VIEWS = { universe: universeView, changes: universeView, file: fileView, function: callTreeView, blueprint: blueprintView, slice: sliceView, overview: overviewView }

/** Connection "spectrums": every view picks the ones that mean something to it. */
export const LAYERS = {
    imports: { label: "Imports", color: "#7aa7d9" },
    calls: { label: "Function calls", color: "#e8ad76" },
    env: { label: "Env vars & key files", color: "#36d7e8" },
    consts: { label: "Constants", color: "#b79cff" },
    structure: { label: "Structure (class → method → loop)", color: "#93a1b0" },
    externals: { label: "External packages (planets)", color: "#c9b37e" },
    topics: { label: "Topic flow", color: "#50ce68" },
    rpc: { label: "RPC references", color: "#dc97ec" },
    assets: { label: "Robots, meshes & images", color: "#f694c0" },
}

export const FILTERS = {
    hideTests: { label: "Hide tests" },
    bigOnly: { label: "Only big imports", title: "Keep import edges whose target reaches many files (not a util), or that are part of a cycle" },
    hideStdlib: { label: "Hide standard library" },
    changedOnly: { label: "Only changed files (+ neighbors)" },
    hardcoded: { label: "Heat: hardcoded values" },
    tangles: { label: "Heat: tangled folders" },
    complexity: { label: "Heat: complexity" },
    callers: { label: "Show callers (upward)" },
    heightByDepth: { label: "Height = how many depend on it", title: "Files nobody imports sit on the ground; files everything depends on (core) float at the top" },
    neighbors: { label: "Show neighbors (tap to pin)" },
    showUnchanged: { label: "Show unchanged code it uses" },
    printedLabels: { label: "Print names on the boxes", title: "Names printed on walls, floors and lids instead of floating labels" },
}

export const app = {
    model: null,
    world: null,
    route: { view: "universe" },
    layers: { imports: true, calls: true, env: true, consts: true, structure: true, externals: true, topics: true, rpc: true, assets: true },
    filters: { hideTests: true, bigOnly: false, hideStdlib: true, changedOnly: false, hardcoded: false, tangles: false, complexity: false, callers: false, heightByDepth: false, neighbors: true, showUnchanged: false, printedLabels: false },
    layout: {},
    selection: null,
    fileCache: new Map(),
    filesByPath: new Map(),
    tour: null,
}

export async function fileDetail(path) {
    if (!app.fileCache.has(path)) {
        // a failed fetch must not stay cached
        app.fileCache.set(path, api(`/api/file?path=${encodeURIComponent(path)}`).catch((error) => {
            app.fileCache.delete(path)
            throw error
        }))
    }
    return await app.fileCache.get(path)
}

export function navigate(route, { replace = false } = {}) {
    const parts = [route.view]
    if (route.path) {
        parts.push(encodeURIComponent(route.path))
    }
    if (route.symbol) {
        parts.push(encodeURIComponent(route.symbol))
    }
    if (route.name) {
        parts.push(encodeURIComponent(route.name))
    }
    const hash = `#/${parts.join("/")}`
    if (replace) {
        history.replaceState(null, "", hash)
    } else if (location.hash !== hash) {
        history.pushState(null, "", hash)
    }
    render()
}

function parseRoute() {
    const parts = location.hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent).filter(Boolean)
    const view = VIEWS[parts[0]] ? parts[0] : null
    if (!view) {
        return null
    }
    if (view === "file") {
        return { view, path: parts[1] }
    }
    if (view === "function") {
        return { view, path: parts[1], symbol: parts[2] }
    }
    if (view === "blueprint") {
        return { view, name: parts[1] }
    }
    if (view === "slice" || view === "overview") {
        return { view }
    }
    return { view }
}

function defaultRoute() {
    const target = app.model.target
    if (target.kind === "pr" || target.kind === "branch") {
        return { view: "overview" }
    }
    if (target.kind === "function" && target.focus?.file) {
        const symbol = app.model.symbols.find(([path, qualname]) => path === target.focus.file && (qualname === target.focus.function || qualname.endsWith(`.${target.focus.function}`)))
        return { view: "function", path: target.focus.file, symbol: symbol?.[1] ?? target.focus.function }
    }
    if (target.kind === "file" && target.focus?.file) {
        return { view: "file", path: target.focus.file }
    }
    return { view: "universe" }
}

let renderToken = 0
export async function render() {
    const token = ++renderToken
    const route = parseRoute() ?? defaultRoute()
    const sameView = app.route.view === route.view && app.route.path === route.path && app.route.symbol === route.symbol && app.route.name === route.name
    app.route = route
    const view = VIEWS[route.view]
    renderViewTabs()
    renderControls(view)
    $("#loading").hidden = false
    if (!sameView) {
        showTab("inspect")
        showPeek(null)
        // a new place starts with nothing selected (views that focus something select it themselves)
        if (app.selection) {
            select(null, { quiet: true })
        }
    }
    try {
        app.world.clear()
        hideTooltip()
        await view.render(app, route, { keepCamera: sameView && app.keepCamera })
    } catch (error) {
        console.error(error)
        $("#scene-title").textContent = "Couldn't draw this view"
        $("#scene-description").textContent = String(error)
        // keep the reason on screen (the caption can be hidden behind the tour on phones)
        $("#loading").textContent = `Couldn't draw this view: ${String(error).slice(0, 300)}`
        app.renderFailed = true
    }
    if (token === renderToken && app.renderFailed) {
        app.renderFailed = false
        return
    }
    if (token === renderToken) {
        $("#loading").hidden = true
        $("#loading").textContent = "Loading…"
        if (app.pendingCamera) {
            const { position, target } = app.pendingCamera
            app.world.flight = null
            app.world.camera.position.set(...position)
            app.world.controls.target.set(...target)
            app.pendingCamera = null
        }
    }
    app.keepCamera = false
    renderBreadcrumbs()
}

export async function bookmarkHere(label) {
    const camera = app.world.camera.position
    const target = app.world.controls.target
    await addBookmark({ name: label ?? location.hash, hash: location.hash || "#/universe", camera: { position: [camera.x, camera.y, camera.z], target: [target.x, target.y, target.z] }, selection: app.selection ? { type: app.selection.type, id: app.selection.id } : null })
}

export function openBookmark(bookmark) {
    app.pendingCamera = bookmark.camera
    if (location.hash === bookmark.hash) {
        render()
    } else {
        location.hash = bookmark.hash
    }
}

/** Bookmarks and groups, above the source list. */
function renderSaved() {
    const container = $("#saved")
    const bookmarks = userState.bookmarks
    const groups = userState.groups
    container.hidden = !bookmarks.length && !groups.length
    fill(container,
        bookmarks.length ? h("div", { class: "section-label" }, `BOOKMARKS (${bookmarks.length})`) : null,
        h("div", { class: "list" }, bookmarks.slice(-8).reverse().map((bookmark) => h("button", { onclick: () => openBookmark(bookmark), title: bookmark.hash }, h("span", {}, `★ ${bookmark.name.split("/").pop()}`), h("small", {}, bookmark.hash.split("/")[1] ?? "")))),
        groups.length ? h("div", { class: "section-label", style: { marginTop: "8px" } }, `GROUPS (${groups.length})`) : null,
        h("div", { class: "list" }, groups.map((group) => h("button", { onclick: async () => { const { pin } = await import("./userstate.js"); await pin(group.members); navigate({ view: "slice" }) }, title: "Pin the whole group and open the slice" }, h("span", { style: { color: groupColor(group) } }, `▣ ${group.name}`), h("small", {}, `${group.members.length}`)))),
    )
}

/** Re-draw the current view after a toggle, keeping the camera. */
export function refresh() {
    app.keepCamera = true
    render()
}

function renderViewTabs() {
    const target = app.model.target
    const tabs = []
    if (target.base) {
        tabs.push(["overview", "Overview"], ["changes", "Changes"])
    }
    tabs.push(["universe", "Universe"])
    if (app.route.view === "file" || app.route.view === "function") {
        tabs.push([app.route.view, app.route.view === "file" ? baseName(app.route.path) : `${app.route.symbol}()`])
    }
    if (app.model.isDimos) {
        tabs.push(["blueprint", "Blueprints"])
    }
    tabs.push(["slice", `📌 Slice (${slice().length})`])
    fill($("#views"), ...tabs.map(([view, label]) => h("button", {
        class: app.route.view === view ? "active" : "",
        onclick: () => navigate(view === "blueprint" ? { view, name: app.route.view === "blueprint" ? app.route.name : undefined } : view === "file" || view === "function" ? app.route : { view }),
    }, label)))
}

function renderBreadcrumbs() {
    const crumbs = [h("button", { onclick: () => navigate({ view: app.model.target.base ? "changes" : "universe" }) }, app.model.repoName ?? "repo")]
    const route = app.route
    if (route.path) {
        crumbs.push(h("span", {}, "›"), h("button", { onclick: () => navigate({ view: "file", path: route.path }) }, route.path))
    }
    if (route.symbol) {
        crumbs.push(h("span", {}, "›"), h("button", {}, `${route.symbol}()`))
    }
    if (route.view === "slice") {
        crumbs.push(h("span", {}, "›"), h("button", {}, `slice ${userState.activeSlice}`))
    }
    if (route.view === "blueprint" && route.name) {
        crumbs.push(h("span", {}, "›"), h("button", {}, `blueprint ${route.name}`))
    }
    fill($("#breadcrumbs"), ...crumbs)
}

function renderControls(view) {
    const layerKeys = view.layers(app, app.route)
    fill($("#layers"), ...layerKeys.map((key) => {
        const layer = LAYERS[key]
        const input = h("input", { type: "checkbox", checked: app.layers[key], onchange: (event) => { app.layers[key] = event.target.checked; refresh() } })
        return h("label", {}, input, h("i", { style: { background: layer.color } }), layer.label)
    }))
    const layouts = view.layouts(app, app.route)
    const current = app.layout[app.route.view] ?? layouts[0][0]
    app.layout[app.route.view] = current
    fill($("#layouts"), ...layouts.map(([key, label]) => h("button", { class: key === current ? "active" : "", onclick: () => { app.layout[app.route.view] = key; app.keepCamera = false; render() } }, label)))
    const filterKeys = view.filters(app, app.route)
    fill($("#filters"), ...filterKeys.map((key) => {
        const filter = FILTERS[key]
        const input = h("input", { type: "checkbox", checked: app.filters[key], onchange: (event) => { app.filters[key] = event.target.checked; refresh() } })
        return h("label", { title: filter.title ?? "" }, input, filter.label)
    }))
    renderSourceList(view)
    renderSaved()
}

function renderSourceList(view) {
    if (view.sourceList) {
        view.sourceList(app, $("#files"))
        return
    }
    const changedOnly = app.route.view === "changes"
    const files = app.model.files.filter((file) => (changedOnly ? file.changed : true) && !(app.filters.hideTests && file.isTest && !file.changed))
    $("#file-count").textContent = plural(files.length, "file")
    const container = $("#files")
    fill(container, )
    // folders collapsed except the ones holding changed files or the selection
    const groups = new Map()
    for (const file of files) {
        if (!groups.has(file.folder)) {
            groups.set(file.folder, [])
        }
        groups.get(file.folder).push(file)
    }
    const folders = [...groups.keys()].sort()
    for (const folder of folders.slice(0, changedOnly ? 400 : 250)) {
        const members = groups.get(folder)
        const open = changedOnly || members.some((file) => file.path === app.route.path)
        const list = h("div", { hidden: !open }, members.map((file) => h("div", {
            class: `file ${file.changed ?? ""} ${file.path === app.route.path ? "selected" : ""}`,
            title: file.path,
            onclick: () => select({ type: "file", id: file.path }, { fly: true }),
            ondblclick: () => navigate({ view: "file", path: file.path }),
        }, baseName(file.path))))
        container.append(h("div", { class: "folder", onclick: () => { list.hidden = !list.hidden } }, `${open ? "▾" : "▸"} ${folder}/`), list)
    }
}

/** Select something (from the scene, the explorer or the tour) and show it in the inspector. */
const isPhone = () => matchMedia("(max-width: 820px)").matches

/** One line about the selection, with "Go inside" when there is an inside. */
function showPeek(info) {
    const peek = $("#peek")
    if (!info) {
        peek.hidden = true
        document.body.classList.remove("peeking")
        return
    }
    const view = VIEWS[app.route.view]
    const summary = view.describe?.(app, info) ?? {}
    const file = info.type === "file" ? app.filesByPath.get(info.id) : null
    const title = summary.title ?? (info.type === "symbol" ? info.id.split("::")[1] : baseName(info.id ?? ""))
    const line = summary.line ?? (file ? `${file.lines} lines${file.changed ? ` · ${file.changed}` : ""} · imported by ${file.metrics.fanIn}` : info.type)
    const inside = summary.inside ?? (info.type === "file" ? () => navigate({ view: "file", path: info.id }) : info.type === "symbol" ? () => navigate({ view: "function", path: info.id.split("::")[0], symbol: info.id.split("::")[1] }) : null)
    $("#peek-title").textContent = title
    $("#peek-line").textContent = line
    fill($("#peek-actions"),
        inside ? h("button", { class: "primary", onclick: inside }, "Go inside") : null,
        h("button", { onclick: () => $("#inspector").classList.add("open"), title: "Details" }, "ⓘ"),
    )
    peek.hidden = false
    document.body.classList.add("peeking")
}

export async function select(info, { fly = false, quiet = false } = {}) {
    app.selection = info
    // phones: a tap gives a one-line peek (the view zooms in visually); ⓘ opens the full details sheet
    if (isPhone() && !quiet) {
        $("#inspector").classList.remove("open")
        $("#explorer").classList.remove("open")
        showPeek(info)
    }
    const view = VIEWS[app.route.view]
    view.highlight?.(app, info, { fly })
    showTab("inspect")
    const panel = $("#tab-inspect")
    if (!info) {
        fill(panel, h("div", { class: "empty" }, "Hover anything for a name. Click for details. Double-click to go inside."))
        return
    }
    const inspectors = { file: inspectFile, folder: inspectFolder, symbol: inspectSymbol, external: inspectExternal, env: inspectEnv, keyfile: inspectKeyFile, asset: inspectAsset }
    if (!view.inspect?.(app, info, panel)) {
        const inspector = inspectors[info.type]
        if (inspector) {
            await inspector(app, info, panel)
        }
    }
    // pin / bookmark / group / comment for anything that has a stable id
    const pinId = info.type === "file" || info.type === "symbol" || info.type === "external" ? info.id : info.type === "module" ? info.module?.file : null
    if (pinId && app.selection === info) {
        panel.prepend(actionBar({
            id: pinId,
            onBookmark: () => bookmarkHere(pinId),
            onComment: () => showTab("discuss"),
        }))
        // wander: pin a whole kind of neighbor at once (imports, callers, ...)
        const { expandButtons } = await import("./views/slice.js")
        const expand = await expandButtons(app, pinId)
        if (app.selection === info) {
            panel.querySelector(".action-bar")?.append(h("small", { style: { marginTop: "6px" } }, "Pin neighbors:"), expand)
        }
    }
}

// tooltip: one name and one line, nothing more
export function showTooltip(event, title, line = "") {
    const tooltip = $("#tooltip")
    if (!event) {
        tooltip.hidden = true
        return
    }
    tooltip.innerHTML = `<b>${escapeHtml(title)}</b>${line ? `<span class="muted">${escapeHtml(line)}</span>` : ""}`
    tooltip.hidden = false
    const x = Math.min(event.clientX + 14, window.innerWidth - tooltip.offsetWidth - 8)
    const y = Math.min(event.clientY + 14, window.innerHeight - tooltip.offsetHeight - 8)
    tooltip.style.left = `${x}px`
    tooltip.style.top = `${y}px`
}
export const hideTooltip = () => showTooltip(null)

export function showTab(name) {
    for (const button of document.querySelectorAll(".inspector-tabs button")) {
        button.setAttribute("aria-selected", String(button.dataset.tab === name))
    }
    for (const tab of document.querySelectorAll(".tab")) {
        tab.hidden = tab.id !== `tab-${name}`
    }
    if (name === "simulate") {
        renderSimulate(app, $("#tab-simulate"))
    } else if (name === "visual") {
        renderVisualTab()
    } else if (name === "discuss") {
        renderDiscuss()
    }
}

/** Agent-made custom visuals: .code_space/visuals/<path>.html, shown in an iframe that gets the file's data. */
async function renderVisualTab() {
    const panel = $("#tab-visual")
    const path = app.selection?.path ?? app.selection?.id?.split("::")[0] ?? app.route.path
    const has = path && app.model.visuals.includes(path)
    if (!has) {
        fill(panel, 
            h("div", { class: "empty" }, path ? `No custom visual for ${baseName(path)} yet.` : "Select a file."),
            h("h3", {}, "ADD ONE"),
            h("p", { class: "muted" }, "An agent can write ", h("code", {}, `.code_space/visuals/${path ?? "<path>"}.html`), " in the repo (or next to the file as ", h("code", {}, `${baseName(path ?? "file.py")}.visual.html`), "). It shows up here on the next run. The page receives the file's symbols and source by postMessage and can call simulate()."),
            app.model.visuals.length ? h("div", {}, h("h3", {}, "FILES WITH VISUALS"), h("div", { class: "list" }, app.model.visuals.map((visualPath) => h("button", { onclick: () => select({ type: "file", id: visualPath }, { fly: true }).then(() => showTab("visual")) }, visualPath)))) : null,
        )
        return
    }
    const frame = h("iframe", { class: "visual", src: `/api/visual?path=${encodeURIComponent(path)}`, sandbox: "allow-scripts allow-same-origin" })
    fill(panel, h("h2", {}, baseName(path)), h("p", { class: "muted" }, "Custom visual (agent-authored)"), frame)
    frame.addEventListener("load", async () => {
        const detail = await fileDetail(path)
        frame.contentWindow.postMessage({ type: "code_space:file", path, detail, selection: app.selection }, "*")
    })
}

window.addEventListener("message", async (event) => {
    // custom visuals may ask to run a function on sample data, or to fetch source
    const message = event.data
    if (message?.type === "code_space:simulate") {
        const result = await api("/api/simulate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(message.request) })
        event.source.postMessage({ type: "code_space:simulate:result", id: message.id, result }, "*")
    } else if (message?.type === "code_space:source") {
        const result = await api(`/api/source?path=${encodeURIComponent(message.path)}&from=${message.from ?? 1}&to=${message.to ?? 99999}`)
        event.source.postMessage({ type: "code_space:source:result", id: message.id, result }, "*")
    } else if (message?.type === "code_space:select") {
        select(message.info, { fly: true })
    }
})

async function renderDiscuss() {
    const panel = $("#tab-discuss")
    const piece = app.selection ? `${app.selection.type}:${app.selection.id}` : null
    if (!piece) {
        fill(panel, h("div", { class: "empty" }, "Select something to discuss it."))
        return
    }
    const comments = await api(`/api/comments?piece=${encodeURIComponent(piece)}`)
    const textarea = h("textarea", { placeholder: "Question or suggested change" })
    fill(panel, 
        h("h2", {}, app.selection.id),
        h("p", { class: "muted" }, "Comments are saved to .code_space/comments.json in the repo, so an agent can read them."),
        ...comments.map((comment) => h("div", { class: "comment" }, comment.body, h("small", {}, new Date(comment.at).toLocaleString()))),
        textarea,
        h("button", { class: "primary", onclick: async () => { if (textarea.value.trim()) { await api("/api/comments", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ piece, body: textarea.value }) }); renderDiscuss() } } }, "Save comment"),
    )
}

// search: files and symbols
function bindSearch() {
    const input = $("#search")
    const results = h("div", { id: "search-results", hidden: true })
    document.body.append(results)
    input.addEventListener("input", () => {
        const query = input.value.trim().toLowerCase()
        if (query.length < 2) {
            results.hidden = true
            return
        }
        const files = app.model.files.filter((file) => file.path.toLowerCase().includes(query)).slice(0, 8)
        const symbols = app.model.symbols.filter(([, qualname]) => qualname.toLowerCase().includes(query)).slice(0, 14)
        fill(results, 
            ...files.map((file) => h("button", { onclick: () => { results.hidden = true; navigate({ view: "file", path: file.path }) } }, file.path)),
            ...symbols.map(([path, qualname, kind]) => h("button", { onclick: () => { results.hidden = true; navigate(kind === "function" || kind === "method" ? { view: "function", path, symbol: qualname } : { view: "file", path }) } }, `${qualname}  `, h("small", { style: { display: "inline" } }, `${kind} · ${path}`))),
        )
        results.hidden = !(files.length + symbols.length)
    })
    input.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
            results.hidden = true
            input.blur()
        }
    })
}

/** A guided tour: a list of steps, each selecting something. */
export function startTour(label, note, steps) {
    app.tour = { steps, index: 0 }
    $("#tour-label").textContent = label
    $("#tour-note").textContent = note
    $("#walkthrough").hidden = false
    document.body.classList.add("touring")
    // the first step only shows its text; the camera stays on the overview until Next/Play
    showStep(0, { quiet: true })
}

function showStep(index, { quiet = false } = {}) {
    const tour = app.tour
    if (!tour) {
        return
    }
    tour.index = Math.max(0, Math.min(tour.steps.length - 1, index))
    const step = tour.steps[tour.index]
    $("#step-number").textContent = String(tour.index + 1)
    $("#step-title").textContent = step.title
    $("#step-detail").textContent = step.detail
    fill($("#step-dots"), ...tour.steps.map((_, dot) => h("i", { class: dot === tour.index ? "on" : "", onclick: () => showStep(dot) })))
    if (!quiet) {
        select(step.select, { fly: true })
    }
}

function bindTour() {
    $("#prev").onclick = () => showStep(app.tour.index - 1)
    $("#next").onclick = () => showStep(app.tour.index + 1)
    $("#close-tour").onclick = () => {
        $("#walkthrough").hidden = true
        document.body.classList.remove("touring")
        clearInterval(app.tourTimer)
    }
    $("#play").onclick = () => {
        clearInterval(app.tourTimer)
        if ($("#play").textContent === "Pause") {
            $("#play").textContent = "Play"
            return
        }
        $("#play").textContent = "Pause"
        app.tourTimer = setInterval(() => {
            if (app.tour.index >= app.tour.steps.length - 1) {
                clearInterval(app.tourTimer)
                $("#play").textContent = "Play"
                return
            }
            showStep(app.tour.index + 1)
        }, 3500)
    }
}

export async function openSource(path, from, to, highlight = []) {
    const dialog = $("#source-dialog")
    const result = await api(`/api/source?path=${encodeURIComponent(path)}`)
    $("#source-title").textContent = path
    $("#source-meta").textContent = from ? `lines ${from}–${to}` : `${result.total} lines`
    const code = $("#source-code")
    fill(code, ...(result.text ?? "").split("\n").map((line, index) => {
        const number = index + 1
        const changed = highlight.some(([a, b]) => a <= number && number <= b)
        return h("div", { id: `L${number}`, class: changed ? "add" : "", style: from && number >= from && number <= to ? { background: "var(--selected)" } : {} }, h("span", { class: "muted", style: { display: "inline-block", width: "44px", userSelect: "none" } }, number), line)
    }))
    dialog.showModal()
    if (from) {
        code.querySelector(`#L${from}`)?.scrollIntoView({ block: "center" })
    }
}

export async function openDiff(path) {
    const dialog = $("#source-dialog")
    const { diff } = await api(`/api/diff?path=${encodeURIComponent(path)}`)
    $("#source-title").textContent = `${path} (diff)`
    $("#source-meta").textContent = app.model.target.title
    fill($("#source-code"), ...(diff || "No changes").split("\n").map((line) => h("div", { class: line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : line.startsWith("@@") ? "hunk" : "" }, line || " ")))
    dialog.showModal()
}

/** Paste a PR link (or number): the server analyzes it, then every open page reloads onto it. */
function bindOpenPr() {
    const status = $("#open-pr-status")
    $("#open-pr").onsubmit = async (event) => {
        event.preventDefault()
        const target = $("#open-pr-url").value.trim()
        if (!target) {
            return
        }
        status.hidden = false
        status.textContent = "Loading… (a big PR takes a minute)"
        const result = await api("/api/load", { method: "POST", body: JSON.stringify({ target }) }, 1).catch((error) => ({ error: String(error) }))
        if (result.error) {
            status.textContent = result.error.split("\n")[0]
            return
        }
        location.href = "/"
    }
}

/** The server re-analyzes when files change; reload the model and redraw in place. */
function listenForUpdates() {
    let source
    try {
        source = new EventSource("/api/events")
    } catch {
        return
    }
    source.onmessage = async (event) => {
        const message = JSON.parse(event.data)
        if (message.type === "target") {
            // the server switched to another PR: start fresh on its overview
            location.href = "/"
            return
        }
        if (message.type !== "model" || message.version === app.model.version) {
            return
        }
        const fresh = await api("/api/model")
        fresh.repoName = app.model.repoName
        fresh.isDimos = app.model.isDimos
        app.model = fresh
        app.filesByPath = new Map(fresh.files.map((file) => [file.path, file]))
        app.fileCache.clear()
        $("#target-title").dataset.updated = String(message.version)
        refresh()
    }
}

async function main() {
    try {
        const saved = localStorage.getItem("code_space:theme")
        if (saved) {
            document.documentElement.dataset.theme = saved
        }
    } catch {
        // storage blocked
    }
    app.world = new World($("#stage"))
    app.model = await api("/api/model")
    await loadUserState()
    onUserStateChange(() => {
        renderViewTabs()
        renderSaved()
        if (app.route.view === "slice") {
            refresh()
        }
    })
    app.model.repoName = app.model.target.repo?.split("/").pop()
    app.model.isDimos = app.model.files.some((file) => file.path.startsWith("dimos/core/"))
    for (const file of app.model.files) {
        app.filesByPath.set(file.path, file)
    }
    const target = app.model.target
    $("#target-title").textContent = target.kind === "pr" ? `${target.title} · PR · +${target.pr?.additions ?? "?"} −${target.pr?.deletions ?? "?"}` : `${target.kind} · ${target.title}`
    document.title = `code_space · ${target.title}`
    if (target.base) {
        app.filters.changedOnly = true
    }
    for (const button of document.querySelectorAll(".inspector-tabs button")) {
        button.onclick = () => showTab(button.dataset.tab)
    }
    $("#theme").onclick = () => {
        const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark"
        document.documentElement.dataset.theme = next
        try {
            localStorage.setItem("code_space:theme", next)
        } catch {
            // storage blocked
        }
        app.world.applyTheme()
        refresh()
    }
    $("#toggle-explorer").onclick = () => {
        $("#explorer").classList.toggle("open")
        $("#inspector").classList.remove("open")
    }
    $("#toggle-inspector").onclick = () => $("#inspector").classList.toggle("open")
    $("#sheet-handle").onclick = () => $("#inspector").classList.remove("open")
    for (const close of document.querySelectorAll("[data-close]")) {
        close.onclick = () => close.closest("dialog").close()
    }
    document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && !document.querySelector("dialog[open]") && document.activeElement?.tagName !== "INPUT") {
            history.back()
        }
    })
    window.addEventListener("popstate", () => render())
    app.world.on("background", () => select(null))
    bindSearch()
    bindTour()
    bindOpenPr()
    select(null)
    listenForUpdates()
    await render()
    window.codeSpace = app
    app.views = VIEWS
    document.body.dataset.ready = "1"
}

main()
