// A function's call tree, hanging downward: callees one level per call depth, colored by file.
// Recursion becomes a red arc climbing back up; a second call to an already-drawn function is a thin dashed link.
import { THREE, LineBatch, css } from "../scene.js"
import { folderColor, baseName, plural, api, touches } from "../util.js"
import { select, navigate, showTooltip, fileDetail, app as appState } from "../app.js"
import { legend } from "./universe.js"

export const callTreeView = {
    layers: () => ["calls", "structure"],
    layouts: () => [["tree", "Tree (top-down)"], ["radial", "Radial"]],
    filters: () => ["callers"],

    async render(app, route, { keepCamera }) {
        const world = app.world
        const dark = world.dark
        const rootId = `${route.path}::${route.symbol}`
        const layout = app.layout.function ?? "tree"
        const down = await api(`/api/calltree?id=${encodeURIComponent(rootId)}&depth=6&direction=down`)
        const up = app.filters.callers ? await api(`/api/calltree?id=${encodeURIComponent(rootId)}&depth=3&direction=up`) : { nodes: [], edges: [] }

        // nodes: callees get positive depth (below), callers negative (above)
        const nodes = new Map()
        for (const node of down.nodes) {
            nodes.set(node.id, { ...node, depth: node.depth })
        }
        for (const node of up.nodes) {
            if (!nodes.has(node.id)) {
                nodes.set(node.id, { ...node, depth: -node.depth })
            }
        }
        const edges = [...down.edges, ...up.edges.map((edge) => ({ ...edge, from: edge.to, to: edge.from }))]

        // tree placement: children under their first parent, subtree widths computed bottom-up
        const children = new Map()
        const placedParent = new Map()
        for (const edge of down.edges) {
            if (!edge.back && !edge.repeat && !placedParent.has(edge.to)) {
                placedParent.set(edge.to, edge.from)
                if (!children.has(edge.from)) {
                    children.set(edge.from, [])
                }
                children.get(edge.from).push(edge.to)
            }
        }
        const width = new Map()
        const measure = (id) => {
            const list = children.get(id) ?? []
            const value = list.length ? list.reduce((sum, child) => sum + measure(child), 0) : 1
            width.set(id, value)
            return value
        }
        measure(rootId)
        const positions = new Map()
        const gapX = 9
        const gapY = 16
        const place = (id, left, depth) => {
            const span = width.get(id) ?? 1
            const x = (left + span / 2) * gapX
            positions.set(id, new THREE.Vector3(x, -depth * gapY, fileOffset(id, route.path)))
            let cursor = left
            for (const child of children.get(id) ?? []) {
                place(child, cursor, depth + 1)
                cursor += width.get(child) ?? 1
            }
        }
        place(rootId, -(width.get(rootId) ?? 1) / 2, 0)
        // callers fan out above the root
        const callers = [...nodes.values()].filter((node) => node.depth < 0)
        const callerRows = new Map()
        for (const node of callers) {
            if (!callerRows.has(node.depth)) {
                callerRows.set(node.depth, [])
            }
            callerRows.get(node.depth).push(node)
        }
        for (const [depth, row] of callerRows) {
            row.forEach((node, index) => positions.set(node.id, new THREE.Vector3((index - row.length / 2) * gapX * 1.3, -depth * gapY, 0)))
        }
        if (layout === "radial") {
            for (const [id, position] of positions) {
                const depth = -position.y / gapY
                const angle = (position.x / Math.max(1, (width.get(rootId) ?? 1) * gapX)) * Math.PI * 2
                const radius = Math.abs(depth) * gapY * 1.3
                positions.set(id, new THREE.Vector3(Math.cos(angle) * radius, depth < 0 ? 20 : -depth * 3, Math.sin(angle) * radius))
            }
        }

        // node meshes
        const sphere = new THREE.SphereGeometry(1, 20, 14)
        const box = new THREE.Box3()
        const detailCache = new Map()
        for (const [id, position] of positions) {
            const node = nodes.get(id)
            const [path, qualname] = id.split("::")
            const isRoot = id === rootId
            const file = app.filesByPath.get(path)
            let changed = false
            if (file?.changed) {
                if (!detailCache.has(path)) {
                    detailCache.set(path, await fileDetail(path))
                }
                const symbol = detailCache.get(path).symbols?.find((candidate) => candidate.qualname === qualname)
                changed = symbol ? touches(file.changedLines, symbol.line, symbol.endLine ?? symbol.line) : false
            }
            const color = changed ? css("--modified") : folderColor(path, dark)
            const mesh = new THREE.Mesh(sphere, new THREE.MeshStandardMaterial({ color, roughness: 0.45, emissive: color, emissiveIntensity: isRoot ? 0.5 : 0.12 }))
            mesh.position.copy(position)
            mesh.scale.setScalar(isRoot ? 3.2 : node?.external ? 1.4 : 2)
            world.add(world.pickable(mesh, { type: "symbol", id, path, qualname }))
            box.expandByPoint(position)
            if (positions.size < 140 || Math.abs(node?.depth ?? 0) <= 2) {
                world.label(`${qualname.split(".").slice(-2).join(".")}${path !== route.path ? `  · ${baseName(path)}` : ""}`, position.clone().add(new THREE.Vector3(0, isRoot ? 4.6 : 3, 0)), isRoot ? "big" : "")
            }
        }

        // edges: forward pulses downward, back edges climb as red arcs, repeats dashed grey
        const forward = new LineBatch()
        const refs = []
        let backCount = 0
        for (const edge of edges) {
            const from = positions.get(edge.from)
            const to = positions.get(edge.to)
            if (!from || !to) {
                continue
            }
            if (edge.back) {
                backCount += 1
                const lift = Math.abs(from.y - to.y) + 14
                const curve = new THREE.CubicBezierCurve3(from, from.clone().add(new THREE.Vector3(14, lift * 0.6, 8)), to.clone().add(new THREE.Vector3(14, lift * 0.3, 8)), to)
                const index = forward.add(curve.getPoints(40), css("--danger"), 0.95)
                refs[index] = { edge, baseAlpha: 0.95 }
            } else if (edge.repeat) {
                const index = forward.add(dashed(from, to), dark ? "#5f6b78" : "#9aa5b1", 0.35)
                refs[index] = { edge, baseAlpha: 0.35 }
            } else {
                const mid = new THREE.Vector3((from.x + to.x) / 2, (from.y + to.y) / 2 + 2, (from.z + to.z) / 2)
                const curve = new THREE.QuadraticBezierCurve3(from, mid, to)
                const color = edge.confidence === "guess" ? (dark ? "#8a7d62" : "#b0a080") : "#e8ad76"
                const index = forward.add(curve.getPoints(16), color, edge.confidence === "guess" ? 0.45 : 0.8)
                refs[index] = { edge, baseAlpha: edge.confidence === "guess" ? 0.45 : 0.8 }
            }
        }
        world.batch(forward)
        // trees are small: give forward calls a solid tube so the structure reads at a glance
        for (const [index, ref] of refs.entries()) {
            if (ref && !ref.edge.repeat) {
                const curve = forward.curves[index]
                const points = []
                const positionsArray = forward.positions
                for (let vertex = curve.start; vertex < curve.end; vertex += 2) {
                    points.push(new THREE.Vector3(positionsArray[vertex * 3], positionsArray[vertex * 3 + 1], positionsArray[vertex * 3 + 2]))
                }
                if (points.length > 1) {
                    world.add(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points), 40, ref.edge.back ? 0.32 : 0.22, 6, false), new THREE.MeshBasicMaterial({ color: curve.color, transparent: true, opacity: 0.55 })))
                }
            }
        }
        this.focusOn = (id) => forward.restyle((curve, index) => {
            const ref = refs[index]
            if (!ref) {
                return 0
            }
            if (!id) {
                return ref.baseAlpha
            }
            return ref.edge.from === id || ref.edge.to === id ? 1 : ref.baseAlpha * 0.2
        })

        world.on("hover", (info, event) => {
            if (!info) {
                showTooltip(null)
                this.focusOn(appState.selection?.id ?? null)
                return
            }
            const outgoing = edges.filter((edge) => edge.from === info.id).length
            showTooltip(event, info.qualname, `${baseName(info.path)} · calls ${outgoing}${edges.some((edge) => edge.back && edge.to === info.id) ? " · recursion target" : ""}`)
            this.focusOn(info.id)
        })
        world.on("click", (info) => select(info))
        world.on("dblclick", (info) => navigate({ view: "function", path: info.path, symbol: info.qualname }))

        document.querySelector("#scene-title").textContent = `${route.symbol}()`
        document.querySelector("#scene-description").textContent = `${plural(positions.size - 1, "function")} reachable within 6 calls${backCount ? `; ${plural(backCount, "recursive call")} shown as red arcs going back up` : "; no recursion"}.${down.unresolved?.length ? ` ${down.unresolved.length} calls go to code outside the repo (libraries, builtins).` : ""}`
        legend([["#e8ad76", "call (pulses toward the callee)"], ["--danger", "recursion / back edge"], [dark ? "#5f6b78" : "#9aa5b1", "already shown elsewhere in the tree"], ["--modified", "changed in this PR"]])
        if (!keepCamera) {
            world.frame(box.expandByScalar(8), { direction: layout === "radial" ? new THREE.Vector3(0, 1.2, 0.8) : new THREE.Vector3(0.1, 0.15, 1), padding: 1.05 })
        }
        select({ type: "symbol", id: rootId, path: route.path, qualname: route.symbol }, { quiet: true })
    },

    highlight(app, info) {
        this.focusOn?.(info?.id ?? null)
    },
}

/** Files other than the root's sit slightly behind, grouped, so a tree that crosses files reads in depth. */
function fileOffset(id, rootPath) {
    const path = id.split("::")[0]
    if (path === rootPath) {
        return 0
    }
    let hash = 0
    for (const char of path) {
        hash = (hash * 31 + char.charCodeAt(0)) >>> 0
    }
    return -6 - (hash % 5) * 4
}

function dashed(from, to) {
    // LineSegments draws pairs, so dropping every other segment gives a dashed line
    const points = []
    const steps = 16
    for (let index = 0; index < steps; index += 2) {
        points.push(from.clone().lerp(to, index / steps), from.clone().lerp(to, (index + 1) / steps))
    }
    return points.flatMap((point, index) => (index % 2 === 0 ? [point] : [point, point]))
}

/** Sets of node ids that call each other in a loop (for marking mutual recursion inside a file). */
export function stronglyConnectedLocal(edges) {
    const nodes = [...new Set(edges.flatMap((edge) => [edge.from, edge.to]))]
    const adjacency = new Map(nodes.map((node) => [node, []]))
    edges.forEach((edge) => adjacency.get(edge.from).push(edge.to))
    let counter = 0
    const index = new Map()
    const low = new Map()
    const stack = []
    const onStack = new Set()
    const sets = []
    const strong = (node) => {
        index.set(node, counter)
        low.set(node, counter)
        counter += 1
        stack.push(node)
        onStack.add(node)
        for (const next of adjacency.get(node)) {
            if (!index.has(next)) {
                strong(next)
                low.set(node, Math.min(low.get(node), low.get(next)))
            } else if (onStack.has(next)) {
                low.set(node, Math.min(low.get(node), index.get(next)))
            }
        }
        if (low.get(node) === index.get(node)) {
            const set = new Set()
            let member
            do {
                member = stack.pop()
                onStack.delete(member)
                set.add(member)
            } while (member !== node)
            if (set.size > 1 || edges.some((edge) => edge.from === node && edge.to === node)) {
                sets.push(set)
            }
        }
    }
    nodes.forEach((node) => !index.has(node) && strong(node))
    return sets
}
