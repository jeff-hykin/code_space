// PR overview: one block per part of the change (a Rust crate + its wrapper, a module, ...), sized by lines changed,
// with import counts (blue) and stream topics (green, matched by name like blueprint wiring) between them.
import { THREE, LineBatch, css, flowTube } from "../scene.js"
import { layered } from "../layouts.js"
import { h, fill, api, plural, baseName, folderColor, topicColor, escapeHtml } from "../util.js"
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

/** Text printed on a surface: a flat plane facing +z (rotate it to lay it on a floor/ceiling), `height` world units tall, at most `maxWidth` wide. */
function printedText(text, { height, maxWidth, color, weight = 700 }) {
    const canvas = document.createElement("canvas")
    const context = canvas.getContext("2d")
    const font = `${weight} 96px system-ui, sans-serif`
    context.font = font
    canvas.width = Math.ceil(context.measureText(text).width) + 24
    canvas.height = 128
    context.font = font
    context.fillStyle = color
    context.textBaseline = "middle"
    context.fillText(text, 12, 68)
    const texture = new THREE.CanvasTexture(canvas)
    texture.anisotropy = 8
    texture.colorSpace = THREE.SRGBColorSpace
    const width = Math.min(maxWidth, (height * canvas.width) / canvas.height)
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(width, (width * canvas.height) / canvas.width), new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false }))
    plane.renderOrder = 2
    return plane
}

const fmtCount = (value) => (value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value))

export const overviewView = {
    layers: () => ["imports", "topics"],
    layouts: () => [["flow", "Flow (inputs left, outputs right)"], ["pull", "By pull"]],
    filters: () => ["showUnchanged", "printedLabels"],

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
        const layout = app.layout.overview ?? "flow"
        const groups = data.groups
        const neighbors = app.filters.showUnchanged ? data.neighbors : []
        this.levels = true

        // place groups left → right along the flow of topics and imports (who feeds whom)
        const ids = [...groups.map((group) => group.id), ...(layout === "flow" ? [] : neighbors.map((neighbor) => neighbor.id))]
        const flowEdges = [...data.topics, ...data.imports.map((edge) => ({ from: edge.to, to: edge.from })), ...data.neighborEdges.map((edge) => ({ from: edge.to, to: edge.from }))]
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
        for (const container of data.containers ?? []) {
            for (const a of container.members) {
                for (const b of container.members) {
                    if (a < b) {
                        addPull(a, b, 12)
                    }
                }
            }
        }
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
            // each outermost folder box is one block in the flow, its parts in a small grid inside, so a box never takes in other parts
            const containers = data.containers ?? []
            const outer = containers.filter((container) => !containers.some((other) => other !== container && other.members.length > container.members.length && container.members.every((id) => other.members.includes(id))))
            const blockOf = new Map()
            for (const container of outer) {
                for (const id of container.members) {
                    if (ids.includes(id) && !blockOf.has(id)) {
                        blockOf.set(id, container.id)
                    }
                }
            }
            const blockMembers = new Map()
            for (const id of ids) {
                const block = blockOf.get(id) ?? id
                if (!blockMembers.has(block)) {
                    blockMembers.set(block, [])
                }
                blockMembers.get(block).push(id)
            }
            // a block's parts in a grid: cell = its biggest part plus the gap between parts
            const blockSize = new Map()
            const offsets = new Map()
            for (const [block, members] of blockMembers) {
                const columns = Math.ceil(Math.sqrt(members.length))
                const rows = Math.ceil(members.length / columns)
                const cell = Math.max(...members.map((id) => sizes.get(id))) + (members.length > 1 ? 22 : 0)
                members.forEach((id, index) => offsets.set(id, { x: ((index % columns) - (columns - 1) / 2) * cell, z: (Math.floor(index / columns) - (rows - 1) / 2) * cell }))
                blockSize.set(block, { x: columns * cell, z: rows * cell })
            }
            const blockEdges = flowEdges.map((edge) => ({ from: blockOf.get(edge.from) ?? edge.from, to: blockOf.get(edge.to) ?? edge.to })).filter((edge) => edge.from !== edge.to)
            const blockLayers = layered([...blockMembers.keys()], blockEdges, { maxPerLayer: 4 })
            const byLayer = new Map()
            for (const block of blockMembers.keys()) {
                const place = blockLayers.get(block)
                if (!byLayer.has(place.layer)) {
                    byLayer.set(place.layer, [])
                }
                byLayer.get(place.layer).push(block)
            }
            // long layers wrap into neighboring columns so the picture stays wide, not a long strip going away from the camera
            const columnsOfBlocks = []
            for (const layer of [...byLayer.keys()].sort((a, b) => a - b)) {
                const members = byLayer.get(layer)
                for (let start = 0; start < members.length; start += 2) {
                    columnsOfBlocks.push(members.slice(start, start + 2))
                }
            }
            let x = 0
            for (const blocks of columnsOfBlocks) {
                const widest = Math.max(...blocks.map((block) => blockSize.get(block).x))
                let z = -blocks.reduce((sum, block) => sum + blockSize.get(block).z + 22, 0) / 2
                for (const block of blocks) {
                    const center = { x: x + widest / 2, z: z + blockSize.get(block).z / 2 }
                    for (const id of blockMembers.get(block)) {
                        positions.set(id, new THREE.Vector3(center.x + offsets.get(id).x, 0, center.z + offsets.get(id).z))
                    }
                    z += blockSize.get(block).z + 22
                }
                x += widest + 60
            }
        }

        // group platforms: label, kind, files and +/- lines; changed files stand on them as small buildings
        // in the flow layout, unchanged code floats above the middle of the parts that use it (its height says how core it is)
        if (layout === "flow") {
            const xs = groups.map((group) => positions.get(group.id).x)
            const spanX = Math.max(...xs) - Math.min(...xs)
            neighbors.forEach((neighbor, index) => {
                const users = data.neighborEdges.filter((edge) => edge.to === neighbor.id).map((edge) => positions.get(edge.from)).filter(Boolean)
                const x = users.length ? users.reduce((sum, point) => sum + point.x, 0) / users.length : 0
                positions.set(neighbor.id, new THREE.Vector3(x + (index - (neighbors.length - 1) / 2) * Math.max(14, spanX / 8), 0, Math.min(...groups.map((group) => positions.get(group.id).z)) - 30))
            })
            ids.push(...neighbors.map((neighbor) => neighbor.id))
        }
        // floor level = how much of the repo depends on it: nobody → ground, everybody (core) → top
        const maxDependents = Math.max(1, ...groups.map((group) => group.dependents ?? 0), ...neighbors.map((neighbor) => neighbor.dependents ?? 0))
        const levelOf = (count) => Math.sqrt((count ?? 0) / maxDependents) * Math.max(30, maxSize * 1.2)
        for (const group of groups) {
            positions.get(group.id).y = levelOf(group.dependents)
        }
        for (const neighbor of neighbors) {
            positions.get(neighbor.id).y = levelOf(neighbor.dependents)
        }
        // a thin post down to the ground under anything lifted, so height reads as height
        for (const id of ids) {
            const position = positions.get(id)
            if (position.y > 1) {
                const post = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.25, position.y, 6).translate(0, position.y / 2, 0), new THREE.MeshBasicMaterial({ color: dark ? "#3a4654" : "#b8c2cc", transparent: true, opacity: 0.6 }))
                post.position.set(position.x, 0, position.z)
                world.add(post)
            }
        }
        // containers: a large rounded floor under the parts of one folder, labeled with the folder
        for (const container of data.containers ?? []) {
            const members = container.members.filter((id) => positions.has(id))
            if (members.length < 2) {
                continue
            }
            const area = new THREE.Box3()
            for (const id of members) {
                const center = positions.get(id)
                const half = sizes.get(id) / 2 + 5
                area.expandByPoint(new THREE.Vector3(center.x - half, 0, center.z - half)).expandByPoint(new THREE.Vector3(center.x + half, 0, center.z + half))
            }
            const areaSize = area.getSize(new THREE.Vector3())
            const areaCenter = area.getCenter(new THREE.Vector3())
            // a glass box around the folder's parts: faint floor and walls, crisp edges, so the parts show clearly through it
            const floorY = Math.min(...members.map((id) => positions.get(id).y)) - 0.6
            const topY = Math.max(...members.map((id) => positions.get(id).y + sizes.get(id) * 0.6)) + 3
            const height = topY - floorY
            const floor = new THREE.Mesh(roundedSlab(Math.max(areaSize.x, areaSize.z), 0.3, 6), new THREE.MeshStandardMaterial({ color: dark ? "#1a2734" : "#d9e4ee", transparent: true, opacity: 0.35, depthWrite: false }))
            floor.scale.set(areaSize.x / Math.max(areaSize.x, areaSize.z), 1, areaSize.z / Math.max(areaSize.x, areaSize.z))
            floor.position.set(areaCenter.x, floorY, areaCenter.z)
            world.add(floor)
            const shell = new THREE.BoxGeometry(areaSize.x, height, areaSize.z).translate(areaCenter.x, floorY + height / 2, areaCenter.z)
            // neutral grey, so the box never reads as one of the blue import lines
            world.add(new THREE.Mesh(shell, new THREE.MeshBasicMaterial({ color: dark ? "#d7dde3" : "#52606d", transparent: true, opacity: 0.03, depthWrite: false, side: THREE.DoubleSide })))
            world.add(new THREE.LineSegments(new THREE.EdgesGeometry(shell), new THREE.LineBasicMaterial({ color: dark ? "#d7dde3" : "#52606d", transparent: true, opacity: 0.16 })))
            if (appState.filters.printedLabels) {
                // printed along the front edge of the folder's floor, and on its ceiling
                const floorText = printedText(`${container.name}/`, { height: 7, maxWidth: areaSize.x * 0.5, color: dark ? "#aab4be" : "#52606d", weight: 800 })
                floorText.rotation.x = -Math.PI / 2
                floorText.position.set(area.min.x + floorText.geometry.parameters.width / 2 + 2, floorY + 0.35, area.max.z - 4.5)
                world.add(floorText)
                const ceilingText = floorText.clone()
                ceilingText.material = floorText.material.clone()
                ceilingText.material.opacity = 0.5
                ceilingText.position.y = topY
                world.add(ceilingText)
            } else {
                world.label(`<span class="container-label">${escapeHtml(container.name)}/</span>`, new THREE.Vector3(area.min.x + 3, topY, area.min.z + 3), "tree-file", true)
            }
        }
        const box = new THREE.Box3()
        this.groupObjects = new Map()
        this.fileObjects = new Map()
        this.focusLabels = []
        this.flowTubes = []
        this.groupPills = new Map()
        this.moduleLabels = []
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
            const loose = files.filter((file) => file.category !== "module")
            // modules first: one machine per module (its Python wrapper and Rust struct together), sized by the code it reaches
            const modules = (group.modules ?? []).slice(0, 6)
            const maxModuleLines = Math.max(1, ...groups.flatMap((other) => (other.modules ?? []).map((module) => module.lines)))
            // the room floor is split front to back: machines in a grid at the back, loose files in a grid at the front, no cell shared
            const span = size * 0.74
            const moduleDepth = modules.length ? (loose.length ? span * 0.6 : span) : 0
            const fileDepth = span - moduleDepth
            const gridFor = (count, depth) => {
                const columns = Math.max(1, Math.min(count, Math.ceil(Math.sqrt((count * span) / Math.max(depth, 1e-6)))))
                const rows = Math.max(1, Math.ceil(count / columns))
                return { columns, cell: Math.min(span / columns, depth / rows) }
            }
            const moduleGrid = gridFor(modules.length, moduleDepth)
            modules.forEach((module, index) => {
                const machineSize = Math.min(moduleGrid.cell * 0.95, 3 + Math.sqrt(module.lines / maxModuleLines) * size * 0.45)
                const column = index % moduleGrid.columns
                const row = Math.floor(index / moduleGrid.columns)
                const rowCount = Math.min(moduleGrid.columns, modules.length - row * moduleGrid.columns)
                const machine = piece("module", { size: machineSize, height: machineSize * 0.8, color: folderColor(module.name, dark, 0.5), dark, inputs: module.inputs, outputs: module.outputs })
                machine.position.set(center.x + moduleGrid.cell * (column - (rowCount - 1) / 2), center.y + slabHeight, center.z - span / 2 + moduleGrid.cell * (row + 0.5))
                world.add(world.pickable(machine, { type: "module", id: `${group.id}::${module.name}`, module, group: group.id }))
                this.groupObjects.get(group.id).objects.push(machine)
                const moduleLabel = world.label(`<span class="module-name">${escapeHtml(module.name)}</span>`, machine.position, "planet", true, machine)
                moduleLabel.visible = false
                this.moduleLabels ??= []
                this.moduleLabels.push({ label: moduleLabel, group: group.id })
            })
            const order = ["complex", "simple", "utils", "constants", "config", "other", "test"]
            const sortedFiles = [...files].filter((file) => file.category !== "module").sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category))
            const fileGrid = gridFor(sortedFiles.length, fileDepth)
            const cell = fileGrid.cell
            sortedFiles.forEach((file, index) => {
                const column = index % fileGrid.columns
                const row = Math.floor(index / fileGrid.columns)
                const height = Math.min(roomHeight * 0.85, 0.8 + Math.sqrt(file.additions + file.deletions + 1) * 0.3)
                const color = file.status === "added" ? css("--added") : file.status === "deleted" ? css("--deleted") : css("--modified")
                const isModule = file.category === "module"
                const shape = piece(file.category ?? "other", { size: cell * (isModule ? 1.1 : 0.85), height: isModule ? Math.max(height, cell * 0.9) : height, color, dark, inputs: file.inputs, outputs: file.outputs })
                shape.position.set(center.x - span / 2 + cell * (column + 0.5), center.y + slabHeight, center.z - span / 2 + moduleDepth + cell * (row + 0.5))
                world.add(world.pickable(shape, { type: "file", id: file.path, group: group.id }))
                this.groupObjects.get(group.id).objects.push(shape)
                this.fileObjects.set(file.path, { building: shape, group: group.id, file, height })
            })
            const title = isOther ? `other changes (${group.folders.length} folders)` : group.name
            const subtitle = `${group.kind} · ${plural(group.files.length, "file")} · <span style="color:var(--added)">+${fmtCount(group.additions)}</span> <span style="color:var(--deleted)">−${fmtCount(group.deletions)}</span>`
            // just the name until something is selected; the details show in the peek / panel on tap
            if (appState.filters.printedLabels) {
                // printed on the lid of the glass room, as wide as the lid
                const sign = printedText(title, { height: size * 0.3, maxWidth: size * 0.8, color: dark ? "#e6edf3" : "#1f2933" })
                sign.rotation.x = -Math.PI / 2
                sign.position.set(center.x, center.y + slabHeight + roomHeight + 0.05, center.z)
                world.add(sign)
            } else {
                const pill = world.label(`<div class="group-pill"><div class="group-title">${title}</div><div class="group-sub" hidden>${subtitle}</div></div>`, center, "group-label", true, [slab, glass, ...this.groupObjects.get(group.id).objects])
                this.groupPills ??= new Map()
                this.groupPills.set(group.id, pill)
            }
            box.expandByPoint(center.clone().add(new THREE.Vector3(-size / 2, 0, -size / 2))).expandByPoint(center.clone().add(new THREE.Vector3(size / 2, 20, size / 2)))
        }
        // unchanged code the change leans on most: small grey blocks
        for (const neighbor of neighbors) {
            const center = positions.get(neighbor.id)
            const block = new THREE.Mesh(new THREE.BoxGeometry(8, 3, 8).translate(0, 1.5, 0), new THREE.MeshStandardMaterial({ color: dark ? "#2b3440" : "#d5dbe1", transparent: true, opacity: 0.85 }))
            block.position.copy(center)
            world.add(world.pickable(block, { type: "neighbor", id: neighbor.id, neighbor }))
            if (appState.filters.printedLabels) {
                // printed on the block's top
                const top = printedText(neighbor.name.split("/").pop(), { height: 2.2, maxWidth: 7.4, color: dark ? "#8b98a5" : "#52606d", weight: 600 })
                top.rotation.x = -Math.PI / 2
                top.position.set(center.x, center.y + 3.02, center.z)
                world.add(top)
            } else {
                world.label(`<div class="group-sub">${neighbor.name} (unchanged)</div>`, center, "group-label", true, block)
            }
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
            return center.clone().add(direction.multiplyScalar(size * 0.5)).setY(center.y + 2)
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
        // each part's outputs leave from evenly spaced points on its right side, inputs arrive on its left, sorted by the other end's depth
        const portSlots = new Map()
        for (const direction of this.directions) {
            for (const [key, other] of [[`out:${direction.from}`, direction.to], [`in:${direction.to}`, direction.from]]) {
                if (!portSlots.has(key)) {
                    portSlots.set(key, [])
                }
                portSlots.get(key).push(direction)
            }
        }
        for (const [key, list] of portSlots) {
            const outgoing = key.startsWith("out:")
            list.sort((a, b) => (positions.get(outgoing ? a.to : a.from)?.z ?? 0) - (positions.get(outgoing ? b.to : b.from)?.z ?? 0))
        }
        const slotOffset = (index, count, size) => (count <= 1 ? 0 : ((index / (count - 1)) - 0.5) * size * 0.7)
        // streams (transport) arc over the top of the boxes; imports run underneath them
        for (const direction of this.directions) {
            if (!positions.has(direction.from) || !positions.has(direction.to)) {
                continue
            }
            const isNeighbor = direction.to.startsWith("ext:")
            const lanes = []
            if (direction.topics.length) {
                lanes.push("stream")
            }
            if (direction.imports) {
                lanes.push("import")
            }
            for (const lane of lanes) {
                const above = lane === "stream"
                let curve
                const fromCenter = positions.get(direction.from)
                const toCenter = positions.get(direction.to)
                if (isNeighbor) {
                    const from = fromCenter.clone().setY(fromCenter.y + 3)
                    const to = toCenter.clone()
                    curve = new THREE.QuadraticBezierCurve3(from, new THREE.Vector3(from.x, to.y, from.z), to)
                } else if (layout === "flow") {
                    const outs = portSlots.get(`out:${direction.from}`) ?? []
                    const ins = portSlots.get(`in:${direction.to}`) ?? []
                    const fromZ = fromCenter.z + slotOffset(outs.indexOf(direction), outs.length, sizes.get(direction.from))
                    const toZ = toCenter.z + slotOffset(ins.indexOf(direction), ins.length, sizes.get(direction.to))
                    // streams leave near the top of the room, imports from under the slab
                    const fromY = above ? fromCenter.y + 4 : fromCenter.y - 0.6
                    const toY = above ? toCenter.y + 4 : toCenter.y - 0.6
                    const from = new THREE.Vector3(fromCenter.x + sizes.get(direction.from) / 2, fromY, fromZ)
                    const to = new THREE.Vector3(toCenter.x - sizes.get(direction.to) / 2 - 0.2, toY, toZ)
                    const bend = above ? 1 : -1
                    if (to.x > from.x + 4) {
                        const half = Math.max((to.x - from.x) / 2, 8)
                        const dip = bend * (3 + (to.x - from.x) * 0.04)
                        curve = new THREE.CubicBezierCurve3(from, from.clone().add(new THREE.Vector3(half, dip, 0)), to.clone().add(new THREE.Vector3(-half, dip, 0)), to)
                    } else {
                        const lift = bend * (10 + Math.abs(to.x - from.x) * 0.08)
                        curve = new THREE.CubicBezierCurve3(from, from.clone().add(new THREE.Vector3(18, lift, 0)), to.clone().add(new THREE.Vector3(-18, lift, 0)), to)
                    }
                } else {
                    const from = edgePoint(direction.from, toCenter).setY(above ? fromCenter.y + 4 : fromCenter.y - 0.6)
                    const to = edgePoint(direction.to, fromCenter).setY(above ? toCenter.y + 4 : toCenter.y - 0.6)
                    const offset = (above ? 1 : -1) * (6 + from.distanceTo(to) * 0.15)
                    curve = new THREE.CubicBezierCurve3(from, from.clone().setY(from.y + offset), to.clone().setY(to.y + offset), to)
                }
                const weight = above ? direction.topics.length * 2 : Math.sqrt(direction.imports)
                const color = above ? "#50ce68" : isNeighbor ? (dark ? "#4a5664" : "#b8c2cc") : "#7aa7d9"
                const tube = flowTube(world, curve, color, isNeighbor ? { radius: 0.12, speed: 0, dash: 1e6, opacity: 0.18, arrow: false } : { radius: Math.min(0.7, 0.22 + Math.sqrt(weight) * 0.1), speed: above ? 7 : 0, dash: above ? 4 : 1e6, opacity: above ? 0.4 : 0.5 })
                this.flowTubes.push({ tube, from: direction.from, to: direction.to })
                if (above || !direction.topics.length) {
                    direction.labelAt = curve.getPoint(0.5).add(new THREE.Vector3(0, 2.5, 0))
                }
            }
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
            if (info.type === "module") {
                showTooltip(event, info.module.name, `module · ${info.module.inputs} inputs · ${info.module.outputs} outputs · ~${info.module.lines} lines incl. helpers`)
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
        // tap: light up this part's connections, camera stays put. double tap: zoom in (a file: open it)
        world.on("click", (info) => select(info))
        world.on("dblclick", (info) => {
            if (info.type === "file" && this.zoomedGroup === this.fileObjects.get(info.id)?.group) {
                navigate({ view: "file", path: info.id })
                return
            }
            this.zoomTo(app, info)
        })

        const total = groups.reduce((sum, group) => sum + group.files.length, 0)
        document.querySelector("#scene-title").textContent = data.title
        document.querySelector("#scene-description").textContent = `${plural(total, "changed file")} in ${plural(groups.length, "part")}, raised by how much of the repo depends on them (nobody → ground, core → top). Green moving arcs carry streams, blue arcs are imports. Tap a part to see what each arc carries.`
        legend([["--added", "added file"], ["--modified", "modified file"], ["#7aa7d9", "imports between parts"], ["#50ce68", "streams between parts"]])
        document.querySelector("#legend").insertAdjacentHTML("beforeend", `<div style="margin-top:4px;color:var(--muted)">machine with dishes/masts = module · tower = complex class · crate = simple class · tray = util functions · tank = constants · dome = tests · prism = config</div>`)
        this.sourceList(app, document.querySelector("#files"))
        if (!keepCamera) {
            for (const id of ids) {
                box.expandByPoint(positions.get(id).clone().add(new THREE.Vector3(0, 8, 0)))
            }
            world.frame(box, { direction: new THREE.Vector3(0.12, 0.55, 1), padding: 1.18 })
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
        const groupId = info?.type === "group" ? info.id : info?.type === "file" || info?.type === "module" ? (this.fileObjects?.get(info.id)?.group ?? info.group) : null
        for (const [id, pill] of this.groupPills ?? []) {
            const sub = pill.element.querySelector(".group-sub")
            if (sub) {
                sub.hidden = id !== groupId
            }
            // quiet text until tapped; the tapped part gets the full pill, the others fade further
            pill.element.querySelector(".group-pill")?.classList.toggle("selected", id === groupId)
            pill.element.classList.toggle("dimmed", Boolean(groupId) && id !== groupId)
        }
        for (const entry of this.moduleLabels ?? []) {
            entry.label.visible = entry.group === groupId
        }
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
            // tapping empty space after a zoom goes back to the whole picture
            if (this.zoomedGroup && this.overviewBox) {
                world.frame(this.overviewBox, { direction: new THREE.Vector3(0.12, 0.55, 1), padding: 1.18 })
            }
            this.zoomedGroup = null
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
        // file names on the focused part (the biggest changes first)
        const files = [...this.fileObjects.values()].filter((entry) => entry.group === groupId)
        const ranked = [...files].sort((a, b) => (b.file.additions + b.file.deletions) - (a.file.additions + a.file.deletions)).slice(0, 10)
        for (const entry of ranked) {
            const position = entry.building.position.clone().add(new THREE.Vector3(0, (entry.height ?? 1) + 1.4, 0))
            this.focusLabels.push(world.label(baseName(entry.file.path), position, "tree-file", false, entry.building))
        }
    },

    /** Double tap: fly into a part (or closer to a file). */
    zoomTo(app, info) {
        const groupId = info?.type === "group" ? info.id : this.fileObjects?.get(info?.id)?.group ?? info?.group
        if (!groupId || !this.positions?.has(groupId)) {
            return
        }
        this.zoomedGroup = groupId
        const center = this.positions.get(groupId)
        const size = this.sizes.get(groupId)
        if (info.type === "file") {
            const building = this.fileObjects.get(info.id).building
            app.world.frame(new THREE.Box3().setFromCenterAndSize(building.position.clone(), new THREE.Vector3(size * 0.45, 8, size * 0.45)), { direction: new THREE.Vector3(0, 1.4, 0.9) })
        } else {
            app.world.frame(new THREE.Box3().setFromCenterAndSize(center.clone().setY(center.y + size * 0.4), new THREE.Vector3(size * 1.9, size, size * 1.9)), { direction: new THREE.Vector3(0.2, 0.9, 1) })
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
