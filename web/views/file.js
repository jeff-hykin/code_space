// Inside one file: classes are platforms, functions are buildings (height = lines), loops are rings around them,
// constants are tanks, env vars float as beacons, calls arc between buildings, other files are gates at the edge.
import { THREE, LineBatch, arc, css, flowTube } from "../scene.js"
import { layered } from "../layouts.js"
import { heat, baseName, plural, touches, folderColor, escapeHtml } from "../util.js"
import { fileDetail, select, navigate, showTooltip, app as appState } from "../app.js"
import { legend } from "./universe.js"
import { piece, room, CATEGORY_LABELS } from "../shapes.js"
import { stronglyConnectedLocal } from "./calltree.js"

const CALLABLE = new Set(["function", "method"])

export const fileView = {
    layers: () => ["calls", "structure", "consts", "env", "imports"],
    layouts: () => [["rooms", "Rooms (by class)"], ["calltree", "Call tree"]],
    filters: () => ["complexity"],

    async render(app, route, { keepCamera }) {
        const world = app.world
        const dark = world.dark
        const path = route.path
        const node = app.filesByPath.get(path)
        const detail = await fileDetail(path)
        if (detail.error && !detail.symbols) {
            throw new Error(detail.error)
        }
        const layout = app.layout.file ?? "rooms"
        const symbols = (detail.symbols ?? []).filter((symbol) => symbol.kind !== "impl")
        const callables = symbols.filter((symbol) => CALLABLE.has(symbol.kind))
        const containers = symbols.filter((symbol) => ["class", "struct", "enum", "trait"].includes(symbol.kind))
        const positions = new Map()
        const items = []

        // groups: one platform per class/struct (methods inside), one for module-level functions
        const groups = []
        for (const container of containers) {
            groups.push({ id: `${path}::${container.qualname}`, symbol: container, members: callables.filter((symbol) => symbol.parent === container.qualname) })
        }
        const loose = callables.filter((symbol) => !symbol.parent || !containers.some((container) => container.qualname === symbol.parent))
        if (loose.length) {
            groups.unshift({ id: `${path}::<module>`, symbol: null, members: loose })
        }

        const changedLines = node?.changedLines ?? []
        const colorOf = (symbol) => {
            if (app.filters.complexity) {
                return heat(Math.min(1, (symbol.complexity ?? 1) / 20))
            }
            if (touches(changedLines, symbol.line, symbol.endLine ?? symbol.line)) {
                return node?.changed === "added" ? css("--added") : css("--modified")
            }
            return heat(Math.min(1, ((symbol.complexity ?? 1) - 1) / 25) * 0.6)
        }
        const sizeOf = (symbol) => {
            const lines = (symbol.endLine ?? symbol.line) - symbol.line + 1
            return { w: 3.2 + Math.min(4, (symbol.complexity ?? 1) * 0.25), h: 1.5 + Math.sqrt(lines) * 1.4 }
        }

        let bounds = new THREE.Box3()
        if (layout === "rooms") {
            // platforms in rows, members in a grid on each
            let cursorX = 0
            let cursorZ = 0
            let rowDepth = 0
            const rowWidth = Math.max(60, Math.sqrt(callables.length) * 16)
            for (const group of groups) {
                const columns = Math.max(1, Math.ceil(Math.sqrt(group.members.length * 1.4)))
                const rows = Math.max(1, Math.ceil(group.members.length / columns))
                const cell = 9
                const width = columns * cell + 6
                const depth = rows * cell + 8
                if (cursorX + width > rowWidth && cursorX > 0) {
                    cursorX = 0
                    cursorZ += rowDepth + 8
                    rowDepth = 0
                }
                const platform = new THREE.Mesh(new THREE.BoxGeometry(width, 0.8, depth).translate(0, 0.4, 0), new THREE.MeshStandardMaterial({ color: group.symbol ? (dark ? "#223142" : "#d7e2ec") : (dark ? "#1b2530" : "#e4e9ee"), roughness: 0.9 }))
                platform.position.set(cursorX + width / 2, 0, cursorZ + depth / 2)
                world.add(world.pickable(platform, group.symbol ? { type: "symbol", id: group.id, symbol: group.symbol } : { type: "file", id: path }))
                world.label(group.symbol ? `${group.symbol.kind} ${group.symbol.name}` : "module functions", new THREE.Vector3(cursorX + width / 2, 1.4, cursorZ + 2.4), "folder big")
                positions.set(group.id, new THREE.Vector3(cursorX + width / 2, 1, cursorZ + depth / 2))
                group.members.forEach((symbol, index) => {
                    const column = index % columns
                    const row = Math.floor(index / columns)
                    const size = sizeOf(symbol)
                    items.push({ symbol, x: cursorX + 3 + column * cell + cell / 2, z: cursorZ + 6 + row * cell + cell / 2, y: 0.8, ...size })
                })
                bounds.expandByPoint(new THREE.Vector3(cursorX, 0, cursorZ)).expandByPoint(new THREE.Vector3(cursorX + width, 10, cursorZ + depth))
                cursorX += width + 8
                rowDepth = Math.max(rowDepth, depth)
            }
        } else {
            // call tree inside the file: callers at the top, callees below, recursion as red back arcs
            const ids = callables.map((symbol) => symbol.qualname)
            const edges = []
            for (const symbol of callables) {
                for (const call of detail.calls?.[symbol.qualname] ?? []) {
                    const [targetPath, targetName] = (call.target ?? "").split("::")
                    if (targetPath === path && ids.includes(targetName)) {
                        edges.push({ from: symbol.qualname, to: targetName })
                    }
                }
            }
            markBack(ids, edges)
            const layers = layered(ids, edges, { maxPerLayer: 14 })
            for (const symbol of callables) {
                const place = layers.get(symbol.qualname)
                const size = sizeOf(symbol)
                items.push({ symbol, x: (place.index - place.count / 2) * 11, z: place.row * 10, y: -place.layer * 18, ...size })
            }
        }

        // buildings, rings for loops (structure layer)
        const geometry = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0)
        const ring = new THREE.TorusGeometry(1, 0.09, 6, 28).rotateX(Math.PI / 2)
        for (const item of items) {
            const { symbol } = item
            const material = new THREE.MeshStandardMaterial({ color: colorOf(symbol), roughness: 0.6 })
            const mesh = new THREE.Mesh(geometry, material)
            mesh.position.set(item.x, item.y, item.z)
            mesh.scale.set(item.w, item.h, item.w)
            const id = `${path}::${symbol.qualname}`
            world.add(world.pickable(mesh, { type: "symbol", id, symbol }))
            positions.set(id, new THREE.Vector3(item.x, item.y + item.h, item.z))
            bounds.expandByPoint(new THREE.Vector3(item.x - item.w, item.y, item.z - item.w)).expandByPoint(new THREE.Vector3(item.x + item.w, item.y + item.h, item.z + item.w))
            world.label(symbol.name, new THREE.Vector3(item.x, item.y + item.h + 1.2, item.z))
            if (app.layers.structure) {
                const loops = []
                const walk = (blocks, depth) => {
                    for (const block of blocks ?? []) {
                        if (["for", "while", "loop"].includes(block.kind)) {
                            loops.push({ block, depth })
                        }
                        walk(block.children, depth + 1)
                    }
                }
                walk(symbol.blocks, 0)
                loops.slice(0, 6).forEach(({ depth }, index) => {
                    const loop = new THREE.Mesh(ring, new THREE.MeshBasicMaterial({ color: dark ? "#50ce68" : "#1f9d55" }))
                    loop.position.set(item.x, item.y + item.h * (0.25 + 0.6 * (index / Math.max(loops.length, 1))), item.z)
                    loop.scale.setScalar(item.w * (0.85 + depth * 0.2))
                    world.add(loop)
                })
                if (symbol.isAsync) {
                    const halo = new THREE.Mesh(new THREE.TorusGeometry(1, 0.05, 6, 28).rotateX(Math.PI / 2), new THREE.MeshBasicMaterial({ color: "#83bbf4" }))
                    halo.position.set(item.x, item.y + item.h + 0.3, item.z)
                    halo.scale.setScalar(item.w * 0.6)
                    world.add(halo)
                }
            }
        }
        if (bounds.isEmpty()) {
            bounds = new THREE.Box3(new THREE.Vector3(-20, 0, -20), new THREE.Vector3(20, 10, 20))
        }
        const size = bounds.getSize(new THREE.Vector3())
        const center = bounds.getCenter(new THREE.Vector3())

        // structure: class → method lines
        const structureLines = new LineBatch()
        if (app.layers.structure && layout === "calltree") {
            for (const symbol of callables) {
                if (symbol.parent) {
                    const from = positions.get(`${path}::${symbol.parent}`)
                    const to = positions.get(`${path}::${symbol.qualname}`)
                    if (from && to) {
                        structureLines.add([from, to], "#93a1b0", 0.3)
                    }
                }
            }
            world.batch(structureLines, false)
        }

        // calls: arcs inside the file, gates for other files
        const callLines = new LineBatch()
        const callRefs = []
        const gates = new Map()
        const gateFor = (targetPath, side) => {
            const key = `${side}:${targetPath}`
            if (!gates.has(key)) {
                gates.set(key, { path: targetPath, side, index: [...gates.values()].filter((gate) => gate.side === side).length })
            }
            return gates.get(key)
        }
        const pending = []
        if (app.layers.calls) {
            for (const symbol of callables) {
                const fromId = `${path}::${symbol.qualname}`
                for (const call of detail.calls?.[symbol.qualname] ?? []) {
                    if (!call.target) {
                        continue
                    }
                    const [targetPath] = call.target.split("::")
                    if (targetPath === path) {
                        pending.push({ from: fromId, to: call.target, kind: "internal", confidence: call.confidence })
                    } else {
                        pending.push({ from: fromId, to: gateFor(targetPath, "out"), kind: "out", target: call.target })
                    }
                }
            }
            for (const caller of detail.callers ?? []) {
                pending.push({ from: gateFor(caller.from.split("::")[0], "in"), to: caller.to, kind: "in", source: caller.from })
            }
        }
        // imports: gates for imported files (only the ones calls don't already show)
        if (app.layers.imports) {
            for (const edge of app.model.edges.filter((candidate) => candidate.from === path)) {
                gateFor(edge.to, "out")
            }
        }
        // place gates on the far edge (outgoing) and the near-left edge (incoming)
        const gateMeshes = new Map()
        const outGates = [...gates.values()].filter((gate) => gate.side === "out").slice(0, 40)
        const inGates = [...gates.values()].filter((gate) => gate.side === "in").slice(0, 30)
        // short unique names: add parent folders only when two files share a name (vis.py → m20/vis.py)
        const shortNames = (paths) => {
            const names = new Map()
            for (const gatePath of paths) {
                let depth = 1
                const parts = gatePath.split("/")
                while (depth < parts.length && paths.some((other) => other !== gatePath && other.split("/").slice(-depth).join("/") === parts.slice(-depth).join("/"))) {
                    depth += 1
                }
                names.set(gatePath, parts.slice(-depth).join("/"))
            }
            return names
        }
        const nameOfGate = shortNames([...new Set([...gates.values()].map((gate) => gate.path))])
        // imported/called files: one row per kind (constants, utils, simple classes, complex classes, ...), each a shape
        const categoryOf = new Map((detail.importsDetail ?? []).map((item) => [item.path, item.category]))
        const rows = ["complex", "simple", "utils", "constants", "other"]
        const byRow = new Map(rows.map((row) => [row, []]))
        for (const gate of outGates) {
            const category = categoryOf.get(gate.path) ?? "other"
            byRow.get(rows.includes(category) ? category : "other").push(gate)
        }
        let rowIndex = 0
        for (const row of rows) {
            const members = byRow.get(row)
            if (!members.length) {
                continue
            }
            const z = bounds.min.z - 20 - rowIndex * 16
            const y = layout === "calltree" ? bounds.min.y - 10 : 0
            world.label(`<span class="row-head">${CATEGORY_LABELS[row]}</span>`, new THREE.Vector3(bounds.min.x - 14, y + 1, z), "tree-file", true)
            members.forEach((gate, index) => {
                const x = bounds.min.x + index * 13
                const shape = piece(row, { size: 4, height: 3.5, color: folderColor(gate.path, dark, 0.45), dark })
                shape.position.set(x, y, z)
                world.add(world.pickable(shape, { type: "file", id: gate.path, gate: true }))
                // constants show the names actually imported (MAX_SPEED, ...); the file name is one tap away
                const imported = (detail.importsDetail ?? []).find((item) => item.path === gate.path)?.names ?? []
                if (row === "constants" && imported.length) {
                    const names = imported.slice(0, 4).map((name) => escapeHtml(name.split(" as ").pop())).join("<br>") + (imported.length > 4 ? `<br>+${imported.length - 4} more` : "")
                    world.label(`<span class="const-names">${names}</span>`, new THREE.Vector3(x, y + 6, z), "planet", true)
                } else {
                    world.label(nameOfGate.get(gate.path), new THREE.Vector3(x, y + 6, z), "planet")
                }
                gateMeshes.set(gate, new THREE.Vector3(x, y + 3, z))
            })
            rowIndex += 1
        }
        // callers (files that call into this one) come in from the left as arches
        inGates.forEach((gate, index) => {
            const t = inGates.length === 1 ? 0.5 : index / (inGates.length - 1)
            const position = new THREE.Vector3(bounds.min.x - 24, layout === "calltree" ? bounds.max.y + 10 : 0, bounds.min.z + t * size.z)
            const arch = new THREE.Mesh(new THREE.TorusGeometry(2.2, 0.45, 8, 16, Math.PI), new THREE.MeshStandardMaterial({ color: folderColor(gate.path, dark) }))
            arch.position.copy(position)
            arch.rotation.y = Math.PI / 2
            world.add(world.pickable(arch, { type: "file", id: gate.path, gate: true }))
            world.label(nameOfGate.get(gate.path), position.clone().add(new THREE.Vector3(0, 3.6, 0)), "planet")
            gateMeshes.set(gate, position.clone().add(new THREE.Vector3(0, 2.2, 0)))
        })
        for (const item of pending) {
            const from = typeof item.from === "string" ? positions.get(item.from) : gateMeshes.get(item.from)
            const to = typeof item.to === "string" ? positions.get(item.to) : gateMeshes.get(item.to)
            if (!from || !to) {
                continue
            }
            const isBack = item.kind === "internal" && item.from === item.to
            const points = isBack ? selfLoop(from) : arc(from, to, item.kind === "internal" ? 0.4 : 0.15, 22, 3)
            const color = isBack ? css("--danger") : item.kind === "internal" ? "#e8ad76" : item.kind === "in" ? "#83bbf4" : "#c9b37e"
            const index = callLines.add(points, color, 0)
            // thick tubes with moving dashes and an arrowhead, so calls read on a phone
            const tube = flowTube(world, new THREE.CatmullRomCurve3(points), color, { radius: item.kind === "internal" ? 0.6 : 0.4, speed: 6, dash: 4, opacity: item.kind === "internal" ? 0.5 : 0.3 })
            callRefs[index] = { ...item, baseAlpha: 0, tube }
        }
        // recursion between functions (A → B → A): mark the edges in cycles red
        const cycleSets = stronglyConnectedLocal(pending.filter((item) => item.kind === "internal").map((item) => ({ from: item.from, to: item.to })))
        callLines.curves.forEach((curve, index) => {
            const ref = callRefs[index]
            if (ref?.kind === "internal" && cycleSets.some((set) => set.has(ref.from) && set.has(ref.to))) {
                curve.color = new THREE.Color(css("--danger"))
                ref.recursive = true
                ref.tube?.traverse((node) => {
                    if (node.material?.color) {
                        node.material.color.set(css("--danger"))
                    }
                    if (node.material?.uniforms?.color) {
                        node.material.uniforms.color.value.set(css("--danger"))
                    }
                })
            }
        })
        if (callLines.curves.length) {
            recolor(callLines, (curve) => curve.color)
            world.batch(callLines)
        }

        // constants: tanks in a yard at the front, lines to the functions that use them
        const constLines = new LineBatch()
        if (app.layers.consts && detail.consts?.length) {
            const tank = new THREE.CylinderGeometry(1, 1, 1, 18).translate(0, 0.5, 0)
            detail.consts.slice(0, 60).forEach((constant, index) => {
                const position = new THREE.Vector3(bounds.min.x + (index % 20) * 4.2, 0, bounds.max.z + 10 + Math.floor(index / 20) * 5)
                const mesh = new THREE.Mesh(tank, new THREE.MeshStandardMaterial({ color: css("--const"), roughness: 0.4 }))
                mesh.position.copy(position)
                mesh.scale.set(1.1, 2 + Math.min(4, constant.usedBy.length), 1.1)
                world.add(world.pickable(mesh, { type: "const", id: `${path}::${constant.name}`, constant }))
                if (index < 24) {
                    world.label(constant.name, position.clone().add(new THREE.Vector3(0, mesh.scale.y + 1.2, 0)), "planet")
                }
                for (const user of constant.usedBy) {
                    const to = positions.get(`${path}::${user}`)
                    if (to) {
                        constLines.add(arc(position.clone().add(new THREE.Vector3(0, mesh.scale.y, 0)), to, 0.2, 14), css("--const"), 0.45)
                    }
                }
            })
            world.batch(constLines)
        }

        // env vars + key files: beacons on the right, lines to their readers
        const envLines = new LineBatch()
        if (app.layers.env) {
            const reads = [...(detail.env ?? []).map((env) => ({ ...env, kind: "env" })), ...(detail.files ?? []).map((file) => ({ ...file, name: file.path, kind: "keyfile" }))]
            const grouped = new Map()
            for (const read of reads) {
                if (!grouped.has(read.name)) {
                    grouped.set(read.name, { name: read.name, kind: read.kind, readers: [] })
                }
                grouped.get(read.name).readers.push(read)
            }
            ;[...grouped.values()].slice(0, 30).forEach((item, index) => {
                const position = new THREE.Vector3(bounds.max.x + 18, 8 + (index % 2) * 3, bounds.min.z + index * 5)
                const color = item.kind === "env" ? css("--env") : css("--keyfile")
                const mesh = new THREE.Mesh(item.kind === "env" ? new THREE.OctahedronGeometry(1.3) : new THREE.BoxGeometry(1.6, 2, 0.4), new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.35 }))
                mesh.position.copy(position)
                world.add(world.pickable(mesh, { type: item.kind === "env" ? "envlocal" : "keyfilelocal", id: item.name, item }))
                world.label(item.name, position.clone().add(new THREE.Vector3(0, 2.4, 0)), "planet")
                for (const reader of item.readers) {
                    const to = positions.get(`${path}::${reader.scope}`) ?? positions.get(`${path}::<module>`)
                    if (to) {
                        envLines.add(arc(position, to, 0.15, 14), color, 0.6)
                    }
                }
            })
            world.batch(envLines)
        }

        // hover/select emphasis on call lines
        const focusOn = (rawId) => {
            // the file itself being selected means "nothing in particular"
            const id = rawId === path ? null : rawId
            for (const ref of callRefs) {
                if (!ref?.tube) {
                    continue
                }
                const hit = !id || ref.from === id || ref.to === id || ref.target === id || ref.source === id
                ref.tube.userData.setStrength(hit ? 1 : 0.1)
            }
        }
        this.focusOn = focusOn
        this.positions = positions

        world.on("hover", (info, event) => {
            if (!info) {
                showTooltip(null)
                focusOn(appState.selection?.id ?? null)
                return
            }
            if (info.type === "symbol") {
                const symbol = info.symbol
                const lines = (symbol.endLine ?? symbol.line) - symbol.line + 1
                showTooltip(event, symbol.qualname, `${symbol.kind} · ${lines} lines · complexity ${symbol.complexity ?? 1}${touches(changedLines, symbol.line, symbol.endLine ?? symbol.line) ? " · changed" : ""}`)
                focusOn(info.id)
            } else if (info.type === "file") {
                showTooltip(event, info.id, "another file · double-click to go there")
            } else if (info.type === "const") {
                showTooltip(event, info.constant.name, `= ${info.constant.value} · used by ${plural(info.constant.usedBy.length, "function")}`)
            } else if (info.type === "envlocal" || info.type === "keyfilelocal") {
                showTooltip(event, info.item.name, `${info.type === "envlocal" ? "env var" : "file"} · read in ${plural(info.item.readers.length, "place")}`)
            }
        })
        world.on("click", (info) => select(info))
        world.on("dblclick", (info) => {
            if (info.type === "symbol" && CALLABLE.has(info.symbol.kind)) {
                navigate({ view: "function", path, symbol: info.symbol.qualname })
            } else if (info.type === "file") {
                navigate({ view: "file", path: info.id })
            }
        })

        document.querySelector("#scene-title").textContent = baseName(path)
        document.querySelector("#scene-description").textContent = `${plural(callables.length, "function")} in ${`${containers.length} ${containers.length === 1 ? "class" : "classes"}`}. Height = lines, rings = loops, color = complexity${node?.changed ? " (changed ones highlighted)" : ""}. Gates lead to other files.`
        legend([
            ["#e8ad76", "call inside the file"], ["--danger", "recursion (back edge)"], ["#c9b37e", "call out to another file"], ["#83bbf4", "called from another file"],
            ["#50ce68", "loop ring"], ["--const", "constant"], ["--env", "env var"], ["--keyfile", "file by literal path"],
        ])
        if (!keepCamera) {
            const frameBox = bounds.clone().expandByPoint(new THREE.Vector3(bounds.min.x - 24, 0, bounds.min.z - 22 - rowIndex * 16)).expandByPoint(new THREE.Vector3(bounds.max.x + 20, 0, bounds.max.z + 12))
            world.frame(frameBox, { direction: layout === "calltree" ? new THREE.Vector3(0, 0.25, 1) : new THREE.Vector3(0.2, 1, 0.9), padding: 1.0 })
        }
        if (!appState.selection || appState.selection.id !== path) {
            select({ type: "file", id: path }, { quiet: true })
        }
    },

    inspect(app, info, panel) {
        if (info.type === "const") {
            panel.replaceChildren()
            const constant = info.constant
            panel.innerHTML = `<h2>${constant.name}</h2><small>constant · line ${constant.line}${constant.scope ? ` · in ${constant.scope}` : ""}</small><pre class="snippet">${constant.name} = ${constant.value.replace(/</g, "&lt;")}</pre><h3>USED BY (${constant.usedBy.length})</h3>`
            const list = document.createElement("div")
            list.className = "list"
            for (const user of constant.usedBy) {
                const button = document.createElement("button")
                button.textContent = user
                button.onclick = () => select({ type: "symbol", id: `${app.route.path}::${user}` })
                list.append(button)
            }
            panel.append(list)
            return true
        }
        if (info.type === "envlocal" || info.type === "keyfilelocal") {
            const item = info.item
            panel.innerHTML = `<h2>${item.name}</h2><small>${info.type === "envlocal" ? "environment variable" : "file opened by literal path"}</small><h3>READ AT</h3>` + item.readers.map((reader) => `<div class="muted">${reader.scope || "module"} · line ${reader.line}${reader.default ? ` · default ${reader.default}` : ""}</div>`).join("")
            return true
        }
        return false
    },

    highlight(app, info) {
        this.focusOn?.(info?.id ?? null)
    },
}

function selfLoop(point) {
    const curve = new THREE.CubicBezierCurve3(point, point.clone().add(new THREE.Vector3(6, 9, 0)), point.clone().add(new THREE.Vector3(-6, 9, 0)), point)
    return curve.getPoints(20)
}

function recolor(lines, colorOf) {
    lines.colors = []
    lines.curves.forEach((curve) => {
        const color = colorOf(curve)
        for (let vertex = curve.start; vertex < curve.end; vertex++) {
            lines.colors.push(color.r, color.g, color.b)
        }
    })
}

function markBack(nodes, edges) {
    const adjacency = new Map(nodes.map((node) => [node, []]))
    edges.forEach((edge) => adjacency.get(edge.from)?.push(edge))
    const state = new Map()
    const visit = (node) => {
        state.set(node, 1)
        for (const edge of adjacency.get(node) ?? []) {
            if (state.get(edge.to) === 1) {
                edge.back = true
            } else if (!state.has(edge.to)) {
                visit(edge.to)
            }
        }
        state.set(node, 2)
    }
    nodes.forEach((node) => !state.has(node) && visit(node))
}
