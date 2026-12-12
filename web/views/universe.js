// Universe: every file as a building in its folder's district, imports as arcs, packages as planets overhead,
// env vars and key files as satellites, robots and images standing over their folders.
import { THREE, LineBatch, arc, instancedBoxes, css } from "../scene.js"
import { treemap, folderTree, layered, dome, communities } from "../layouts.js"
import { folderColor, heat, plural, baseName, fmtBytes, fmtLines, hsl, escapeHtml } from "../util.js"
import { app as appState, select, navigate, showTooltip, startTour, LAYERS } from "../app.js"
import { placeAssets } from "../assets.js"
import { userState, slice, groupsOf, groupColor } from "../userstate.js"

const LANGUAGE_COLORS = { python: "#5b8fd6", rust: "#d9864a" }

/** File tree text shrinks with depth: a top folder reads as a heading, a deeply nested file as small print. */
const treeFontSize = (depth) => Math.max(10, 20 - depth * 3)

export const universeView = {
    layers: (app) => (app.route.view === "changes" && (app.layout.changes ?? "filetree") === "filetree" ? ["imports"] : ["imports", "externals", "env", "assets"]),
    // PRs open on the file tree (reads like an explorer); the whole repo opens on the city
    layouts: (app, route) => route.view === "changes"
        ? [["filetree", "File tree"], ["city", "City (folders)"], ["groups", "Groups (folders as edges)"], ["tree", "Import tree"]]
        : [["city", "City (folders)"], ["filetree", "File tree"], ["groups", "Groups (folders as edges)"], ["tree", "Import tree"], ["galaxy", "Galaxy"]],
    filters: (app, route) => [route.view === "changes" ? "changedOnly" : null, route.view === "changes" && (app.layout.changes ?? "filetree") === "filetree" ? "showUnchanged" : null, "hideTests", "bigOnly", "hideStdlib", "heightByDepth", "hardcoded", "tangles", "complexity"].filter(Boolean),

    async render(app, route, { keepCamera }) {
        const world = app.world
        const model = app.model
        const dark = world.dark
        const changes = route.view === "changes"
        const layout = app.layout[route.view] ?? (changes ? "filetree" : "city")

        // which files are on stage
        let files = model.files.filter((file) => !(app.filters.hideTests && file.isTest && !file.changed))
        let neighborSet = new Set()
        if (changes && app.filters.changedOnly) {
            const changedSet = new Set(files.filter((file) => file.changed).map((file) => file.path))
            for (const edge of model.edges) {
                if (changedSet.has(edge.from) && !changedSet.has(edge.to)) {
                    neighborSet.add(edge.to)
                }
                if (changedSet.has(edge.to) && !changedSet.has(edge.from)) {
                    neighborSet.add(edge.from)
                }
            }
            // keep neighbors readable: the most connected 60
            const ranked = [...neighborSet].map((path) => app.filesByPath.get(path)).filter(Boolean).sort((a, b) => (b.metrics.fanIn + b.metrics.fanOut) - (a.metrics.fanIn + a.metrics.fanOut)).slice(0, 60)
            // the file tree reads like an explorer: changed files only, unless asked for the code around them
            neighborSet = layout === "filetree" && !app.filters.showUnchanged ? new Set() : new Set(ranked.map((file) => file.path))
            files = files.filter((file) => changedSet.has(file.path) || neighborSet.has(file.path))
        }
        const onStage = new Set(files.map((file) => file.path))
        const positions = new Map()
        const scaleUp = changes && files.length < 200 ? 2.2 : 1

        // building sizes
        const maxHardcoded = Math.max(1, ...files.map((file) => file.counts.hardcoded / Math.max(50, file.lines)))
        const buildingOf = (file, lotW, lotD) => {
            const footprint = Math.max(0.8, Math.min(lotW, lotD) * 0.62)
            const height = (1.5 + Math.sqrt(file.lines) * 0.55) * scaleUp
            return { w: footprint, d: footprint, h: Math.min(height, 70) }
        }
        const colorOf = (file) => {
            if (app.filters.hardcoded) {
                return heat((file.counts.hardcoded / Math.max(50, file.lines)) / maxHardcoded)
            }
            if (app.filters.complexity) {
                return heat(Math.min(1, file.metrics.maxComplexity / 30))
            }
            if (file.changed === "added") {
                return css("--added")
            }
            if (file.changed === "modified" || file.changed === "renamed") {
                return css("--modified")
            }
            if (file.changed === "deleted") {
                return css("--deleted")
            }
            // on the Changes page color only means a change: everything unchanged is grey, never a folder hue that looks like "added"
            if (changes) {
                return dark ? "#4a5664" : "#b8c2cc"
            }
            if (file.isTest) {
                return dark ? "#3c4652" : "#c5ccd4"
            }
            const base = new THREE.Color(folderColor(file.folder, dark, file.isUtil ? 0.12 : 0.38))
            return `#${base.getHexString()}`
        }

        const buildings = []
        const districts = []
        if (layout === "city") {
            const tree = folderTree(files.map((file) => ({ id: file.path, file, weight: Math.sqrt(file.lines) + 6 })), (item) => item.id)
            const total = tree.items.length + files.length
            const side = Math.sqrt(files.reduce((sum, file) => sum + Math.sqrt(file.lines) + 6, 0)) * 3.4 * scaleUp
            const rects = treemap(tree, side, side, { padding: Math.max(1, side / 400), header: Math.max(2, side / 160) })
            for (const [key, rect] of rects) {
                if (rect.item) {
                    const file = rect.item.file
                    const size = buildingOf(file, rect.w, rect.d)
                    const x = rect.x + rect.w / 2
                    const z = rect.z + rect.d / 2
                    const level = rects.get(folderKey(file.folder, rects))?.level ?? 1
                    buildings.push({ ...size, x, z, y: level * 0.5, file, id: file.path, type: "file" })
                } else if (rect.level > 0) {
                    districts.push(rect)
                }
            }
        } else if (layout === "filetree") {
            // a file explorer on its side: depth goes right, one row per file going down, branch lines like `tree`.
            // Each top-level folder is laid out on its own, then the blocks are packed into columns so the whole
            // tree stays roughly square instead of one endless column.
            const tree = folderTree(files.map((file) => ({ id: file.path, file })), (item) => item.id)
            const colGap = 14 * scaleUp
            const rowGap = 3.6 * scaleUp
            const layoutBlock = (topNode) => {
                const block = { files: [], nodes: [], rows: 0, depth: 0 }
                const visit = (node, depth) => {
                    // a folder holding just one folder and no files shares its row: "robot/a1z/" instead of two rows
                    while (node.children.length === 1 && !node.items.length && depth > 0) {
                        const only = node.children[0]
                        node = { ...only, name: `${node.name}/${only.name}` }
                    }
                    block.depth = Math.max(block.depth, depth + 1)
                    const children = [...node.children].sort((a, b) => a.name.localeCompare(b.name))
                    const items = [...node.items].sort((a, b) => a.id.localeCompare(b.id))
                    const myRow = block.rows
                    const entry = { node, depth, row: myRow, children: [] }
                    block.nodes.push(entry)
                    // the folder's own row, then its children below it (like an explorer)
                    block.rows += 1
                    for (const child of children) {
                        entry.children.push({ row: visit(child, depth + 1), depth: depth + 1, folder: child })
                    }
                    for (const item of items) {
                        block.files.push({ file: item.file, depth: depth + 1, row: block.rows })
                        entry.children.push({ row: block.rows, depth: depth + 1, file: item.file })
                        block.rows += 1
                    }
                    return myRow
                }
                visit(topNode, 0)
                return block
            }
            // split any block that is much taller than the rest into its sub-folders (its own files become a block),
            // naming each block by its full path so you still know where it lives
            const countRows = (node) => 1 + node.items.length + node.children.reduce((sum, child) => sum + countRows(child), 0)
            const totalRows = countRows(tree)
            const maxRows = Math.max(24, Math.sqrt(totalRows) * 3)
            let tops = [...tree.children]
            if (tree.items.length) {
                tops.unshift({ name: app.model.repoName ?? ".", path: ".", children: [], items: tree.items })
            }
            for (let pass = 0; pass < 6; pass++) {
                const next = []
                let split = false
                for (const node of tops) {
                    if (countRows(node) > maxRows && node.children.length) {
                        split = true
                        if (node.items.length) {
                            next.push({ name: node.path, path: node.path, children: [], items: node.items })
                        }
                        next.push(...node.children.map((child) => ({ ...child, name: child.path })))
                    } else {
                        next.push(node)
                    }
                }
                tops = next
                if (!split) {
                    break
                }
            }
            tops.sort((a, b) => a.path.localeCompare(b.path))
            // a split-off block is titled by its own folder name only
            for (const node of tops) {
                node.name = node.name.split("/").at(-1)
            }
            const blocks = tops.map(layoutBlock)
            // pack blocks into columns shaped like the screen (tall on a phone, wide on a laptop);
            // a column is as wide as its deepest row plus its longest name so labels never run into the next column
            const unitsPerChar = 1.45 * (rowGap / 3.6)
            const blockWidth = (block) => Math.max(...block.nodes.map((entry) => entry.depth * colGap + (entry.node.name.length + 2) * unitsPerChar), ...block.files.map((placed) => placed.depth * colGap + (baseName(placed.file.path).length + (placed.file.changed ? 14 : 3)) * unitsPerChar))
            const stage = document.querySelector("#stage")
            const aspect = Math.max(0.35, Math.min(2.5, (stage?.clientWidth || 1600) / (stage?.clientHeight || 1000)))
            const totalArea = blocks.reduce((sum, block) => sum + block.rows * rowGap * (blockWidth(block) + colGap * 0.5), 0)
            const targetHeight = Math.max(Math.sqrt(totalArea / aspect), ...blocks.map((block) => block.rows * rowGap))
            let columnX = 0
            let columnWidth = 0
            let cursorZ = 0
            app.fileTreeNodes = []
            for (const block of blocks) {
                const height = block.rows * rowGap
                if (cursorZ > 0 && cursorZ + height > targetHeight) {
                    columnX += columnWidth + colGap * 0.5
                    columnWidth = 0
                    cursorZ = 0
                }
                const toX = (depth) => columnX + depth * colGap
                const toZ = (row) => cursorZ + row * rowGap
                for (const placed of block.files) {
                    // a flat square per file, like an explorer icon: the color says added / modified / deleted
                    buildings.push({ w: rowGap * 0.55, d: rowGap * 0.55, h: 0.4, x: toX(placed.depth), z: toZ(placed.row), y: 0, file: placed.file, id: placed.file.path, type: "file", treeDepth: placed.depth })
                }
                for (const entry of block.nodes) {
                    const rows = entry.children.map((child) => child.row)
                    app.fileTreeNodes.push({ node: entry.node, x: toX(entry.depth), z: toZ(entry.row), depth: entry.depth, children: entry.children.map((child) => ({ ...child, x: toX(child.depth), z: toZ(child.row) })) })
                    const last = Math.max(entry.row, ...rows)
                    districts.push({ x: toX(entry.depth) - 3, z: toZ(entry.row) - rowGap / 2, w: colGap * 0.8, d: (last - entry.row + 1) * rowGap, level: entry.depth + 1, node: entry.node, treeNode: true })
                }
                columnWidth = Math.max(columnWidth, blockWidth(block))
                cursorZ += height + rowGap * 2
            }
            // the names hang right of their rows, so the framed area runs from the first branch to the end of the longest name
            app.fileTreeLayout = { colGap, rowGap, left: -colGap * 0.4, right: columnX + columnWidth }
        } else if (layout === "tree") {
            const paths = files.map((file) => file.path)
            const edges = model.edges.filter((edge) => onStage.has(edge.from) && onStage.has(edge.to) && !edge.typeOnly)
            const layers = layered(paths, edges, { maxPerLayer: 80 })
            const gap = 9 * scaleUp
            for (const file of files) {
                const place = layers.get(file.path)
                const perRow = Math.min(place.count, 80)
                const x = ((place.index % 80) - perRow / 2) * gap
                const z = place.layer * gap * 3.2 + place.row * gap
                buildings.push({ ...buildingOf(file, gap, gap), x, z, y: 0, file, id: file.path, type: "file" })
            }
        } else if (layout === "groups") {
            // grouping first: your groups, else import communities, become the places; the folder tree becomes edges
            const paths = files.map((file) => file.path)
            // start from folders (two levels deep) and let imports move files between them
            const community = communities(paths, model.edges.filter((edge) => onStage.has(edge.from) && onStage.has(edge.to)), 8, { initial: (path) => path.split("/").slice(0, 3).join("/"), inertia: 2 })
            const keyOf = (file) => groupsOf(file.path)[0]?.name ?? `community:${community.get(file.path)}`
            const clusters = new Map()
            for (const file of files) {
                const key = keyOf(file)
                if (!clusters.has(key)) {
                    clusters.set(key, [])
                }
                clusters.get(key).push(file)
            }
            // clusters packed as a treemap: the same city, but blocks are groups instead of folders
            const tree = { name: "", path: "", items: [], children: [] }
            for (const [key, members] of clusters) {
                const folderCounts = new Map()
                members.forEach((file) => folderCounts.set(file.folder, (folderCounts.get(file.folder) ?? 0) + 1))
                const topFolder = [...folderCounts.entries()].sort((a, b) => b[1] - a[1])[0][0]
                const name = key.startsWith("community:") ? `${topFolder.split("/").slice(-2).join("/")}${folderCounts.size > 1 ? ` +${folderCounts.size - 1} folders` : ""}` : `▣ ${key}`
                tree.children.push({ name, path: key, children: [], items: members.map((file) => ({ id: file.path, file, weight: Math.sqrt(file.lines) + 6 })) })
            }
            const side = Math.sqrt(files.reduce((sum, file) => sum + Math.sqrt(file.lines) + 6, 0)) * 3.4 * scaleUp
            const rects = treemap(tree, side, side, { padding: Math.max(1.5, side / 250), header: Math.max(2, side / 160) })
            for (const [, rect] of rects) {
                if (rect.item) {
                    buildings.push({ ...buildingOf(rect.item.file, rect.w, rect.d), x: rect.x + rect.w / 2, z: rect.z + rect.d / 2, y: 0.5, file: rect.item.file, id: rect.item.id, type: "file" })
                } else if (rect.level > 0) {
                    districts.push(rect)
                }
            }
        } else {
            // galaxy: folders as clusters on a spiral, files in phyllotaxis discs
            const groups = new Map()
            for (const file of files) {
                const key = file.folder.split("/").slice(0, 3).join("/")
                if (!groups.has(key)) {
                    groups.set(key, [])
                }
                groups.get(key).push(file)
            }
            const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length)
            let angle = 0
            let radius = 0
            sorted.forEach(([key, members], index) => {
                const discRadius = Math.sqrt(members.length) * 5
                radius += index === 0 ? 0 : discRadius * 0.9 + 6
                angle += index === 0 ? 0 : (discRadius * 2.2 + 10) / Math.max(radius, 1)
                const cx = Math.cos(angle) * radius
                const cz = Math.sin(angle) * radius
                members.forEach((file, memberIndex) => {
                    const r = Math.sqrt(memberIndex + 0.5) * 4.6
                    const theta = memberIndex * 2.39996
                    buildings.push({ ...buildingOf(file, 4, 4), x: cx + Math.cos(theta) * r, z: cz + Math.sin(theta) * r, y: 0, file, id: file.path, type: "file" })
                })
                districts.push({ x: cx - discRadius, z: cz - discRadius, w: discRadius * 2, d: discRadius * 2, level: 1, node: { path: key, name: key }, round: true })
            })
        }
        // height = import depth: foundations (import nothing) stay on the ground, each layer that builds on them floats higher
        const stilts = new LineBatch()
        if (app.filters.heightByDepth && layout !== "tree" && layout !== "filetree") {
            // floor level = how many files depend on this one (directly or not): unused files on the ground, core at the top
            const maxDependents = Math.max(1, ...files.map((file) => file.metrics.dependents ?? 0))
            const top = Math.max(60, Math.sqrt(files.length) * 4) * scaleUp
            for (const building of buildings) {
                const lift = Math.sqrt((building.file.metrics.dependents ?? 0) / maxDependents) * top
                if (lift > 0.5) {
                    stilts.add([new THREE.Vector3(building.x, building.y, building.z), new THREE.Vector3(building.x, building.y + lift, building.z)], dark ? "#3a4654" : "#b8c2cc", 0.35)
                    building.y += lift
                }
            }
        }
        for (const building of buildings) {
            positions.set(building.id, new THREE.Vector3(building.x, building.y + building.h, building.z))
        }

        // districts (folder slabs), tinted by tangle when asked
        const folderInfo = new Map(model.folders.map((folder) => [folder.id, folder]))
        const slabItems = districts.filter((rect) => !rect.treeNode).map((rect) => {
            const info = folderInfo.get(rect.node.path)
            return { x: rect.x + rect.w / 2, z: rect.z + rect.d / 2, w: rect.w, d: rect.d, h: 0.5, y: (rect.level - 1) * 0.5, id: rect.node.path, type: "folder", rect, info }
        })
        const slabColor = (item) => {
            if (app.filters.tangles) {
                const tangle = aggregateTangle(item.id, model.folders)
                return heat(tangle)
            }
            const base = new THREE.Color(dark ? "#1b2530" : "#dfe6ec")
            return `#${base.offsetHSL(0, 0, (item.rect.level - 1) * (dark ? 0.025 : -0.03)).getHexString()}`
        }
        const slabs = instancedBoxes(slabItems, { colorOf: slabColor })
        world.add(world.pickable(slabs, { items: slabItems }))

        const buildingMesh = instancedBoxes(buildings, { colorOf: (item) => colorOf(item.file) })
        world.add(world.pickable(buildingMesh, { items: buildings }))
        const byId = new Map(buildings.map((building) => [building.id, building]))
        if (stilts.curves.length) {
            world.batch(stilts, false)
        }
        if (layout === "filetree") {
            const { colGap, rowGap } = app.fileTreeLayout
            const branches = new LineBatch()
            const branchColor = dark ? "#6b7886" : "#9aa5b1"
            const marker = new THREE.CylinderGeometry(1.1, 1.1, 0.5, 16)
            for (const entry of app.fileTreeNodes) {
                const px = entry.x
                const pz = entry.z
                if (entry.node.path) {
                    const disc = new THREE.Mesh(marker, new THREE.MeshStandardMaterial({ color: folderColor(entry.node.path, dark, 0.45) }))
                    disc.position.set(px, 0.25, pz)
                    world.add(world.pickable(disc, { type: "folder", id: entry.node.path, info: model.folders.find((folder) => folder.id === entry.node.path), x: px, z: pz, w: colGap * 3, d: rowGap * 8 }))
                    world.label(`<span class="shift" style="font-size:${treeFontSize(entry.depth)}px">${escapeHtml(entry.node.name)}</span>`, new THREE.Vector3(px + 1.6, 1, pz), `tree-file keep ${entry.depth === 0 ? "folder big" : "folder"}`, true)
                }
                if (!entry.children.length) {
                    continue
                }
                // elbow branches: down the folder's column, then right into each child
                const lastZ = Math.max(...entry.children.map((child) => child.z))
                branches.add([new THREE.Vector3(px, 0.15, pz + 1.1), new THREE.Vector3(px, 0.15, lastZ)], branchColor, 0.85)
                for (const child of entry.children) {
                    branches.add([new THREE.Vector3(px, 0.15, child.z), new THREE.Vector3(child.x - (child.file ? 1.4 : 1.1), 0.15, child.z)], branchColor, 0.85)
                }
            }
            world.batch(branches, false)
        }
        // your marks: a pin over pinned files, a colored ring under grouped ones, a label per group
        const pinnedSet = new Set(slice())
        const pinCone = new THREE.ConeGeometry(0.9, 2.4, 10).rotateX(Math.PI)
        for (const building of buildings) {
            if (pinnedSet.has(building.id)) {
                const marker = new THREE.Mesh(pinCone, new THREE.MeshBasicMaterial({ color: "#ff6b6b" }))
                marker.position.set(building.x, building.y + building.h + 3, building.z)
                world.add(marker)
            }
            for (const group of groupsOf(building.id)) {
                const ring = new THREE.Mesh(new THREE.TorusGeometry(Math.max(building.w, 1.5), 0.15, 6, 24).rotateX(Math.PI / 2), new THREE.MeshBasicMaterial({ color: groupColor(group) }))
                ring.position.set(building.x, building.y + 0.3, building.z)
                world.add(ring)
            }
        }
        for (const group of userState.groups) {
            const members = group.members.map((id) => byId.get(id)).filter(Boolean)
            if (members.length) {
                const center = members.reduce((sum, member) => sum.add(new THREE.Vector3(member.x, member.y + member.h, member.z)), new THREE.Vector3()).multiplyScalar(1 / members.length)
                world.label(`▣ ${group.name}`, center.add(new THREE.Vector3(0, 10, 0)), "folder big")
            }
        }
        // grouping-first layout: the folder tree is drawn as edges (file → its folder → parent folder)
        if (layout === "groups") {
            const folderPoints = new Map()
            for (const building of buildings) {
                const folder = building.file.folder
                if (!folderPoints.has(folder)) {
                    folderPoints.set(folder, { sum: new THREE.Vector3(), count: 0, children: [] })
                }
                const entry = folderPoints.get(folder)
                const top = new THREE.Vector3(building.x, building.y + building.h, building.z)
                entry.sum.add(top)
                entry.count += 1
                entry.children.push(top)
            }
            const tree = new LineBatch()
            const folderPosition = new Map()
            const depthOf = (folder) => folder.split("/").length
            for (const [folder, entry] of folderPoints) {
                const center = entry.sum.clone().multiplyScalar(1 / entry.count)
                center.y = 24 + 60 / depthOf(folder)
                folderPosition.set(folder, center)
                for (const child of entry.children) {
                    tree.add([child, center], dark ? "#5f6b78" : "#9aa5b1", 0.18)
                }
            }
            // parent links and nodes for folders
            for (const [folder, center] of folderPosition) {
                const parent = folder.includes("/") ? folder.slice(0, folder.lastIndexOf("/")) : null
                let target = parent
                while (target && !folderPosition.has(target)) {
                    target = target.includes("/") ? target.slice(0, target.lastIndexOf("/")) : null
                }
                if (target) {
                    tree.add([center, folderPosition.get(target)], dark ? "#7a8796" : "#7d8a96", 0.35)
                }
                const node = new THREE.Mesh(new THREE.OctahedronGeometry(0.9), new THREE.MeshBasicMaterial({ color: dark ? "#93a1b0" : "#64717e" }))
                node.position.copy(center)
                world.add(world.pickable(node, { type: "folder", id: folder, info: model.folders.find((candidate) => candidate.id === folder), x: center.x, z: center.z, w: 40, d: 40 }))
            }
            world.batch(tree, false)
        }

        // outlines and markers for important buildings
        const cycleRing = new THREE.TorusGeometry(1, 0.06, 6, 32).rotateX(Math.PI / 2)
        const ringMaterial = new THREE.MeshBasicMaterial({ color: css("--danger") })
        for (const building of buildings) {
            if (building.file.cycle !== null && building.file.cycle !== undefined) {
                const ring = new THREE.Mesh(cycleRing, ringMaterial)
                ring.position.set(building.x, building.y + building.h + 0.4, building.z)
                ring.scale.setScalar(Math.min(building.w * 0.62, 4))
                world.add(ring)
            }
        }

        // labels: folders (largest first) and changed / big files
        const folderLabels = layout === "filetree" ? [] : [...slabItems].sort((a, b) => b.w * b.d - a.w * a.d).slice(0, changes ? 30 : 45)
        for (const item of folderLabels) {
            const name = item.rect.node.name || item.id
            world.label(name.length > 34 ? `…${name.slice(-32)}` : name, new THREE.Vector3(item.rect.x + item.w / 2, item.y + 1.2, item.rect.z + Math.min(item.d * 0.12, 6)), item.rect.level === 1 ? "folder big" : "folder")
        }
        const fileLabels = buildings.filter((building) => building.file.changed || !changes || (layout === "filetree" && buildings.length < 260)).sort((a, b) => Number(!!b.file.changed) - Number(!!a.file.changed) || b.file.metrics.fanIn - a.file.metrics.fanIn).slice(0, layout === "filetree" ? 400 : changes ? 60 : 30)
        for (const building of fileLabels) {
            // in the file tree, names sit to the right of each file like an explorer row
            const at = layout === "filetree" ? new THREE.Vector3(building.x + building.w / 2 + 1, building.y + 0.8, building.z) : new THREE.Vector3(building.x, building.y + building.h + 2, building.z)
            if (layout === "filetree") {
                const file = building.file
                const stats = [file.additions ? `<span class="stat" style="color:var(--added)">+${file.additions}</span>` : "", file.deletions ? `<span class="stat" style="color:var(--deleted)">−${file.deletions}</span>` : ""].filter(Boolean).join(" ")
                world.label(`<span class="shift" style="font-size:${treeFontSize(building.treeDepth)}px">${escapeHtml(baseName(building.id))} ${stats}</span>`, at, "tree-file keep", true)
            } else {
                world.label(baseName(building.id), at)
            }
        }

        // import arcs
        const importLines = new LineBatch()
        const edgeRefs = []
        if (app.layers.imports) {
            for (const edge of model.edges) {
                if (!onStage.has(edge.from) || !onStage.has(edge.to)) {
                    continue
                }
                const target = app.filesByPath.get(edge.to)
                if (app.filters.bigOnly && !(target?.isBig || edge.inCycle)) {
                    continue
                }
                const from = positions.get(edge.from)
                const to = positions.get(edge.to)
                const isBack = edge.back || edge.inCycle
                const touchesChange = app.filesByPath.get(edge.from)?.changed || target?.changed
                const color = isBack ? css("--danger") : touchesChange && changes ? css("--accent") : (dark ? "#6f8fb3" : "#5d7ea3")
                const baseAlpha = layout === "filetree" ? 0 : isBack ? 0.75 : changes ? (touchesChange ? 0.8 : 0.25) : app.filters.bigOnly ? 0.45 : edge.typeOnly ? 0.08 : 0.2
                const lift = layout === "tree" ? (isBack ? 0.6 : 0.12) : layout === "filetree" ? 0.12 : 0.32
                const index = importLines.add(arc(from, to, lift, 20), color, baseAlpha)
                edgeRefs[index] = { edge, baseAlpha }
            }
            world.batch(importLines)
        }

        // planets: external packages over the city, sized by installed size
        const box = new THREE.Box3()
        for (const building of buildings) {
            box.expandByPoint(new THREE.Vector3(building.x - building.w, 0, building.z - building.d))
            box.expandByPoint(new THREE.Vector3(building.x + building.w, building.h, building.z + building.d))
        }
        const span = Math.max(40, box.getSize(new THREE.Vector3()).length() * 0.5)
        const planetRefs = []
        const planetPositions = new Map()
        if (app.layers.externals && layout !== "filetree") {
            const usedExternals = new Map()
            for (const edge of model.externalEdges) {
                if (onStage.has(edge.from)) {
                    usedExternals.set(edge.to, (usedExternals.get(edge.to) ?? 0) + 1)
                }
            }
            const planets = model.externals.filter((external) => usedExternals.has(external.id) && !(app.filters.hideStdlib && external.stdlib))
                .sort((a, b) => planetSize(b) - planetSize(a)).slice(0, changes ? 40 : 90)
            const center = box.getCenter(new THREE.Vector3())
            const spots = dome(planets.length, span * 1.05, span * 0.75)
            const sphere = new THREE.SphereGeometry(1, 28, 18)
            planets.forEach((external, index) => {
                const radius = planetRadius(external, span)
                const material = new THREE.MeshStandardMaterial({ color: planetColor(external, dark), roughness: 0.55, metalness: 0.1, emissive: planetColor(external, dark), emissiveIntensity: dark ? 0.18 : 0.05 })
                const mesh = new THREE.Mesh(sphere, material)
                const spot = spots[index]
                mesh.position.set(center.x + spot.x, spot.y, center.z + spot.z)
                mesh.scale.setScalar(radius)
                world.add(world.pickable(mesh, { type: "external", id: external.id, external, importers: usedExternals.get(external.id) }))
                planetPositions.set(external.id, mesh.position.clone())
                if (index < (changes ? 25 : 30)) {
                    world.label(external.name, mesh.position.clone().add(new THREE.Vector3(0, radius + 2, 0)), "planet")
                }
                if (external.importers > 40 && !external.stdlib) {
                    // a ring marks packages used all over the codebase
                    const ring = new THREE.Mesh(new THREE.TorusGeometry(radius * 1.6, radius * 0.06, 6, 48).rotateX(Math.PI / 2.4), new THREE.MeshBasicMaterial({ color: planetColor(external, dark), transparent: true, opacity: 0.6 }))
                    ring.position.copy(mesh.position)
                    world.add(ring)
                }
            })
            // planet links only for changed files (otherwise they appear on hover)
            const planetLines = new LineBatch()
            for (const edge of model.externalEdges) {
                if (!planetPositions.has(edge.to) || !onStage.has(edge.from)) {
                    continue
                }
                const file = app.filesByPath.get(edge.from)
                const alpha = changes && file?.changed ? 0.35 : 0
                const index = planetLines.add([positions.get(edge.from), planetPositions.get(edge.to)], "#c9b37e", alpha)
                planetRefs[index] = { edge, baseAlpha: alpha }
            }
            world.batch(planetLines, false)
            app.planetLines = planetLines
            app.planetRefs = planetRefs
        }

        // env vars + key files: satellites in a ring around the city
        const satelliteLines = new LineBatch()
        const satelliteRefs = []
        if (app.layers.env && layout !== "filetree") {
            const center = box.getCenter(new THREE.Vector3())
            const reads = [...model.env.map((env) => ({ ...env, type: "env" })), ...model.keyFiles.map((keyFile) => ({ ...keyFile, name: keyFile.path, type: "keyfile" }))]
                .map((item) => ({ ...item, readers: item.readers.filter((reader) => onStage.has(reader.file)) }))
                .filter((item) => item.readers.length)
            const ringRadius = span * 0.82
            const diamond = new THREE.OctahedronGeometry(1)
            reads.forEach((item, index) => {
                const angle = (index / Math.max(reads.length, 1)) * Math.PI * 2
                const position = new THREE.Vector3(center.x + Math.cos(angle) * ringRadius, span * 0.18, center.z + Math.sin(angle) * ringRadius)
                const color = item.type === "env" ? css("--env") : css("--keyfile")
                const mesh = new THREE.Mesh(item.type === "env" ? diamond : new THREE.BoxGeometry(1.2, 1.6, 0.3), new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.35 }))
                mesh.position.copy(position)
                mesh.scale.setScalar(Math.max(1.4, span / 90))
                world.add(world.pickable(mesh, { type: item.type, id: item.id, item }))
                if (reads.length < 60 || item.readers.length > 2) {
                    world.label(item.name.length > 28 ? `…${item.name.slice(-26)}` : item.name, position.clone().add(new THREE.Vector3(0, mesh.scale.x * 1.8, 0)), "planet")
                }
                for (const reader of item.readers) {
                    const from = positions.get(reader.file)
                    if (from) {
                        const lineIndex = satelliteLines.add(arc(from, position, 0.15, 14), color, changes ? 0.5 : 0.22)
                        satelliteRefs[lineIndex] = { file: reader.file, item: item.id, baseAlpha: changes ? 0.5 : 0.22 }
                    }
                }
            })
            world.batch(satelliteLines)
        }

        if (app.layers.assets && layout !== "filetree") {
            placeAssets(world, model.assets.filter((asset) => !asset.lfsPointer), districts, { dark, onStage, changes })
        }

        // highlighting: hover or select a file → its edges bright, the rest fade
        const focusOn = (id) => {
            importLines.restyle((curve, index) => {
                const ref = edgeRefs[index]
                if (!ref) {
                    return 0
                }
                if (!id) {
                    return ref.baseAlpha
                }
                return ref.edge.from === id || ref.edge.to === id ? 0.95 : ref.baseAlpha * 0.25
            })
            app.planetLines?.restyle((curve, index) => {
                const ref = app.planetRefs[index]
                if (!ref) {
                    return 0
                }
                if (!id) {
                    return ref.baseAlpha
                }
                return ref.edge.from === id || ref.edge.to === id ? 0.8 : 0
            })
            satelliteLines.restyle((curve, index) => {
                const ref = satelliteRefs[index]
                if (!ref) {
                    return 0
                }
                if (!id) {
                    return ref.baseAlpha
                }
                return ref.file === id || ref.item === id ? 0.95 : ref.baseAlpha * 0.2
            })
        }
        this.focusOn = focusOn
        this.byId = byId
        this.slabItems = slabItems
        this.planetPositions = planetPositions

        world.on("hover", (info, event) => {
            if (!info) {
                showTooltip(null)
                focusOn(appState.selection?.id ?? null)
                return
            }
            if (info.type === "file") {
                const file = info.file
                showTooltip(event, file.path, `${file.lines} lines · imported by ${file.metrics.fanIn} · imports ${file.metrics.fanOut}${file.cycle !== null ? " · in an import cycle" : ""}${file.changed ? ` · ${file.changed}` : ""}`)
                focusOn(file.path)
            } else if (info.type === "folder") {
                showTooltip(event, `${info.id}/`, info.info ? `${plural(info.info.files, "file")} · ${info.info.lines} lines${info.info.cycles ? ` · ${plural(info.info.cycles, "cycle")}` : ""}` : "")
            } else if (info.type === "external") {
                showTooltip(event, info.external.name, `${info.external.stdlib ? "standard library" : info.external.loc ? `~${fmtLines(info.external.loc)} upstream` : fmtBytes(info.external.bytes)} · used by ${plural(info.importers, "file")}`)
                focusOn(info.id)
            } else if (info.type === "env" || info.type === "keyfile") {
                showTooltip(event, info.item.name, `${info.type === "env" ? "environment variable" : "file read"} · ${plural(info.item.readers.length, "reader")}`)
                focusOn(info.id)
            } else if (info.type === "asset") {
                showTooltip(event, info.asset.path, info.asset.kind === "urdf" ? `robot ${info.asset.robot ?? ""} · ${info.asset.links} links` : `${info.asset.kind} · ${fmtBytes(info.asset.bytes)}`)
            }
        })
        world.on("click", (info) => select(info))
        world.on("dblclick", (info) => {
            if (info.type === "file") {
                navigate({ view: "file", path: info.id })
            } else if (info.type === "folder") {
                world.frame(new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(info.x, 0, info.z), new THREE.Vector3(info.w, 10, info.d)))
            }
        })

        // caption + legend
        const target = model.target
        if (changes) {
            const changedFiles = model.files.filter((file) => file.changed)
            document.querySelector("#scene-title").textContent = target.title
            document.querySelector("#scene-description").textContent = `${plural(changedFiles.length, "changed file")} ${layout === "filetree" && !app.filters.showUnchanged ? " by folder: amber modified, green added, red deleted. Tap a file to see its imports." : " (colored) and the files they import or are imported by (grey). Arcs are imports; red arcs close an import cycle."}`
        } else {
            document.querySelector("#scene-title").textContent = `${app.model.repoName}: ${plural(files.length, "file")}`
            document.querySelector("#scene-description").textContent = layout === "city" ? "Each block is a folder, each building a file (height = lines). Arcs are imports, planets are packages." : layout === "tree" ? "Files ordered by import depth: entry points in front, foundations at the back. Red arcs point backwards (cycles)." : layout === "filetree" ? "Folders branch to the right, one row per file (height = lines). Hover or tap a file to light up its imports; planets and env vars are in the City layout." : layout === "groups" ? "Each cluster is a group: yours, or files that import each other (an import community). Thin grey lines are the folder tree." : "Folders as clusters. Arcs are imports."
        }
        legend([
            ...(changes ? [["--added", "added"], ["--modified", "modified"], ["--deleted", "deleted"]] : []),
            ["--danger", "import cycle (ring / red arc)"],
            ["#c9b37e", "package planet (size = lines of code upstream)"],
            ["--env", "env var"], ["--keyfile", "file read by literal path"],
        ])

        const frameBox = box.clone()
        for (const position of planetPositions.values()) {
            frameBox.expandByPoint(position)
        }
        if (!keepCamera && layout === "filetree") {
            const { left, right } = app.fileTreeLayout
            const treeBox = box.clone().expandByPoint(new THREE.Vector3(left, 0, box.min.z)).expandByPoint(new THREE.Vector3(right, 0, box.max.z))
            world.frame(treeBox, { direction: new THREE.Vector3(0, 1, 0.3), padding: 0.9 })
        } else if (!keepCamera) {
            if (changes) {
                world.frame(frameBox, { direction: new THREE.Vector3(0.15, 0.85, 1), padding: 1.0 })
            } else {
                world.frame(frameBox, { direction: new THREE.Vector3(0.2, 0.75, 1), padding: 1.0 })
            }
        }
        if (changes && !appState.tourStarted && model.files.some((file) => file.changed)) {
            appState.tourStarted = true
            startChangeTour(app)
        }
    },

    /** Fly to a folder's block (used by tours and scripted screenshots). */
    focusFolder(app, path, { distance = 1 } = {}) {
        const robot = (app.world.robots ?? []).find((candidate) => candidate.object.parent && candidate.asset.folder.startsWith(path))
        if (robot) {
            const box = new THREE.Box3().setFromObject(robot.object)
            box.expandByScalar(box.getSize(new THREE.Vector3()).y * 0.6 * distance)
            app.world.frame(box, { direction: new THREE.Vector3(0.4, 0.35, 1) })
            return robot.asset.path
        }
        const item = this.slabItems?.find((candidate) => candidate.id === path) ?? this.slabItems?.filter((candidate) => path.startsWith(candidate.id)).sort((a, b) => b.id.length - a.id.length)[0]
        if (item) {
            const size = Math.max(item.w, item.d) * distance
            app.world.frame(new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(item.x, size * 0.35, item.z), new THREE.Vector3(size, size * 0.8, size)), { direction: new THREE.Vector3(0.3, 0.55, 1) })
        }
        return item?.id ?? null
    },

    highlight(app, info, { fly }) {
        this.focusOn?.(info?.id ?? null)
        if (fly && info?.type === "file") {
            const building = this.byId?.get(info.id)
            if (building) {
                const size = Math.max(90, building.h * 4)
                app.world.frame(new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(building.x, building.h / 2, building.z), new THREE.Vector3(size, building.h + 10, size)), { direction: new THREE.Vector3(0.3, 0.9, 1) })
            }
        }
    },
}

function folderKey(folder, rects) {
    let key = folder
    while (key && !rects.has(key)) {
        key = key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : ""
    }
    return key
}

function aggregateTangle(path, folders) {
    const inside = folders.filter((folder) => folder.id === path || folder.id.startsWith(`${path}/`))
    if (!inside.length) {
        return 0
    }
    const files = inside.reduce((sum, folder) => sum + folder.files, 0)
    return inside.reduce((sum, folder) => sum + folder.tangle * folder.files, 0) / Math.max(1, files)
}

// lines of code upstream when known (torch, opencv are huge), else installed size converted to a rough line count
const planetLines = (external) => external.loc ?? (external.bytes ? external.bytes / 60 : external.stdlib ? 5e3 : 2e4)
const planetSize = (external) => planetLines(external)
function planetRadius(external, span) {
    return Math.max(span * 0.008, Math.min(span * 0.09, Math.cbrt(planetLines(external)) * span * 0.00045))
}
function planetColor(external, dark) {
    if (external.stdlib) {
        return dark ? "#5f6b78" : "#9aa5b1"
    }
    if (external.ecosystem === "rust") {
        return dark ? "#d9864a" : "#b8662c"
    }
    if (external.ecosystem === "nix") {
        return "#7e9fd6"
    }
    return hsl(((external.name.charCodeAt(0) * 37) % 360) / 360, 0.35, dark ? 0.6 : 0.5)
}

export function legend(entries) {
    const element = document.querySelector("#legend")
    element.replaceChildren(...entries.map(([color, label]) => {
        const row = document.createElement("div")
        const swatch = document.createElement("i")
        swatch.style.background = color.startsWith("--") ? css(color) : color
        row.append(swatch, label)
        return row
    }))
}

/** Walk the changed files in dependency order (what they build on first). */
function startChangeTour(app) {
    const changed = app.model.files.filter((file) => file.changed && file.changed !== "deleted")
    const paths = changed.map((file) => file.path)
    const edges = app.model.edges.filter((edge) => paths.includes(edge.from) && paths.includes(edge.to))
    const layers = layered(paths, edges.map((edge) => ({ ...edge, from: edge.to, to: edge.from })))
    const ordered = [...changed].sort((a, b) => (layers.get(a.path)?.layer ?? 0) - (layers.get(b.path)?.layer ?? 0) || b.lines - a.lines)
    const steps = ordered.slice(0, 30).map((file) => {
        const importsChanged = app.model.edges.filter((edge) => edge.from === file.path && paths.includes(edge.to)).length
        const usedByChanged = app.model.edges.filter((edge) => edge.to === file.path && paths.includes(edge.from)).length
        return {
            title: file.path,
            detail: `${file.changed} · ${file.lines} lines${importsChanged ? ` · builds on ${plural(importsChanged, "other changed file")}` : ""}${usedByChanged ? ` · used by ${usedByChanged} changed` : ""}`,
            select: { type: "file", id: file.path, file },
        }
    })
    startTour("CHANGE TOUR", "Changed files, foundations first", steps)
}
