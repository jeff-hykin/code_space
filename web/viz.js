// Visualizers for sample inputs and function outputs: points and paths in a small 3D view, matrices as heatmaps,
// images, numbers, text, and lists/dicts of those.
import * as THREE from "three"
import { OrbitControls } from "three/addons/controls/OrbitControls.js"
import { h, heat } from "./util.js"

const live = new Set()

/** Stop the render loops of views that left the page. */
function sweep() {
    for (const view of live) {
        if (!view.canvas.isConnected) {
            view.renderer.dispose()
            live.delete(view)
        }
    }
}

/** @param {any} viz @param {string} caption */
export function renderViz(viz, caption = "") {
    sweep()
    if (!viz) {
        return h("div", { class: "muted" }, "nothing")
    }
    const box = (content, note) => h("div", { class: "viz" }, content, h("div", { class: "caption" }, [caption, note].filter(Boolean).join(" · ")))
    switch (viz.kind) {
        case "points":
            return box(scene3d(viz.points, null), `${viz.points.length} points${viz.total && viz.total !== viz.points.length ? ` (of ${viz.total})` : ""}`)
        case "path":
            return box(scene3d(viz.poses, viz.poses), `${viz.poses.length} poses`)
        case "matrix":
            return box(matrixCanvas(viz), `${viz.shape.join("×")} · ${fmt(viz.min)} … ${fmt(viz.max)}`)
        case "image":
            return box(h("img", { src: `data:image/png;base64,${viz.png}`, style: { width: "100%", display: "block", imageRendering: "pixelated" } }), viz.shape?.join("×"))
        case "scalar":
            return box(h("div", { style: { fontSize: "28px", fontWeight: "700", padding: "10px 12px" } }, fmt(viz.value)), typeof viz.value)
        case "text":
            return box(h("pre", { class: "snippet", style: { margin: "0", border: "0", maxHeight: "200px" } }, viz.text), "")
        case "none":
            return box(h("div", { class: "muted", style: { padding: "10px" } }, "None"), "")
        case "list":
            return h("div", {}, h("div", { class: "muted" }, `${caption} · list of ${viz.items.length}${viz.total > viz.items.length ? ` (of ${viz.total})` : ""}`), viz.items.slice(0, 6).map((item, index) => renderViz(item, `[${index}]`)))
        case "dict":
            return h("div", {}, Object.entries(viz.entries).slice(0, 8).map(([key, value]) => renderViz(value, `${caption}.${key}`)))
        default:
            return box(h("pre", { class: "snippet" }, JSON.stringify(viz).slice(0, 2000)), viz.kind)
    }
}

const fmt = (value) => (typeof value === "number" ? (Math.abs(value) >= 1e4 || (Math.abs(value) < 1e-3 && value !== 0) ? value.toExponential(3) : Number(value.toFixed(4)).toString()) : String(value))

function scene3d(points, pathPoints) {
    const canvas = h("canvas", { width: 600, height: 440 })
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true })
    const dark = document.documentElement.dataset.theme === "dark"
    const scene = new THREE.Scene()
    scene.background = new THREE.Color(dark ? "#0b0f14" : "#f3f5f8")
    const camera = new THREE.PerspectiveCamera(45, 600 / 440, 0.01, 1e5)
    const bounds = new THREE.Box3()
    for (const point of points) {
        bounds.expandByPoint(new THREE.Vector3(point[0], point[2] ?? 0, -(point[1] ?? 0)))
    }
    const size = Math.max(0.1, bounds.getSize(new THREE.Vector3()).length())
    const center = bounds.getCenter(new THREE.Vector3())
    // z-up data → y-up view, colored by height
    const positions = new Float32Array(points.length * 3)
    const colors = new Float32Array(points.length * 3)
    const minZ = bounds.min.y
    const spanZ = Math.max(1e-6, bounds.max.y - bounds.min.y)
    points.forEach((point, index) => {
        positions.set([point[0], point[2] ?? 0, -(point[1] ?? 0)], index * 3)
        const color = new THREE.Color(heat(((point[2] ?? 0) - minZ) / spanZ))
        colors.set([color.r, color.g, color.b], index * 3)
    })
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3))
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3))
    scene.add(new THREE.Points(geometry, new THREE.PointsMaterial({ size: pathPoints ? size / 70 : size / 220, vertexColors: true })))
    if (pathPoints) {
        const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pathPoints.map((point) => new THREE.Vector3(point[0], point[2] ?? 0, -(point[1] ?? 0)))), new THREE.LineBasicMaterial({ color: dark ? "#83bbf4" : "#236eb4" }))
        scene.add(line)
        const start = new THREE.Mesh(new THREE.SphereGeometry(size / 50), new THREE.MeshBasicMaterial({ color: "#3fcf7f" }))
        start.position.copy(new THREE.Vector3(pathPoints[0][0], pathPoints[0][2] ?? 0, -(pathPoints[0][1] ?? 0)))
        scene.add(start)
    }
    const grid = new THREE.GridHelper(size * 1.5, 12, dark ? 0x334455 : 0xbbc6d0, dark ? 0x1d2731 : 0xdde3e8)
    grid.position.set(center.x, bounds.min.y, center.z)
    scene.add(grid)
    camera.position.copy(center.clone().add(new THREE.Vector3(size * 0.7, size * 0.6, size * 0.9)))
    const controls = new OrbitControls(camera, canvas)
    controls.target.copy(center)
    controls.autoRotate = true
    controls.autoRotateSpeed = 1.2
    const view = { canvas, renderer }
    live.add(view)
    const loop = () => {
        if (!canvas.isConnected && live.has(view) === false) {
            return
        }
        requestAnimationFrame(loop)
        controls.update()
        renderer.render(scene, camera)
    }
    loop()
    canvas.addEventListener("pointerdown", () => {
        controls.autoRotate = false
    })
    return canvas
}

function matrixCanvas(viz) {
    const rows = viz.data.length
    const columns = viz.data[0]?.length ?? 1
    const canvas = h("canvas", { width: columns, height: rows, style: { imageRendering: "pixelated", height: `${Math.min(260, Math.max(80, rows * 12))}px` } })
    const context = canvas.getContext("2d")
    const image = context.createImageData(columns, rows)
    const span = Math.max(1e-12, viz.max - viz.min)
    viz.data.forEach((row, y) => row.forEach((value, x) => {
        const color = new THREE.Color(value === null ? "#000000" : heat((value - viz.min) / span))
        const offset = (y * columns + x) * 4
        image.data.set([color.r * 255, color.g * 255, color.b * 255, 255], offset)
    }))
    context.putImageData(image, 0, 0)
    // small matrices also show their numbers
    if (rows <= 8 && columns <= 8) {
        const table = h("table", { style: { width: "100%", fontSize: "11px", fontFamily: "ui-monospace, monospace", borderCollapse: "collapse" } }, viz.data.map((row) => h("tr", {}, row.map((value) => h("td", { style: { padding: "2px 4px", textAlign: "right", background: heat((value - viz.min) / span) + "55" } }, fmt(value))))))
        return h("div", { style: { padding: "6px" } }, table)
    }
    return canvas
}
