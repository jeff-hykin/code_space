// PR overview: one block per part of the change (a Rust crate + its wrapper, a module, ...), sized by lines changed,
// with import counts (blue) and stream topics (green, matched by name like blueprint wiring) between them.
import { THREE, LineBatch, css } from "../scene.js"
import { layered } from "../layouts.js"
import { h, fill, api, plural, baseName, folderColor, topicColor } from "../util.js"
import { select, navigate, showTooltip, openDiff, app as appState } from "../app.js"
import { legend } from "./universe.js"

const fmtCount = (value) => (value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value))

export const overviewView = {
    layers: () => ["imports", "topics"],
    layouts: () => [["hub", "Hub"], ["flow", "Flow"]],
    filters: () => [],

    sourceList(app, container) {
        const data = this.data
        document.querySelector("#file-count").textContent = data ? plural(data.groups.length, "part") : ""
        if (!data) {
            fill(container)
            return
        }
        fill(container, data.groups.map((group) => h("div", {},
            h("div", { class: "folder", onclick: () => select({ type: "group", id: group.id, group }, { fly: true }) }, `▸ ${group.name}  `, h("small", { style: { display: "inline" } }, `${group.files.length} files`)),
        )))
    },

    async render(app, route, { keepCamera }) {
        const world = app.world
        const dark = world.dark
        const data = await api("/api/overview")
        this.data = data
        const layout = app.layout.overview ?? "hub"
        const groups = data.groups
        const neighbors = matchMedia("(max-width: 820px)").matches ? [] : data.neighbors

        // place groups left → right along the flow of topics and imports (who feeds whom)
        const ids = [...groups.map((group) => group.id), ...neighbors.map((neighbor) => neighbor.id)]
        const flowEdges = [...data.topics, ...data.imports.map((edge) => ({ from: edge.to, to: edge.from })), ...data.neighborEdges.map((edge) => ({ from: edge.to, to: edge.from }))]
        const layers = layered(ids, flowEdges, { maxPerLayer: 4 })
        const maxChanged = Math.max(...groups.map((group) => group.additions + group.deletions), 1)
        const sizeOf = (group) => 16 + 22 * Math.sqrt((group.additions + group.deletions) / maxChanged)
        const positions = new Map()
        const sizes = new Map()
        groups.forEach((group, index) => sizes.set(group.id, sizeOf(group)))
        neighbors.forEach((neighbor) => sizes.set(neighbor.id, 9))
        const maxSize = Math.max(...sizes.values())
        if (layout === "hub") {
            // the biggest part in the middle, the other parts around it, unchanged code on an outer ring
            const sorted = [...groups].sort((a, b) => sizes.get(b.id) - sizes.get(a.id))
            const hub = sorted[0]
            positions.set(hub.id, new THREE.Vector3(0, 0, 0))
            const rest = sorted.slice(1)
            // order the ring so parts that talk to each other sit next to each other
            const talks = (a, b) => data.topics.filter((topic) => (topic.from === a && topic.to === b) || (topic.from === b && topic.to === a)).length + data.imports.filter((edge) => (edge.from === a && edge.to === b) || (edge.from === b && edge.to === a)).length
            rest.sort((a, b) => talks(b.id, hub.id) - talks(a.id, hub.id))
            const ringRadius = sizes.get(hub.id) / 2 + Math.max(...rest.map((group) => sizes.get(group.id)), 10) / 2 + 26
            rest.forEach((group, index) => {
                const angle = Math.PI * 0.75 + (index / Math.max(rest.length, 1)) * Math.PI * 2
                positions.set(group.id, new THREE.Vector3(Math.cos(angle) * ringRadius, 0, Math.sin(angle) * ringRadius))
            })
            neighbors.forEach((neighbor, index) => {
                const angle = Math.PI * 0.75 + ((index + 0.5) / Math.max(neighbors.length, 1)) * Math.PI * 2
                positions.set(neighbor.id, new THREE.Vector3(Math.cos(angle) * (ringRadius + 42), -2, Math.sin(angle) * (ringRadius + 42)))
            })
        } else {
            const columnX = new Map()
            const byLayer = new Map()
            for (const id of ids) {
                const place = layers.get(id)
                if (!byLayer.has(place.layer)) {
                    byLayer.set(place.layer, [])
                }
                byLayer.get(place.layer).push(id)
            }
            let x = 0
            for (const layer of [...byLayer.keys()].sort((a, b) => a - b)) {
                const members = byLayer.get(layer)
                const widest = Math.max(...members.map((id) => sizes.get(id)))
                columnX.set(layer, x + widest / 2)
                let z = -members.reduce((sum, id) => sum + sizes.get(id) + 22, 0) / 2
                for (const id of members) {
                    positions.set(id, new THREE.Vector3(x + widest / 2, 0, z + sizes.get(id) / 2))
                    z += sizes.get(id) + 22
                }
                x += widest + 44
            }
        }

        // group platforms: label, kind, files and +/- lines; changed files stand on them as small buildings
        const box = new THREE.Box3()
        this.groupObjects = new Map()
        this.fileObjects = new Map()
        this.focusLabels = []
        this.positions = positions
        this.sizes = sizes
        for (const group of groups) {
            const center = positions.get(group.id)
            const size = sizes.get(group.id)
            const isOther = group.id === "__other__"
            const color = isOther ? (dark ? "#2b3440" : "#d5dbe1") : (dark ? "#24364a" : "#d4e3f1")
            const platform = new THREE.Mesh(new THREE.BoxGeometry(size, 1.2, size).translate(0, 0.6, 0), new THREE.MeshStandardMaterial({ color, roughness: 0.8 }))
            platform.position.copy(center)
            world.add(world.pickable(platform, { type: "group", id: group.id, group }))
            this.groupObjects.set(group.id, { group, objects: [platform] })
            const edgeLines = new THREE.LineSegments(new THREE.EdgesGeometry(platform.geometry), new THREE.LineBasicMaterial({ color: dark ? "#c2d8e5" : "#587389", transparent: true, opacity: 0.5 }))
            edgeLines.position.copy(center)
            world.add(edgeLines)
            // changed files: a grid of small buildings (green added, yellow modified, red deleted)
            const files = group.files.slice(0, 120)
            const columns = Math.ceil(Math.sqrt(files.length))
            const cell = (size * 0.8) / Math.max(columns, 1)
            files.forEach((file, index) => {
                const column = index % columns
                const row = Math.floor(index / columns)
                const height = 1 + Math.sqrt(file.additions + file.deletions + 1) * 0.35
                const color = file.status === "added" ? css("--added") : file.status === "deleted" ? css("--deleted") : css("--modified")
                const building = new THREE.Mesh(new THREE.BoxGeometry(cell * 0.7, height, cell * 0.7).translate(0, height / 2, 0), new THREE.MeshStandardMaterial({ color, roughness: 0.6 }))
                building.position.set(center.x - size * 0.4 + cell * (column + 0.5), 1.2, center.z - size * 0.4 + cell * (row + 0.5))
                world.add(world.pickable(building, { type: "file", id: file.path, group: group.id }))
                this.groupObjects.get(group.id).objects.push(building)
                this.fileObjects.set(file.path, { building, group: group.id, file })
            })
            const title = isOther ? `other changes (${group.folders.length} folders)` : group.name
            const subtitle = `${group.kind} · ${plural(group.files.length, "file")} · <span style="color:var(--added)">+${fmtCount(group.additions)}</span> <span style="color:var(--deleted)">−${fmtCount(group.deletions)}</span>`
            world.label(`<div class="group-title">${title}</div><div class="group-sub">${subtitle}</div>`, center.clone().add(new THREE.Vector3(0, 9 + size * 0.15, -size / 2)), "group-label", true)
            box.expandByPoint(center.clone().add(new THREE.Vector3(-size / 2, 0, -size / 2))).expandByPoint(center.clone().add(new THREE.Vector3(size / 2, 20, size / 2)))
        }
        // unchanged code the change leans on most: small grey blocks
        for (const neighbor of neighbors) {
            const center = positions.get(neighbor.id)
            const block = new THREE.Mesh(new THREE.BoxGeometry(8, 3, 8).translate(0, 1.5, 0), new THREE.MeshStandardMaterial({ color: dark ? "#2b3440" : "#d5dbe1", transparent: true, opacity: 0.85 }))
            block.position.copy(center)
            world.add(world.pickable(block, { type: "neighbor", id: neighbor.id, neighbor }))
            world.label(`<div class="group-sub">${neighbor.name} (unchanged)</div>`, center.clone().add(new THREE.Vector3(0, 6, 0)), "group-label", true)
            box.expandByPoint(center)
        }

        // connections: imports as blue tubes with a count, topics as green arcs with their name
        const lines = new LineBatch()
        const refs = []
        const edgePoint = (id, toward) => {
            const center = positions.get(id)
            const size = sizes.get(id)
            const direction = toward.clone().sub(center).setY(0).normalize()
            return center.clone().add(direction.multiplyScalar(size * 0.5)).setY(2)
        }
        if (app.layers.topics) {
            // one arc per direction between two parts, its label listing every stream it carries
            const pairs = new Map()
            for (const topic of data.topics) {
                const key = `${topic.from}|${topic.to}`
                if (!pairs.has(key)) {
                    pairs.set(key, { from: topic.from, to: topic.to, topics: [] })
                }
                pairs.get(key).topics.push(topic)
            }
            for (const pair of pairs.values()) {
                const reverse = pairs.has(`${pair.to}|${pair.from}`)
                const from = edgePoint(pair.from, positions.get(pair.to))
                const to = edgePoint(pair.to, positions.get(pair.from))
                // the two directions bow to opposite sides so both stay visible
                const side = new THREE.Vector3().subVectors(to, from).cross(new THREE.Vector3(0, 1, 0)).normalize().multiplyScalar(reverse ? 7 : 0)
                const height = 12 + from.distanceTo(to) * 0.12
                const curve = new THREE.CubicBezierCurve3(from, from.clone().add(side).setY(height), to.clone().add(side).setY(height), to)
                const color = topicColor(pair.topics[0].name, dark)
                world.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 40, 0.3 + 0.15 * pair.topics.length, 8, false), new THREE.MeshBasicMaterial({ color: "#50ce68", transparent: true, opacity: 0.75 })))
                const index = lines.add(curve.getPoints(40), "#9ff0b4", 1)
                refs[index] = pair
                // one label per pair of parts, listing both directions, drawn with the first direction's arc
                if (reverse && pair.from > pair.to) {
                    continue
                }
                const nameOf = (id) => data.groups.find((group) => group.id === id)?.name ?? id
                const topicLines = (direction) => direction.topics.slice(0, 5).map((topic) => `${topic.name} <span style="opacity:.6">${topic.type}</span>`).join("<br>") + (direction.topics.length > 5 ? `<br>+${direction.topics.length - 5} more` : "")
                const back = pairs.get(`${pair.to}|${pair.from}`)
                const html = `<span class="pill-head">${nameOf(pair.from)} → ${nameOf(pair.to)}</span><br>${topicLines(pair)}` + (back ? `<br><span class="pill-head">${nameOf(back.from)} → ${nameOf(back.to)}</span><br>${topicLines(back)}` : "")
                const outward = new THREE.Vector3().subVectors(to, from).cross(new THREE.Vector3(0, 1, 0)).normalize()
                world.label(`<span class="edge-pill topic">${html}</span>`, from.clone().add(to).multiplyScalar(0.5).add(outward.multiplyScalar(12)).setY(height * 0.8), "edge-label", true)
            }
        }
        if (app.layers.imports) {
            for (const edge of [...data.imports, ...data.neighborEdges]) {
                if (!positions.has(edge.from) || !positions.has(edge.to)) {
                    continue
                }
                const from = edgePoint(edge.from, positions.get(edge.to))
                const to = edgePoint(edge.to, positions.get(edge.from))
                const mid = from.clone().add(to).multiplyScalar(0.5).setY(3 + from.distanceTo(to) * 0.08)
                const curve = new THREE.QuadraticBezierCurve3(from, mid, to)
                const isNeighbor = edge.to.startsWith("ext:")
                const color = isNeighbor ? (dark ? "#4a5664" : "#b8c2cc") : "#7aa7d9"
                world.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 30, Math.min(1.4, 0.25 + Math.sqrt(edge.count) * 0.18), 8, false), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: isNeighbor ? 0.35 : 0.7 })))
                const index = lines.add(curve.getPoints(30), color, 0.9)
                refs[index] = edge
                if (!isNeighbor) {
                    world.label(`<span class="edge-pill import">${edge.count} import${edge.count === 1 ? "" : "s"}</span>`, curve.getPoint(0.5).add(new THREE.Vector3(0, 1.5, 0)), "edge-label", true)
                }
            }
        }
        world.batch(lines)
        this.lines = lines
        this.refs = refs
        this.overviewBox = box.clone()

        world.on("hover", (info, event) => {
            if (!info) {
                showTooltip(null)
                return
            }
            if (info.type === "group") {
                showTooltip(event, info.group.name, `${plural(info.group.files.length, "changed file")} · ${info.group.ports.length} streams`)
            } else if (info.type === "file") {
                showTooltip(event, baseName(info.id), info.id)
            } else if (info.type === "neighbor") {
                showTooltip(event, info.neighbor.name, `imported ${info.neighbor.count} times by the changed code (unchanged)`)
            }
        })
        world.on("click", (info) => select(info, { fly: true }))
        world.on("dblclick", (info) => {
            if (info.type === "file") {
                navigate({ view: "file", path: info.id })
            }
        })

        const total = groups.reduce((sum, group) => sum + group.files.length, 0)
        document.querySelector("#scene-title").textContent = data.title
        document.querySelector("#scene-description").textContent = `${plural(total, "changed file")} in ${plural(groups.length, "part")}. Blue = imports between parts, colored arcs = streams (an output feeding an input of the same name), grey = unchanged code it uses most.`
        legend([["--added", "added file"], ["--modified", "modified file"], ["#7aa7d9", "imports between parts"], ["#50ce68", "streams (topics) between parts"]])
        this.sourceList(app, document.querySelector("#files"))
        if (!keepCamera) {
            world.frame(box, { direction: new THREE.Vector3(0, 1.3, 0.8), padding: 1.05 })
        }
    },

    describe(app, info) {
        if (info.type === "group") {
            const group = info.group
            return { title: group.id === "__other__" ? "other changes" : group.name, line: `${group.kind} · ${plural(group.files.length, "file")} · +${fmtCount(group.additions)} −${fmtCount(group.deletions)}`, inside: null }
        }
        return null
    },

    /** Tapping zooms in: a part fills the screen with its files labeled and its connections lit; a file zooms closer. */
    highlight(app, info) {
        const world = app.world
        for (const label of this.focusLabels ?? []) {
            label.parent?.remove(label)
            label.element.remove()
        }
        this.focusLabels = []
        const groupId = info?.type === "group" ? info.id : info?.type === "file" ? this.fileObjects?.get(info.id)?.group : null
        for (const [id, entry] of this.groupObjects ?? []) {
            for (const object of entry.objects) {
                object.material.transparent = true
                object.material.opacity = !groupId || id === groupId ? 1 : 0.18
            }
        }
        this.lines?.restyle((curve, index) => {
            const ref = this.refs[index]
            if (!ref || !groupId) {
                return 0.9
            }
            return ref.from === groupId || ref.to === groupId ? 1 : 0.06
        })
        if (!groupId) {
            if (this.overviewBox) {
                world.frame(this.overviewBox, { direction: new THREE.Vector3(0, 1.3, 0.8), padding: 1.05 })
            }
            return
        }
        const center = this.positions.get(groupId)
        const size = this.sizes.get(groupId)
        // file names on the focused part (the biggest changes first)
        const files = [...this.fileObjects.values()].filter((entry) => entry.group === groupId)
        const ranked = [...files].sort((a, b) => (b.file.additions + b.file.deletions) - (a.file.additions + a.file.deletions)).slice(0, 40)
        for (const entry of ranked) {
            const position = entry.building.position.clone().add(new THREE.Vector3(0, entry.building.geometry.parameters.height + 0.8, 0))
            this.focusLabels.push(world.label(baseName(entry.file.path), position, "tree-file"))
        }
        if (info.type === "file") {
            const building = this.fileObjects.get(info.id).building
            world.frame(new THREE.Box3().setFromCenterAndSize(building.position.clone(), new THREE.Vector3(size * 0.45, 8, size * 0.45)), { direction: new THREE.Vector3(0, 1.4, 0.9) })
        } else {
            world.frame(new THREE.Box3().setFromCenterAndSize(center.clone().setY(4), new THREE.Vector3(size * 1.15, 10, size * 1.15)), { direction: new THREE.Vector3(0, 1.4, 0.9) })
        }
    },

    inspect(app, info, panel) {
        if (info.type === "group") {
            const group = info.group
            const outs = group.ports.filter((port) => port.direction === "out")
            const ins = group.ports.filter((port) => port.direction === "in")
            const data = this.data
            const links = [
                ...data.topics.filter((topic) => topic.from === group.id).map((topic) => `→ ${topic.name} → ${data.groups.find((other) => other.id === topic.to)?.name}`),
                ...data.topics.filter((topic) => topic.to === group.id).map((topic) => `← ${topic.name} ← ${data.groups.find((other) => other.id === topic.from)?.name}`),
            ]
            fill(panel,
                h("h2", {}, group.id === "__other__" ? "other changes" : group.name),
                h("small", {}, group.path || group.folders.join(", ")),
                h("div", { class: "stats" }, h("div", {}, h("b", {}, group.files.length), h("span", {}, "files changed")), h("div", {}, h("b", { style: { color: "var(--added)" } }, `+${fmtCount(group.additions)}`), h("span", {}, "lines")), h("div", {}, h("b", { style: { color: "var(--deleted)" } }, `−${fmtCount(group.deletions)}`), h("span", {}, "lines"))),
                h("p", { class: "muted" }, `${group.kind} · ${group.added} added, ${group.modified} modified${group.deleted ? `, ${group.deleted} deleted` : ""}`),
                links.length ? h("h3", {}, "STREAMS TO OTHER PARTS") : null,
                links.length ? h("div", { class: "list" }, links.map((text) => h("div", { class: "muted", style: { padding: "2px 6px" } }, text))) : null,
                outs.length ? h("h3", {}, `OUTPUTS (${outs.length})`) : null,
                outs.length ? h("p", { class: "muted" }, outs.map((port) => `${port.name}: ${port.type}`).join(", ")) : null,
                ins.length ? h("h3", {}, `INPUTS (${ins.length})`) : null,
                ins.length ? h("p", { class: "muted" }, ins.map((port) => `${port.name}: ${port.type}`).join(", ")) : null,
                h("h3", {}, "FILES"),
                h("div", { class: "list" }, group.files.slice(0, 60).map((file) => h("button", { onclick: () => openDiff(file.path), title: file.path },
                    h("span", { style: { color: file.status === "added" ? "var(--added)" : file.status === "deleted" ? "var(--deleted)" : "var(--modified)" } }, file.path.slice((group.path?.length ?? 0) ? group.path.length + 1 : 0)),
                    h("small", {}, `+${file.additions} −${file.deletions}`)))),
            )
            return true
        }
        if (info.type === "neighbor") {
            fill(panel, h("h2", {}, info.neighbor.name), h("p", { class: "muted" }, `Unchanged. The changed code imports it ${info.neighbor.count} times.`))
            return true
        }
        return false
    },
}
