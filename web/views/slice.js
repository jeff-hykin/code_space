// A slice: only what you pinned, with the edges between them. Neighbors one hop out float faintly around it;
// tap one to pin it, which is how you wander through the code by following edges.
import { THREE, LineBatch, arc, css } from "../scene.js"
import { layered } from "../layouts.js"
import { h, fill, folderColor, baseName, plural } from "../util.js"
import { select, navigate, showTooltip, fileDetail, app as appState } from "../app.js"
import { legend } from "./universe.js"
import { userState, slice, pin, unpin, groupsOf, groupColor, saveUserState } from "../userstate.js"

const kindOf = (id) => (id.startsWith("ext:") ? "external" : id.includes("::") ? "symbol" : "file")
const nameOf = (id) => (kindOf(id) === "external" ? id.split(":").pop() : kindOf(id) === "symbol" ? id.split("::")[1] : baseName(id))

/** Everything one hop from an id: imports, importers, packages, calls, callers, the containing file. */
async function neighborsOf(app, id) {
    const out = []
    const kind = kindOf(id)
    if (kind === "file") {
        for (const edge of app.model.edges) {
            if (edge.from === id) {
                out.push({ id: edge.to, kind: "imports", back: edge.back || edge.inCycle })
            } else if (edge.to === id) {
                out.push({ id: edge.from, kind: "imported by", reverse: true, back: edge.back || edge.inCycle })
            }
        }
        for (const edge of app.model.externalEdges) {
            if (edge.from === id) {
                out.push({ id: edge.to, kind: "package" })
            }
        }
    } else if (kind === "symbol") {
        const [path, qualname] = id.split("::")
        const detail = await fileDetail(path)
        for (const call of detail.calls?.[qualname] ?? []) {
            if (call.target && call.target !== id) {
                out.push({ id: call.target, kind: "calls" })
            }
        }
        for (const [from, list] of Object.entries(detail.calls ?? {})) {
            if (list.some((call) => call.target === id)) {
                out.push({ id: `${path}::${from}`, kind: "called by", reverse: true })
            }
        }
        for (const caller of detail.callers ?? []) {
            if (caller.to === id) {
                out.push({ id: caller.from, kind: "called by", reverse: true })
            }
        }
        out.push({ id: path, kind: "in file", reverse: true })
    } else {
        for (const edge of app.model.externalEdges) {
            if (edge.to === id) {
                out.push({ id: edge.from, kind: "used by", reverse: true })
            }
        }
    }
    const seen = new Set()
    return out.filter((item) => (seen.has(item.id) ? false : seen.add(item.id)))
}

export const sliceView = {
    layers: () => [],
    layouts: () => [["untangle", "Untangle (no space)"], ["layered", "Layered (DAG)"], ["groups", "By group"]],
    filters: () => ["neighbors"],

    sourceList(app, container) {
        const names = Object.keys(userState.slices)
        document.querySelector("#file-count").textContent = plural(slice().length, "pinned item")
        const picker = h("select", { style: { width: "100%", marginBottom: "6px", background: "var(--bg)", border: "1px solid var(--line)", borderRadius: "6px", padding: "3px" }, onchange: async (event) => {
            if (event.target.value === "__new") {
                const name = `slice ${names.length + 1}`
                userState.slices[name] = []
                userState.activeSlice = name
            } else {
                userState.activeSlice = event.target.value
            }
            await saveUserState()
        } }, names.map((name) => h("option", { value: name, selected: name === userState.activeSlice }, `${name} (${userState.slices[name].length})`)), h("option", { value: "__new" }, "+ new slice"))
        fill(container,
            picker,
            slice().length ? null : h("p", { class: "muted" }, "Nothing pinned yet. Select anything in any view and press 📌 Pin."),
            slice().map((id) => h("div", { class: `file ${appState.selection?.id === id ? "selected" : ""}`, title: id, onclick: () => select(infoFor(app, id), { fly: true }) },
                h("span", { onclick: (event) => { event.stopPropagation(); unpin(id) }, title: "unpin", style: { marginRight: "6px", cursor: "pointer" } }, "×"),
                `${kindOf(id) === "symbol" ? "ƒ " : kindOf(id) === "external" ? "◯ " : ""}${nameOf(id)}`)),
        )
    },

    async render(app, route, { keepCamera }) {
        const world = app.world
        const dark = world.dark
        const pinned = [...slice()]
        const layout = app.layout.slice ?? "untangle"
        const pinnedSet = new Set(pinned)

        // edges among pinned items, and the one-hop frontier
        const edges = []
        const frontier = new Map()
        for (const id of pinned) {
            for (const neighbor of await neighborsOf(app, id)) {
                if (pinnedSet.has(neighbor.id)) {
                    const from = neighbor.reverse ? neighbor.id : id
                    const to = neighbor.reverse ? id : neighbor.id
                    if (!edges.some((edge) => edge.from === from && edge.to === to)) {
                        edges.push({ from, to, kind: neighbor.kind, back: neighbor.back })
                    }
                } else if (app.filters.neighbors) {
                    if (!frontier.has(neighbor.id)) {
                        frontier.set(neighbor.id, { id: neighbor.id, links: [] })
                    }
                    frontier.get(neighbor.id).links.push({ pinned: id, kind: neighbor.kind, reverse: neighbor.reverse })
                }
            }
        }
        // keep the frontier readable: the most connected neighbors first
        const isTest = (id) => /(^|\/)(tests?\/|test_|conftest)|_test\.py$/.test(id)
        const ghosts = [...frontier.values()].sort((a, b) => b.links.length - a.links.length || Number(isTest(a.id)) - Number(isTest(b.id))).slice(0, 28)

        const positions = placeNodes(pinned, ghosts, edges, layout)
        const box = new THREE.Box3()
        const sphere = new THREE.SphereGeometry(1, 20, 14)
        const cube = new THREE.BoxGeometry(1, 1, 1)
        const colorOf = (id) => {
            const group = groupsOf(id)[0]
            if (group) {
                return groupColor(group)
            }
            if (kindOf(id) === "external") {
                return "#c9b37e"
            }
            return folderColor(id.split("::")[0], dark)
        }
        for (const id of pinned) {
            const position = positions.get(id)
            const kind = kindOf(id)
            const mesh = new THREE.Mesh(kind === "file" ? cube : sphere, new THREE.MeshStandardMaterial({ color: colorOf(id), roughness: 0.5, emissive: colorOf(id), emissiveIntensity: 0.15 }))
            mesh.position.copy(position)
            mesh.scale.setScalar(kind === "file" ? 4 : kind === "symbol" ? 2.2 : 3)
            world.add(world.pickable(mesh, infoFor(app, id)))
            world.label(`${kind === "symbol" ? "ƒ " : ""}${nameOf(id)}`, position.clone().add(new THREE.Vector3(0, 4, 0)), "big")
            box.expandByPoint(position)
        }
        for (const ghost of ghosts) {
            const position = positions.get(ghost.id)
            const mesh = new THREE.Mesh(kindOf(ghost.id) === "file" ? cube : sphere, new THREE.MeshStandardMaterial({ color: colorOf(ghost.id), transparent: true, opacity: 0.35 }))
            mesh.position.copy(position)
            mesh.scale.setScalar(1.4)
            world.add(world.pickable(mesh, { type: "ghost", id: ghost.id, ghost }))
            if (ghosts.indexOf(ghost) < 14 || ghost.links.length > 1) {
                world.label(nameOf(ghost.id), position.clone().add(new THREE.Vector3(0, 2.2, 0)), "planet")
            }
            box.expandByPoint(position)
        }

        // group labels float above their members
        for (const group of userState.groups) {
            const members = group.members.filter((id) => positions.has(id) && pinnedSet.has(id))
            if (members.length > 1) {
                const center = members.reduce((sum, id) => sum.add(positions.get(id)), new THREE.Vector3()).multiplyScalar(1 / members.length)
                world.label(`▣ ${group.name}`, center.add(new THREE.Vector3(0, 12, 0)), "folder big")
            }
        }

        const lines = new LineBatch()
        const refs = []
        for (const edge of edges) {
            const color = edge.back ? css("--danger") : edge.kind === "calls" || edge.kind === "called by" ? "#e8ad76" : edge.kind === "package" || edge.kind === "used by" ? "#c9b37e" : edge.kind === "in file" ? "#93a1b0" : "#7aa7d9"
            const index = lines.add(arc(positions.get(edge.from), positions.get(edge.to), 0.12, 20, 1), color, 0.9)
            refs[index] = { ...edge, baseAlpha: 0.9 }
        }
        for (const ghost of ghosts) {
            for (const link of ghost.links) {
                const from = link.reverse ? positions.get(ghost.id) : positions.get(link.pinned)
                const to = link.reverse ? positions.get(link.pinned) : positions.get(ghost.id)
                const index = lines.add([from, to], dark ? "#4a5664" : "#b8c2cc", 0.3)
                refs[index] = { from: link.reverse ? ghost.id : link.pinned, to: link.reverse ? link.pinned : ghost.id, kind: link.kind, baseAlpha: 0.3 }
            }
        }
        world.batch(lines)
        this.focusOn = (id) => lines.restyle((curve, index) => {
            const ref = refs[index]
            if (!ref) {
                return 0
            }
            if (!id) {
                return ref.baseAlpha
            }
            return ref.from === id || ref.to === id ? 1 : ref.baseAlpha * 0.2
        })
        world.on("hover", (info, event) => {
            if (!info) {
                showTooltip(null)
                this.focusOn(appState.selection?.id ?? null)
                return
            }
            if (info.type === "ghost") {
                showTooltip(event, nameOf(info.id), `${info.ghost.links.map((link) => link.kind).join(", ")} · tap to pin`)
            } else {
                showTooltip(event, nameOf(info.id), info.id)
            }
            this.focusOn(info.id)
        })
        world.on("click", async (info) => {
            if (info.type === "ghost") {
                // following an edge: the neighbor joins the slice
                await pin(info.id)
                return
            }
            select(info)
        })
        world.on("dblclick", (info) => {
            const kind = kindOf(info.id)
            if (kind === "file") {
                navigate({ view: "file", path: info.id })
            } else if (kind === "symbol") {
                navigate({ view: "function", path: info.id.split("::")[0], symbol: info.id.split("::")[1] })
            }
        })

        document.querySelector("#scene-title").textContent = `slice “${userState.activeSlice}”: ${plural(pinned.length, "item")}`
        document.querySelector("#scene-description").textContent = pinned.length
            ? `${plural(edges.length, "connection")} between pinned items. ${ghosts.length ? `The ${ghosts.length} most connected of ${frontier.size} neighbors float nearby; tap one to pin it.` : ""} ${layout === "untangle" ? "Positions only try to keep edges apart." : ""}`
            : "Pin files, functions or packages from any view (📌 in the details panel) to build a slice."
        legend([["#7aa7d9", "import"], ["#e8ad76", "call"], ["#c9b37e", "package"], ["#93a1b0", "function in file"], ["--danger", "cycle / back edge"], [dark ? "#4a5664" : "#b8c2cc", "neighbor (tap to pin)"]])
        if (!keepCamera && !box.isEmpty()) {
            world.frame(box.expandByScalar(6), { direction: new THREE.Vector3(0.1, 0.8, 1), padding: 1.05 })
        }
    },

    inspect(app, info, panel) {
        if (info.type === "ghost") {
            fill(panel, h("h2", {}, nameOf(info.id)), h("small", {}, info.id), h("p", { class: "muted" }, info.ghost.links.map((link) => `${link.kind} ${nameOf(link.pinned)}`).join(" · ")), h("button", { class: "primary", onclick: () => pin(info.id) }, "📌 Pin it"))
            return true
        }
        return false
    },

    highlight(app, info) {
        this.focusOn?.(info?.id ?? null)
    },
}

export function infoFor(app, id) {
    const kind = kindOf(id)
    if (kind === "file") {
        return { type: "file", id, file: app.filesByPath.get(id) }
    }
    if (kind === "symbol") {
        const [path, qualname] = id.split("::")
        return { type: "symbol", id, path, qualname }
    }
    return { type: "external", id, external: app.model.externals.find((external) => external.id === id) }
}

/** Expand buttons: pin every neighbor of a kind at once. */
export async function expandButtons(app, id) {
    const neighbors = await neighborsOf(app, id)
    const kinds = [...new Set(neighbors.map((neighbor) => neighbor.kind))]
    return h("div", { style: { display: "flex", gap: "4px", flexWrap: "wrap", margin: "6px 0" } }, kinds.map((kind) => {
        const ids = neighbors.filter((neighbor) => neighbor.kind === kind).map((neighbor) => neighbor.id)
        return h("button", { title: `Pin all ${ids.length}`, onclick: () => pin([id, ...ids]) }, `+ ${kind} (${ids.length})`)
    }))
}

/**
 * Untangle: a small force layout (springs on edges, repulsion between all, pinned items heavier) so edges cross less.
 * Layered: DAG layers top to bottom. Groups: one ring per group / folder.
 */
function placeNodes(pinned, ghosts, edges, layout) {
    const ids = [...pinned, ...ghosts.map((ghost) => ghost.id)]
    const positions = new Map()
    if (layout === "layered") {
        const allEdges = [...edges, ...ghosts.flatMap((ghost) => ghost.links.map((link) => (link.reverse ? { from: ghost.id, to: link.pinned } : { from: link.pinned, to: ghost.id })))]
        const layers = layered(ids, allEdges, { maxPerLayer: 14 })
        for (const id of ids) {
            const place = layers.get(id)
            positions.set(id, new THREE.Vector3((place.index - (place.count - 1) / 2) * 14, -place.layer * 18, place.row * 10))
        }
        return positions
    }
    if (layout === "groups") {
        const ghostLinks = new Map(ghosts.map((ghost) => [ghost.id, ghost.links[0]?.pinned]))
        const ownKey = (id) => groupsOf(id)[0]?.name ?? id.split("::")[0].split("/").slice(0, -1).join("/")
        // a neighbor sits with the cluster of the pinned item it hangs off
        const keyOf = (id) => (ghostLinks.has(id) ? ownKey(ghostLinks.get(id)) : ownKey(id))
        const clusters = new Map()
        for (const id of ids) {
            const key = keyOf(id)
            if (!clusters.has(key)) {
                clusters.set(key, [])
            }
            clusters.get(key).push(id)
        }
        let index = 0
        const count = clusters.size
        for (const members of clusters.values()) {
            const angle = (index / count) * Math.PI * 2
            const radius = count > 1 ? 30 + count * 6 : 0
            const center = new THREE.Vector3(Math.cos(angle) * radius, 0, Math.sin(angle) * radius)
            members.forEach((id, memberIndex) => {
                const theta = memberIndex * 2.39996
                const r = Math.sqrt(memberIndex + 0.5) * 6
                positions.set(id, center.clone().add(new THREE.Vector3(Math.cos(theta) * r, 0, Math.sin(theta) * r)))
            })
            index += 1
        }
        return positions
    }
    // force-directed, deterministic start (golden-angle spiral), fixed iteration count
    const nodes = ids.map((id, index) => ({ id, x: Math.cos(index * 2.39996) * Math.sqrt(index + 1) * 8, y: 0, z: Math.sin(index * 2.39996) * Math.sqrt(index + 1) * 8, vx: 0, vz: 0, heavy: index < pinned.length }))
    const byId = new Map(nodes.map((node) => [node.id, node]))
    const springs = [...edges.map((edge) => [edge.from, edge.to, 22]), ...ghosts.flatMap((ghost) => ghost.links.map((link) => [link.pinned, ghost.id, 14]))]
    for (let step = 0; step < 260; step++) {
        const cooling = 1 - step / 260
        for (const a of nodes) {
            for (const b of nodes) {
                if (a === b) {
                    continue
                }
                const dx = a.x - b.x
                const dz = a.z - b.z
                const distance2 = Math.max(4, dx * dx + dz * dz)
                const push = (a.heavy && b.heavy ? 900 : 300) / distance2
                a.vx += dx * push / Math.sqrt(distance2)
                a.vz += dz * push / Math.sqrt(distance2)
            }
        }
        for (const [fromId, toId, length] of springs) {
            const a = byId.get(fromId)
            const b = byId.get(toId)
            if (!a || !b) {
                continue
            }
            const dx = b.x - a.x
            const dz = b.z - a.z
            const distance = Math.max(0.1, Math.hypot(dx, dz))
            const pull = (distance - length) * 0.05
            a.vx += (dx / distance) * pull * (a.heavy ? 0.5 : 1)
            a.vz += (dz / distance) * pull * (a.heavy ? 0.5 : 1)
            b.vx -= (dx / distance) * pull * (b.heavy ? 0.5 : 1)
            b.vz -= (dz / distance) * pull * (b.heavy ? 0.5 : 1)
        }
        for (const node of nodes) {
            node.vx -= node.x * 0.002
            node.vz -= node.z * 0.002
            node.x += Math.max(-6, Math.min(6, node.vx)) * cooling
            node.z += Math.max(-6, Math.min(6, node.vz)) * cooling
            node.vx *= 0.5
            node.vz *= 0.5
        }
    }
    for (const node of nodes) {
        positions.set(node.id, new THREE.Vector3(node.x, node.heavy ? 2 : 0, node.z))
    }
    return positions
}
