// HTTP server: the web app plus a small JSON API over one analyzed target.
import { join, dirname, fromFileUrl, normalize, extname } from "jsr:@std/path@1.1.2"
import { ensureDir, exists } from "jsr:@std/fs@1.0.19"
import { contentType } from "jsr:@std/media-types@1.1.0"
import { fileDiff } from "./git.js"
import { buildOverview } from "./overview.js"
import { categorizeSymbols } from "./categorize.js"

const here = dirname(fromFileUrl(import.meta.url))
const WEB = join(here, "../web")
const SIMULATE = join(here, "../extract/simulate.py")
const BLUEPRINTS = join(here, "../extract/dimos_blueprints.py")

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })

/** Run a helper in the target repo's python (its .venv when it has one), with the analyzed tree first on sys.path. */
async function runPython(state, script, args, timeoutMs = 120000) {
    const python = state.python
    const child = new Deno.Command(python, {
        args: [script, ...args],
        cwd: state.root,
        env: { PYTHONPATH: state.root, PYTHONDONTWRITEBYTECODE: "1", DIMOS_NO_TELEMETRY: "1", CODE_SPACE_FALLBACK_ROOT: state.repo },
        stdout: "piped", stderr: "piped", signal: AbortSignal.timeout(timeoutMs),
    })
    const output = await child.output()
    const stdout = new TextDecoder().decode(output.stdout)
    try {
        return JSON.parse(stdout.slice(stdout.indexOf("{")))
    } catch {
        return { ok: false, error: new TextDecoder().decode(output.stderr).slice(-3000) || stdout.slice(-3000) }
    }
}

/** Keep paths inside the analyzed root. */
function safePath(root, rel) {
    const full = normalize(join(root, rel))
    return full.startsWith(normalize(root)) ? full : null
}

/** Custom per-file visuals: .code_space/visuals/<path>.html in the repo (or this tool), or a <path>.visual.html sidecar. */
async function findVisual(state, path) {
    const candidates = [
        join(state.root, ".code_space/visuals", `${path}.html`),
        join(state.repo, ".code_space/visuals", `${path}.html`),
        join(state.root, `${path}.visual.html`),
        join(here, "../.code_space/visuals", state.visualsPrefix ?? "", `${path}.html`),
    ]
    for (const candidate of candidates) {
        if (await exists(candidate)) {
            return candidate
        }
    }
    return null
}

export async function listVisuals(state) {
    const found = []
    const roots = [join(state.root, ".code_space/visuals"), join(state.repo, ".code_space/visuals"), join(here, "../.code_space/visuals", state.visualsPrefix ?? "")]
    for (const root of roots) {
        if (!(await exists(root))) {
            continue
        }
        const { walk } = await import("jsr:@std/fs@1.0.19/walk")
        for await (const entry of walk(root, { includeDirs: false, exts: [".html"] })) {
            found.push(entry.path.slice(root.length + 1).replace(/\.html$/, ""))
        }
    }
    for (const file of state.analysis.model.files) {
        if (await exists(join(state.root, `${file.path}.visual.html`))) {
            found.push(file.path)
        }
    }
    return [...new Set(found)]
}

/**
 * @param {{ root: string, repo: string, target: any, analysis: any, python: string, port: number }} state
 */
export async function serve(state) {
    state.listeners = new Set()
    state.version = 1
    /** Swap in a new analysis and tell every open page. */
    state.update = async (analysis, changedPaths) => {
        state.analysis = analysis
        state.version += 1
        state.visuals = await listVisuals(state)
        broadcast({ type: "model", version: state.version, changed: [...changedPaths].slice(0, 50) })
    }
    const broadcast = (event) => {
        const message = new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)
        for (const listener of state.listeners) {
            try {
                listener.enqueue(message)
            } catch {
                state.listeners.delete(listener)
            }
        }
    }
    /** Switch the whole server to another target (a pasted PR link); every open page reloads onto it. */
    state.switchTarget = async (target) => {
        Object.assign(state, await state.load(target), { overviewCache: null, previewCache: null, blueprintList: null, blueprintCache: null, meshIndex: null })
        state.version += 1
        state.visuals = await listVisuals(state)
        broadcast({ type: "target", version: state.version })
    }
    const commentsPath = join(state.repo, ".code_space/comments.json")
    state.visuals = await listVisuals(state)
    const handler = async (request) => {
        const url = new URL(request.url)
        const route = url.pathname
        const param = (name) => url.searchParams.get(name)
        try {
            if (route === "/api/events") {
                // server-sent events: the page reloads its model when the code changes on disk
                let controller
                const stream = new ReadableStream({
                    start(streamController) {
                        controller = streamController
                        state.listeners.add(controller)
                        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "hello", version: state.version })}\n\n`))
                    },
                    cancel() {
                        state.listeners.delete(controller)
                    },
                })
                return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
            }
            if (route === "/api/load" && request.method === "POST") {
                const { target } = await request.json()
                if (state.loading) {
                    return json({ error: `still loading ${state.loading}` }, 409)
                }
                state.loading = target
                try {
                    await state.switchTarget(target)
                } finally {
                    state.loading = null
                }
                return json({ ok: true, title: state.target.title })
            }
            if (route === "/api/model") {
                return json({ ...state.analysis.model, target: { ...state.target, root: undefined }, visuals: state.visuals, title: state.target.title, version: state.version })
            }
            if (route === "/api/overview") {
                if (!state.overviewCache || state.overviewVersion !== state.version) {
                    state.overviewCache = await buildOverview(state)
                    state.overviewVersion = state.version
                }
                return json(state.overviewCache)
            }
            if (route === "/api/file") {
                const path = param("path")
                const file = state.analysis.filesByPath.get(path)
                if (!file) {
                    return json({ error: "unknown file" }, 404)
                }
                const calls = {}
                for (const symbol of file.symbols ?? []) {
                    calls[symbol.qualname] = state.analysis.calls.get(`${path}::${symbol.qualname}`) ?? []
                }
                // who calls into this file
                const callers = []
                for (const [from, list] of state.analysis.calls) {
                    for (const call of list) {
                        if (call.target?.startsWith(`${path}::`) && !from.startsWith(`${path}::`)) {
                            callers.push({ from, to: call.target, line: call.line, confidence: call.confidence })
                        }
                    }
                }
                return json({ ...file, calls, callers: callers.slice(0, 400), visual: state.visuals.includes(path), importsDetail: importCategories(state, path) })
            }
            if (route === "/api/source") {
                const full = safePath(state.root, param("path") ?? "")
                if (!full) {
                    return json({ error: "bad path" }, 400)
                }
                const text = await Deno.readTextFile(full).catch(() => null)
                if (text === null) {
                    return json({ error: "missing" }, 404)
                }
                const lines = text.split("\n")
                const from = Math.max(1, Number(param("from") ?? 1))
                const to = Math.min(lines.length, Number(param("to") ?? lines.length))
                return json({ path: param("path"), from, to, total: lines.length, text: lines.slice(from - 1, to).join("\n") })
            }
            if (route === "/api/calltree") {
                // breadth-first tree from a symbol, marking back edges (recursion) and repeats
                const rootId = param("id")
                const depthLimit = Number(param("depth") ?? 6)
                const direction = param("direction") ?? "down"
                return json(callTree(state.analysis.calls, rootId, depthLimit, direction))
            }
            if (route === "/api/diff") {
                if (!state.target.base) {
                    return json({ diff: "" })
                }
                return json({ diff: await fileDiff(state.repo, state.target.base, state.target.head, param("path")) })
            }
            if (route === "/api/simulate/list") {
                return json(await runPython(state, SIMULATE, ["--root", state.root, "--file", param("path"), "--function", param("function"), "--list"]))
            }
            if (route === "/api/simulate/preview") {
                state.previewCache ??= new Map()
                const key = `${param("kind")}/${param("id")}`
                if (!state.previewCache.has(key)) {
                    state.previewCache.set(key, await runPython(state, SIMULATE, ["--root", state.root, "--preview", param("kind"), param("id")]))
                }
                return json(state.previewCache.get(key))
            }
            if (route === "/api/simulate/scan") {
                return json(await runPython(state, SIMULATE, ["--root", state.root, "--file", param("path"), "--scan"]))
            }
            if (route === "/api/simulate" && request.method === "POST") {
                const body = await request.json()
                return json(await runPython(state, SIMULATE, ["--root", state.root, "--file", body.path, "--function", body.function, "--inputs", JSON.stringify(body.inputs ?? {}), "--timeout", "60"]))
            }
            if (route === "/api/blueprints") {
                if (!state.blueprintList) {
                    state.blueprintList = await runPython(state, BLUEPRINTS, ["--root", state.root, "--list"], 300000)
                }
                return json(state.blueprintList)
            }
            if (route === "/api/blueprint") {
                const name = param("name")
                state.blueprintCache ??= new Map()
                if (!state.blueprintCache.has(name)) {
                    state.blueprintCache.set(name, await runPython(state, BLUEPRINTS, ["--root", state.root, "--names", name], 300000))
                }
                return json(state.blueprintCache.get(name))
            }
            if (route === "/api/visual") {
                const visual = await findVisual(state, param("path") ?? "")
                if (!visual) {
                    return new Response("no custom visual", { status: 404 })
                }
                return new Response(await Deno.readFile(visual), { headers: { "content-type": "text/html; charset=utf-8" } })
            }
            if (route === "/api/mesh") {
                // a URDF's mesh: next to the URDF first, then any mesh with that file name in the repo (incl. untracked data/)
                const urdf = param("urdf") ?? ""
                const ref = (param("ref") ?? "").replace(/^package:\/\/[^/]+\//, "").replace(/^file:\/\//, "")
                for (const base of [state.root, state.repo]) {
                    const direct = safePath(base, join(dirname(urdf), ref))
                    if (direct && await exists(direct)) {
                        return new Response(await Deno.readFile(direct), { headers: { "content-type": "application/octet-stream" } })
                    }
                }
                state.meshIndex ??= await indexMeshes([state.root, state.repo])
                const name = ref.split("/").pop().toLowerCase()
                const candidates = state.meshIndex.get(name) ?? []
                // prefer a candidate whose folder shares a name with the URDF (g1.urdf → data/g1_urdf/meshes)
                const stem = urdf.split("/").pop().replace(/\.(urdf|xacro)$/, "").toLowerCase()
                const best = candidates.find((candidate) => candidate.toLowerCase().includes(stem)) ?? candidates[0]
                if (!best) {
                    return new Response("mesh not found", { status: 404 })
                }
                return new Response(await Deno.readFile(best), { headers: { "content-type": "application/octet-stream" } })
            }
            if (route.startsWith("/repo/")) {
                // raw repo files (assets, meshes for URDFs, images)
                const full = safePath(state.root, decodeURIComponent(route.slice("/repo/".length)))
                if (!full || !(await exists(full))) {
                    return new Response("not found", { status: 404 })
                }
                return new Response(await Deno.readFile(full), { headers: { "content-type": contentType(extname(full)) ?? "application/octet-stream" } })
            }
            if (route === "/api/state") {
                // slices, bookmarks and groups: one JSON file in the repo so agents (and git) can see them
                const statePath = join(state.repo, ".code_space/state.json")
                if (request.method === "POST") {
                    const body = await request.json()
                    await ensureDir(dirname(statePath))
                    await Deno.writeTextFile(statePath, JSON.stringify(body, null, 2))
                    return json(body)
                }
                try {
                    return json(JSON.parse(await Deno.readTextFile(statePath)))
                } catch {
                    return json({ slices: { main: [] }, activeSlice: "main", bookmarks: [], groups: [] })
                }
            }
            if (route === "/api/comments") {
                let comments = []
                try {
                    comments = JSON.parse(await Deno.readTextFile(commentsPath))
                } catch {
                    // none yet
                }
                if (request.method === "POST") {
                    const body = await request.json()
                    comments.push({ ...body, at: new Date().toISOString(), revision: state.target.head ?? null })
                    await ensureDir(dirname(commentsPath))
                    await Deno.writeTextFile(commentsPath, JSON.stringify(comments, null, 2))
                }
                return json(comments.filter((comment) => !param("piece") || comment.piece === param("piece")))
            }
            // static web app
            let file = route === "/" ? "/index.html" : route
            const full = normalize(join(WEB, file))
            if (!full.startsWith(WEB) || !(await exists(full))) {
                return new Response("not found", { status: 404 })
            }
            return new Response(await Deno.readFile(full), { headers: { "content-type": contentType(extname(full)) ?? "application/octet-stream", "cache-control": "no-cache" } })
        } catch (error) {
            return json({ error: String(error?.stack ?? error) }, 500)
        }
    }
    const server = Deno.serve({ port: state.port, hostname: state.host ?? "127.0.0.1", onListen: () => {} }, handler)
    return server
}

async function indexMeshes(roots) {
    const { walk } = await import("jsr:@std/fs@1.0.19/walk")
    const index = new Map()
    for (const root of new Set(roots)) {
        try {
            for await (const entry of walk(root, { maxDepth: 7, includeDirs: false, exts: [".stl", ".STL", ".dae", ".obj", ".glb"], skip: [/\/\.git\//, /\/\.venv/, /node_modules/, /\/target\//, /\/\.lfs\//] })) {
                const key = entry.name.toLowerCase()
                if (!index.has(key)) {
                    index.set(key, [])
                }
                index.get(key).push(entry.path)
            }
        } catch {
            // unreadable folder
        }
    }
    return index
}

function importCategories(state, path) {
    const model = state.analysis.model
    const out = []
    for (const edge of model.edges.filter((candidate) => candidate.from === path)) {
        const target = state.analysis.filesByPath.get(edge.to)
        out.push({ path: edge.to, names: edge.names, typeOnly: edge.typeOnly, ...categorizeSymbols(target, edge.names ?? []) })
    }
    return out
}

/** Call tree from one symbol. Edges to a symbol already on the current path are back edges (recursion). */
export function callTree(calls, rootId, depthLimit = 6, direction = "down") {
    let adjacency = calls
    if (direction === "up") {
        adjacency = new Map()
        for (const [from, list] of calls) {
            for (const call of list) {
                if (call.target) {
                    if (!adjacency.has(call.target)) {
                        adjacency.set(call.target, [])
                    }
                    adjacency.get(call.target).push({ ...call, target: from })
                }
            }
        }
    }
    const nodes = new Map()
    const edges = []
    const visit = (id, depth, path) => {
        if (!nodes.has(id)) {
            nodes.set(id, { id, depth, external: !calls.has(id) })
        } else {
            nodes.get(id).depth = Math.min(nodes.get(id).depth, depth)
        }
        if (depth >= depthLimit) {
            return
        }
        const seenTargets = new Set()
        for (const call of adjacency.get(id) ?? []) {
            if (!call.target || seenTargets.has(call.target)) {
                continue
            }
            seenTargets.add(call.target)
            const back = path.has(call.target)
            const repeat = !back && nodes.has(call.target)
            edges.push({ from: id, to: call.target, line: call.line, confidence: call.confidence, back, repeat })
            if (!back && !repeat) {
                path.add(call.target)
                visit(call.target, depth + 1, path)
                path.delete(call.target)
            }
        }
    }
    visit(rootId, 0, new Set([rootId]))
    const unresolved = (calls.get(rootId) ?? []).filter((call) => !call.target).map((call) => call.name)
    return { root: rootId, nodes: [...nodes.values()].slice(0, 600), edges: edges.slice(0, 1500), unresolved: [...new Set(unresolved)].slice(0, 60) }
}
