// PR overview: one block per part of the change (a Rust crate + its wrapper, a module, ...), sized by lines changed,
// with import counts (blue) and stream topics (green, matched by name like blueprint wiring) between them.
import { THREE, LineBatch, css, flowTube } from "../scene.js"
import { layered } from "../layouts.js"
import { h, fill, api, plural, baseName, folderColor, topicColor } from "../util.js"
import { select, navigate, showTooltip, openDiff, app as appState } from "../app.js"
import { legend } from "./universe.js"
import { piece, CATEGORY_LABELS } from "../shapes.js"

/** A slab with softly rounded corners: material 0 = top, 1 = sides. */
function roundedSlab(width, height, radius) {
    const shape = new THREE.Shape()
    const half = width / 2
    shape.moveTo(-half + radius, -half)
    shape.lineTo(half - radius, -half)
    shape.quadraticCurveTo(half, -half, half, -half + radius)
    shape.lineTo(half, half - radius)
    shape.quadraticCurveTo(half, half, half - radius, half)
    shape.lineTo(-half + radius, half)
    shape.quadraticCurveTo(-half, half, -half, half - radius)
    shape.lineTo(-half, -half + radius)
    shape.quadraticCurveTo(-half, -half, -half + radius, -half)
    const geometry = new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: true, bevelThickness: 0.12, bevelSize: 0.12, bevelSegments: 2 })
    geometry.rotateX(-Math.PI / 2)
    return geometry
}

const fmtCount = (value) => (value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value))

export const overviewView = {
    layers: () => ["imports", "topics"],
    layouts: () => [["pull", "By pull"], ["flow", "Flow"]],
    filters: () => ["showUnchanged"],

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
        const layout = app.layout.overview ?? "pull"
        const groups = data.groups
        const neighbors = app.filters.showUnchanged ? data.neighbors : []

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
        // how strongly two parts pull on each other: streams count double, imports once
        const pull = new Map()
        const addPull = (a, b, amount) => {
            const key = [a, b].sort().join("|")
            pull.set(key, (pull.get(key) ?? 0) + amount)
        }
        data.topics.forEach((topic) => addPull(topic.from, topic.to, 2))
        data.imports.forEach((edge) => addPull(edge.from, edge.to, edge.count))
        data.neighborEdges.forEach((edge) => neighbors.some((neighbor) => neighbor.id === edge.to) && addPull(edge.from, edge.to, Math.sqrt(edge.count)))
        if (layout === "pull") {
            // force layout: springs shortened by pull, every pair pushed apart by their sizes; fixed start, fixed steps
            const nodes = ids.map((id, index) => ({ id, x: Math.cos(index * 2.39996) * (20 + index * 9), z: Math.sin(index * 2.39996) * (20 + index * 9), vx: 0, vz: 0, r: sizes.get(id) * 0.75 + 6 }))
            const byId = new Map(nodes.map((node) => [node.id, node]))
            const springs = [...pull].map(([key, weight]) => {
                const [a, b] = key.split("|")
                return { a: byId.get(a), b: byId.get(b), weight }
            }).filter((spring) => spring.a && spring.b)
            const maxWeight = Math.max(1, ...springs.map((spring) => spring.weight))
            for (let step = 0; step < 400; step++) {
                const cooling = 1 - step / 400
                for (const a of nodes) {
                    for (const b of nodes) {
                        if (a === b) {
                            continue
                        }
                        const dx = a.x - b.x
                        const dz = a.z - b.z
                        const distance = Math.max(0.5, Math.hypot(dx, dz))
                        const minimum = a.r + b.r
                        // strong push when overlapping, gentle long-range push otherwise
                        const push = distance < minimum ? (minimum - distance) * 0.5 : 600 / (distance * distance)
                        a.vx += (dx / distance) * push
                        a.vz += (dz / distance) * push
                    }
                }
                for (const spring of springs) {
                    const dx = spring.b.x - spring.a.x
                    const dz = spring.b.z - spring.a.z
                    const distance = Math.max(0.5, Math.hypot(dx, dz))
                    const rest = spring.a.r + spring.b.r + 6
                    const strength = 0.02 + 0.1 * (spring.weight / maxWeight)
                    const force = (distance - rest) * strength
                    spring.a.vx += (dx / distance) * force
                    spring.a.vz += (dz / distance) * force
                    spring.b.vx -= (dx / distance) * force
                    spring.b.vz -= (dz / distance) * force
                }
                for (const node of nodes) {
                    // a weak pull to the middle keeps loners from flying off
                    node.vx -= node.x * 0.004
                    node.vz -= node.z * 0.004
                    node.x += Math.max(-8, Math.min(8, node.vx)) * cooling
                    node.z += Math.max(-8, Math.min(8, node.vz)) * cooling
                    node.vx *= 0.5
                    node.vz *= 0.5
                }
            }
            for (const node of nodes) {
                positions.set(node.id, new THREE.Vector3(node.x, neighbors.some((neighbor) => neighbor.id === node.id) ? -2 : 0, node.z))
            }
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
        this.flowTubes = []
        this.positions = positions
        this.sizes = sizes
        for (const group of groups) {
            const center = positions.get(group.id)
            const size = sizes.get(group.id)
            const isOther = group.id === "__other__"
            // code-space look: a thick slab with dark sides, a glass room on it, small solid pieces inside
            const slabHeight = 1.6
            const roomHeight = Math.min(size * 0.55, 6 + Math.sqrt(group.files.length) * 1.4)
            const slab = new THREE.Mesh(roundedSlab(size, slabHeight, size * 0.06), [
                new THREE.MeshStandardMaterial({ color: dark ? "#2c3a48" : "#e4ebf1", roughness: 0.85 }),
                new THREE.MeshStandardMaterial({ color: dark ? "#151c24" : "#7d8d9b", roughness: 0.9 }),
            ])
            slab.position.copy(center)
            world.add(world.pickable(slab, { type: "group", id: group.id, group }))
            const glass = new THREE.Mesh(new THREE.BoxGeometry(size * 0.86, roomHeight, size * 0.86).translate(0, slabHeight + roomHeight / 2, 0), new THREE.MeshPhysicalMaterial({
                color: isOther ? (dark ? "#9aa5b1" : "#cfd6dc") : (dark ? "#a9c7e6" : "#dbe8f4"), transparent: true, opacity: dark ? 0.12 : 0.28,
                roughness: 0.15, metalness: 0, clearcoat: 1, depthWrite: false, side: THREE.DoubleSide,
            }))
            glass.position.copy(center)
            world.add(world.pickable(glass, { type: "group", id: group.id, group }))
            const rim = new THREE.LineSegments(new THREE.EdgesGeometry(glass.geometry), new THREE.LineBasicMaterial({ color: dark ? "#c2d8e5" : "#8aa0b2", transparent: true, opacity: dark ? 0.55 : 0.8 }))
            rim.position.copy(center)
            world.add(rim)
            this.groupObjects.set(group.id, { group, objects: [glass] })
            // changed files: solid pieces inside the room (green added, amber modified, red deleted), height = lines changed
            const files = group.files.slice(0, 120)
            const columns = Math.ceil(Math.sqrt(files.length))
            const cell = (size * 0.74) / Math.max(columns, 1)
            // sort so similar shapes sit together: complex towers at the back, tests at the front
            const order = ["module", "complex", "simple", "utils", "constants", "config", "other", "test"]
            const sortedFiles = [...files].sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category))
            sortedFiles.forEach((file, index) => {
                const column = index % columns
                const row = Math.floor(index / columns)
                const height = Math.min(roomHeight * 0.85, 0.8 + Math.sqrt(file.additions + file.deletions + 1) * 0.3)
                const color = file.status === "added" ? css("--added") : file.status === "deleted" ? css("--deleted") : css("--modified")
                const isModule = file.category === "module"
                const shape = piece(file.category ?? "other", { size: cell * (isModule ? 1.1 : 0.85), height: isModule ? Math.max(height, cell * 0.9) : height, color, dark, inputs: file.inputs, outputs: file.outputs })
                shape.position.set(center.x - size * 0.37 + cell * (column + 0.5), slabHeight, center.z - size * 0.37 + cell * (row + 0.5))
                world.add(world.pickable(shape, { type: "file", id: file.path, group: group.id }))
                this.groupObjects.get(group.id).objects.push(shape)
                this.fileObjects.set(file.path, { building: shape, group: group.id, file, height })
            })
            const title = isOther ? `other changes (${group.folders.length} folders)` : group.name
            const subtitle = `${group.kind} · ${plural(group.files.length, "file")} · <span style="color:var(--added)">+${fmtCount(group.additions)}</span> <span style="color:var(--deleted)">−${fmtCount(group.deletions)}</span>`
            world.label(`<div class="group-pill"><div class="group-title">${title}</div><div class="group-sub">${subtitle}</div></div>`, center.clone().add(new THREE.Vector3(0, 2, size * 0.5 + 1)), "group-label", true)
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
            // arcs leave from the slab edge
            const center = positions.get(id)
            const size = sizes.get(id)
            const direction = toward.clone().sub(center).setY(0).normalize()
            return center.clone().add(direction.multiplyScalar(size * 0.5)).setY(2)
        }
        // one arc per direction between two parts, streams and imports merged; labels appear only when a part is tapped
        const directions = new Map()
        const directionFor = (from, to) => {
            const key = `${from}|${to}`
            if (!directions.has(key)) {
                directions.set(key, { from, to, topics: [], imports: 0 })
            }
            return directions.get(key)
        }
        if (app.layers.topics) {
            data.topics.forEach((topic) => directionFor(topic.from, topic.to).topics.push(topic))
        }
        if (app.layers.imports) {
            data.imports.forEach((edge) => {
                directionFor(edge.from, edge.to).imports += edge.count
            })
            data.neighborEdges.forEach((edge) => positions.has(edge.to) && (directionFor(edge.from, edge.to).imports += edge.count))
        }
        this.directions = [...directions.values()]
        for (const direction of this.directions) {
            if (!positions.has(direction.from) || !positions.has(direction.to)) {
                continue
            }
            const reverse = directions.has(`${direction.to}|${direction.from}`)
            const from = edgePoint(direction.from, positions.get(direction.to))
            const to = edgePoint(direction.to, positions.get(direction.from))
            const side = new THREE.Vector3().subVectors(to, from).cross(new THREE.Vector3(0, 1, 0)).normalize().multiplyScalar(reverse ? 4 : 0)
            const height = 6 + from.distanceTo(to) * 0.18
            const curve = new THREE.CubicBezierCurve3(from, from.clone().add(side).setY(height), to.clone().add(side).setY(height), to)
            const isNeighbor = direction.to.startsWith("ext:")
            const hasStreams = direction.topics.length > 0
            const weight = direction.topics.length * 2 + Math.sqrt(direction.imports)
            const color = hasStreams ? "#50ce68" : isNeighbor ? (dark ? "#4a5664" : "#b8c2cc") : "#7aa7d9"
            const tube = flowTube(world, curve, color, { radius: Math.min(1.1, 0.25 + Math.sqrt(weight) * 0.16), speed: hasStreams ? 7 : 0, dash: hasStreams ? 4 : 1e6, opacity: hasStreams ? 0.35 : 0.45 })
            this.flowTubes.push({ tube, from: direction.from, to: direction.to })
            direction.labelAt = curve.getPoint(0.5).add(side.clone().normalize().multiplyScalar(reverse ? 6 : 0)).add(new THREE.Vector3(0, 2, 0))
        }
        world.batch(lines)
        // a faint grid floor under everything, like code-space
        const extent = box.getSize(new THREE.Vector3()).length() * 1.4
        const grid = new THREE.GridHelper(extent, Math.round(extent / 6), dark ? 0x1f2a35 : 0xd3dbe2, dark ? 0x161e27 : 0xe3e9ee)
        grid.position.set(box.getCenter(new THREE.Vector3()).x, -0.05, box.getCenter(new THREE.Vector3()).z)
        world.add(grid)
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
        document.querySelector("#scene-description").textContent = `${plural(total, "changed file")} in ${plural(groups.length, "part")}, placed by how much they talk to each other. Green moving arcs carry streams, blue arcs are imports. Tap a part to see what each arc carries.`
        legend([["--added", "added file"], ["--modified", "modified file"], ["#7aa7d9", "imports between parts"], ["#50ce68", "streams between parts"]])
        document.querySelector("#legend").insertAdjacentHTML("beforeend", `<div style="margin-top:4px;color:var(--muted)">machine with dishes/masts = module · tower = complex class · crate = simple class · tray = util functions · tank = constants · dome = tests · prism = config</div>`)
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
                const value = !groupId || id === groupId ? 1 : 0.18
                if (object.userData.setOpacity) {
                    object.userData.setOpacity(value)
                } else {
                    object.userData.baseOpacity ??= object.material.opacity
                    object.material.transparent = true
                    object.material.opacity = object.userData.baseOpacity * value
                }
            }
        }

        for (const entry of this.flowTubes ?? []) {
            entry.tube.userData.setStrength(!groupId || entry.from === groupId || entry.to === groupId ? 1 : 0.12)
        }
        if (!groupId) {
            if (this.overviewBox) {
                world.frame(this.overviewBox, { direction: new THREE.Vector3(0, 1.3, 0.8), padding: 1.05 })
            }
            return
        }
        const nameOf = (id) => this.data.groups.find((group) => group.id === id)?.name ?? id.replace(/^ext:/, "")
        for (const direction of this.directions ?? []) {
            if ((direction.from !== groupId && direction.to !== groupId) || !direction.labelAt) {
                continue
            }
            const streams = direction.topics.slice(0, 5).map((topic) => `${topic.name} <span style="opacity:.6">${topic.type}</span>`).join("<br>") + (direction.topics.length > 5 ? `<br>+${direction.topics.length - 5} more` : "")
            const imports = direction.imports ? `<span class="pill-head">${direction.imports} import${direction.imports === 1 ? "" : "s"}</span>` : ""
            const html = `<span class="pill-head">${nameOf(direction.from)} → ${nameOf(direction.to)}</span>${streams ? `<br>${streams}` : ""}${imports ? `<br>${imports}` : ""}`
            this.focusLabels.push(world.label(`<span class="edge-pill topic">${html}</span>`, direction.labelAt, "edge-label", true))
        }
        const center = this.positions.get(groupId)
        const size = this.sizes.get(groupId)
        // file names on the focused part (the biggest changes first)
        const files = [...this.fileObjects.values()].filter((entry) => entry.group === groupId)
        const ranked = [...files].sort((a, b) => (b.file.additions + b.file.deletions) - (a.file.additions + a.file.deletions)).slice(0, 40)
        for (const entry of ranked) {
            const position = entry.building.position.clone().add(new THREE.Vector3(0, (entry.height ?? 1) + 1.4, 0))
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
