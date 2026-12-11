// Layouts: folder treemap (districts), layered tree with back edges, simple force, rings for planets.

/**
 * Squarified treemap of a folder tree. Each leaf item has `weight`; returns rects {x, z, w, d} for folders and items.
 * @param {{ name: string, path: string, children: any[], items: any[] }} tree
 */
export function treemap(tree, width, depth, { padding = 2, header = 3 } = {}) {
    const rects = new Map()
    const weigh = (node) => {
        node.weight = node.items.reduce((sum, item) => sum + item.weight, 0) + node.children.reduce((sum, child) => sum + weigh(child), 0)
        return node.weight
    }
    weigh(tree)
    const place = (node, x, z, w, d, level) => {
        rects.set(node.path, { x, z, w, d, level, node })
        const innerX = x + padding
        const innerZ = z + padding + (level > 0 ? header : 0)
        const innerW = Math.max(0.5, w - padding * 2)
        const innerD = Math.max(0.5, d - padding * 2 - (level > 0 ? header : 0))
        const entries = [
            ...node.children.map((child) => ({ weight: child.weight, child })),
            ...(node.items.length ? [{ weight: node.items.reduce((sum, item) => sum + item.weight, 0), items: node.items }] : []),
        ].filter((entry) => entry.weight > 0).sort((a, b) => b.weight - a.weight)
        for (const cell of squarify(entries, innerX, innerZ, innerW, innerD)) {
            if (cell.entry.child) {
                place(cell.entry.child, cell.x, cell.z, cell.w, cell.d, level + 1)
            } else {
                // files of this folder: a grid of lots
                gridItems(cell.entry.items, cell.x, cell.z, cell.w, cell.d, rects)
            }
        }
    }
    place(tree, -width / 2, -depth / 2, width, depth, 0)
    return rects
}

function gridItems(items, x, z, w, d, rects) {
    const sorted = [...items].sort((a, b) => b.weight - a.weight)
    const count = sorted.length
    const columns = Math.max(1, Math.round(Math.sqrt(count * (w / Math.max(d, 0.1)))))
    const rows = Math.ceil(count / columns)
    const cellW = w / columns
    const cellD = d / rows
    sorted.forEach((item, index) => {
        const column = index % columns
        const row = Math.floor(index / columns)
        rects.set(item.id, { x: x + column * cellW, z: z + row * cellD, w: cellW, d: cellD, item })
    })
}

function squarify(entries, x, z, w, d) {
    const total = entries.reduce((sum, entry) => sum + entry.weight, 0)
    if (!total || !entries.length) {
        return []
    }
    const scale = (w * d) / total
    const areas = entries.map((entry) => ({ entry, area: entry.weight * scale }))
    const cells = []
    let rect = { x, z, w, d }
    let row = []
    const worst = (items, side) => {
        const sum = items.reduce((acc, item) => acc + item.area, 0)
        const max = Math.max(...items.map((item) => item.area))
        const min = Math.min(...items.map((item) => item.area))
        return Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min))
    }
    const layoutRow = (items) => {
        const sum = items.reduce((acc, item) => acc + item.area, 0)
        if (rect.w >= rect.d) {
            const columnWidth = sum / rect.d
            let offset = rect.z
            for (const item of items) {
                const height = item.area / columnWidth
                cells.push({ entry: item.entry, x: rect.x, z: offset, w: columnWidth, d: height })
                offset += height
            }
            rect = { x: rect.x + columnWidth, z: rect.z, w: rect.w - columnWidth, d: rect.d }
        } else {
            const rowHeight = sum / rect.w
            let offset = rect.x
            for (const item of items) {
                const width = item.area / rowHeight
                cells.push({ entry: item.entry, x: offset, z: rect.z, w: width, d: rowHeight })
                offset += width
            }
            rect = { x: rect.x, z: rect.z + rowHeight, w: rect.w, d: rect.d - rowHeight }
        }
    }
    for (const item of areas) {
        const side = Math.min(rect.w, rect.d)
        if (row.length === 0 || worst([...row, item], side) <= worst(row, side)) {
            row.push(item)
        } else {
            layoutRow(row)
            row = [item]
        }
    }
    if (row.length) {
        layoutRow(row)
    }
    return cells
}

/** Build a folder tree from paths. */
export function folderTree(items, pathOf, depthLimit = 99) {
    const root = { name: "", path: "", children: [], items: [], childMap: new Map() }
    for (const item of items) {
        const parts = pathOf(item).split("/").slice(0, -1).slice(0, depthLimit)
        let node = root
        let path = ""
        for (const part of parts) {
            path = path ? `${path}/${part}` : part
            if (!node.childMap.has(part)) {
                const child = { name: part, path, children: [], items: [], childMap: new Map() }
                node.childMap.set(part, child)
                node.children.push(child)
            }
            node = node.childMap.get(part)
        }
        node.items.push(item)
    }
    // collapse single-child chains (dimos/ → dimos/core/ ...) for readability
    const collapse = (node) => {
        node.children.forEach(collapse)
        if (node.path && node.items.length === 0 && node.children.length === 1) {
            const only = node.children[0]
            node.name = `${node.name}/${only.name}`
            node.path = only.path
            node.children = only.children
            node.items = only.items
        }
    }
    root.children.forEach(collapse)
    return root
}

/**
 * Layered layout (longest path from roots), ignoring back edges so recursion stands out.
 * @returns {Map<string, { layer: number, index: number, count: number }>}
 */
export function layered(nodes, edges, { maxPerLayer = 60 } = {}) {
    const forward = edges.filter((edge) => !edge.back && edge.from !== edge.to)
    const incoming = new Map(nodes.map((node) => [node, 0]))
    const outgoing = new Map(nodes.map((node) => [node, []]))
    for (const edge of forward) {
        if (incoming.has(edge.to) && outgoing.has(edge.from)) {
            incoming.set(edge.to, incoming.get(edge.to) + 1)
            outgoing.get(edge.from).push(edge.to)
        }
    }
    const layer = new Map()
    const queue = nodes.filter((node) => incoming.get(node) === 0)
    queue.forEach((node) => layer.set(node, 0))
    const remaining = new Map(incoming)
    while (queue.length) {
        const node = queue.shift()
        for (const next of outgoing.get(node)) {
            layer.set(next, Math.max(layer.get(next) ?? 0, layer.get(node) + 1))
            remaining.set(next, remaining.get(next) - 1)
            if (remaining.get(next) === 0) {
                queue.push(next)
            }
        }
    }
    // anything left is in a cycle the DFS didn't break: put it after its deepest placed parent
    for (const node of nodes) {
        if (!layer.has(node)) {
            layer.set(node, 0)
        }
    }
    const byLayer = new Map()
    for (const node of nodes) {
        const value = layer.get(node)
        if (!byLayer.has(value)) {
            byLayer.set(value, [])
        }
        byLayer.get(value).push(node)
    }
    // order within a layer by the mean position of parents (one sweep is enough for a readable picture)
    const position = new Map()
    const parents = new Map(nodes.map((node) => [node, []]))
    for (const edge of forward) {
        parents.get(edge.to)?.push(edge.from)
    }
    const result = new Map()
    for (const value of [...byLayer.keys()].sort((a, b) => a - b)) {
        const members = byLayer.get(value)
        members.sort((a, b) => mean(parents.get(a).map((parent) => position.get(parent) ?? 0)) - mean(parents.get(b).map((parent) => position.get(parent) ?? 0)))
        members.forEach((node, index) => {
            position.set(node, index - members.length / 2)
            result.set(node, { layer: value, index, count: members.length, row: Math.floor(index / maxPerLayer), rows: Math.ceil(members.length / maxPerLayer) })
        })
    }
    return result
}

const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0)

/** Points on a dome ring for planets: biggest nearest the middle. */
export function dome(count, radius, height) {
    const points = []
    const golden = Math.PI * (3 - Math.sqrt(5))
    for (let index = 0; index < count; index++) {
        const t = (index + 0.5) / Math.max(count, 1)
        const angle = index * golden
        const r = radius * (0.35 + 0.65 * Math.sqrt(t))
        points.push({ x: Math.cos(angle) * r, y: height + (1 - t) * height * 0.5, z: Math.sin(angle) * r })
    }
    return points
}

/** Communities by label propagation on an undirected graph (deterministic: sorted order, ties to the smaller label). */
export function communities(nodes, edges, rounds = 12, { initial = null, inertia = 0 } = {}) {
    const neighbors = new Map(nodes.map((node) => [node, []]))
    for (const edge of edges) {
        if (neighbors.has(edge.from) && neighbors.has(edge.to) && edge.from !== edge.to) {
            neighbors.get(edge.from).push(edge.to)
            neighbors.get(edge.to).push(edge.from)
        }
    }
    const label = new Map(nodes.map((node) => [node, initial ? initial(node) : node]))
    const order = [...nodes].sort()
    for (let round = 0; round < rounds; round++) {
        let changed = false
        for (const node of order) {
            const counts = new Map()
            for (const neighbor of neighbors.get(node)) {
                const value = label.get(neighbor)
                counts.set(value, (counts.get(value) ?? 0) + 1)
            }
            if (!counts.size) {
                continue
            }
            // inertia keeps a node in its current group unless its imports clearly pull it elsewhere
            counts.set(label.get(node), (counts.get(label.get(node)) ?? 0) + inertia)
            let best = label.get(node)
            let bestCount = counts.get(best) ?? 0
            for (const [value, count] of counts) {
                if (count > bestCount || (count === bestCount && value < best)) {
                    best = value
                    bestCount = count
                }
            }
            if (best !== label.get(node)) {
                label.set(node, best)
                changed = true
            }
        }
        if (!changed) {
            break
        }
    }
    return label
}
