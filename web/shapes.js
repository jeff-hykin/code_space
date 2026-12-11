// One shape per kind of code, in code-space's style (soft bevels, glass, crisp rims), used by every view.
//   constants → tank · utils → tray of blocks · simple class → crate · complex class → tower with a ring
//   test → dome · config/blueprint → prism · other → gem
import * as THREE from "three"

export const CATEGORY_LABELS = {
    constants: "Constants",
    utils: "Util functions",
    simple: "Simple classes",
    complex: "Complex classes",
    module: "Modules",
    test: "Tests",
    config: "Blueprints & config",
    other: "Other",
}

const cache = new Map()
const cached = (key, make) => {
    if (!cache.has(key)) {
        cache.set(key, make())
    }
    return cache.get(key)
}

/** Rounded rectangle prism, base at y = 0. */
export function roundedBox(width, height, depth, radius = Math.min(width, depth) * 0.18) {
    const shape = new THREE.Shape()
    const w = width / 2
    const d = depth / 2
    const r = Math.min(radius, w * 0.9, d * 0.9)
    shape.moveTo(-w + r, -d)
    shape.lineTo(w - r, -d)
    shape.quadraticCurveTo(w, -d, w, -d + r)
    shape.lineTo(w, d - r)
    shape.quadraticCurveTo(w, d, w - r, d)
    shape.lineTo(-w + r, d)
    shape.quadraticCurveTo(-w, d, -w, d - r)
    shape.lineTo(-w, -d + r)
    shape.quadraticCurveTo(-w, -d, -w + r, -d)
    const bevel = Math.min(0.12, height * 0.15, r * 0.5)
    const geometry = new THREE.ExtrudeGeometry(shape, { depth: Math.max(0.01, height - bevel * 2), bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 2, curveSegments: 6 })
    geometry.rotateX(-Math.PI / 2)
    geometry.translate(0, bevel, 0)
    return geometry
}

const solid = (color, options = {}) => new THREE.MeshPhysicalMaterial({ color, roughness: 0.45, metalness: 0.05, clearcoat: 0.6, clearcoatRoughness: 0.4, ...options })
const glassy = (color, opacity = 0.35) => new THREE.MeshPhysicalMaterial({ color, roughness: 0.1, transparent: true, opacity, depthWrite: false, clearcoat: 1 })

/** A thin outline that makes shapes read like code-space's drawings. */
function outline(geometry, color, opacity = 0.55) {
    return new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 30), new THREE.LineBasicMaterial({ color, transparent: true, opacity }))
}

/**
 * A piece for one file or symbol.
 * @param {string} category one of CATEGORY_LABELS
 * @param {{ size?: number, height?: number, color: string, dark?: boolean }} options
 * @returns {THREE.Group} base at y = 0; userData.body is the main mesh (for picking/opacity)
 */
export function piece(category, options) {
    const { size = 1, height = 1, color, dark = true } = options
    const group = new THREE.Group()
    const rimColor = dark ? "#d5e3ec" : "#3e5568"
    const add = (geometry, material, withOutline = true) => {
        const mesh = new THREE.Mesh(geometry, material)
        group.add(mesh)
        if (withOutline) {
            group.add(outline(geometry, rimColor, 0.35))
        }
        return mesh
    }
    let body
    if (category === "constants") {
        // tank: a glass cylinder with a solid core and a rim
        const radius = size * 0.42
        body = add(new THREE.CylinderGeometry(radius, radius, height, 24).translate(0, height / 2, 0), glassy(color, 0.45))
        add(new THREE.CylinderGeometry(radius * 0.55, radius * 0.55, height * 0.7, 16).translate(0, height * 0.35, 0), solid(color), false)
        const rim = add(new THREE.TorusGeometry(radius, size * 0.05, 8, 28).rotateX(Math.PI / 2).translate(0, height, 0), solid(rimColor), false)
        rim.userData.decor = true
    } else if (category === "utils") {
        // tray: a low rounded slab holding a few small blocks (each a helper function)
        body = add(roundedBox(size, size * 0.18, size * 0.8), solid(color))
        const count = Math.max(2, Math.min(5, Math.round(height)))
        for (let index = 0; index < count; index++) {
            const block = size * 0.16
            add(roundedBox(block, block * (1 + (index % 3) * 0.5), block).translate(-size * 0.32 + index * size * 0.16, size * 0.18, 0), solid(color, { color: new THREE.Color(color).offsetHSL(0, 0, 0.12) }), false)
        }
    } else if (category === "simple") {
        // crate: a beveled cube with a band around it
        const edge = size * 0.7
        body = add(roundedBox(edge, Math.max(edge * 0.8, height * 0.6), edge, edge * 0.12), solid(color))
        add(new THREE.BoxGeometry(edge * 1.02, edge * 0.08, edge * 1.02).translate(0, Math.max(edge * 0.8, height * 0.6) * 0.5, 0), solid(rimColor, { transparent: true, opacity: 0.5 }), false)
    } else if (category === "complex") {
        // tower: a tall rounded building with a ring floating above (it has machinery inside)
        const width = size * 0.62
        const tall = Math.max(size, height)
        body = add(roundedBox(width, tall, width, width * 0.25), solid(color))
        add(new THREE.TorusGeometry(width * 0.62, size * 0.045, 8, 32).rotateX(Math.PI / 2).translate(0, tall + size * 0.25, 0), solid(rimColor), false)
    } else if (category === "module") {
        // module: a round machine hall that runs on its own (floating ring), dishes take inputs, masts send outputs
        const radius = size * 0.42
        const tall = Math.max(size * 0.7, height * 0.8)
        body = add(new THREE.CylinderGeometry(radius, radius * 1.08, tall, 28).translate(0, tall / 2, 0), solid(color))
        add(new THREE.CylinderGeometry(radius * 0.8, radius * 0.8, size * 0.06, 28).translate(0, tall + size * 0.03, 0), solid(rimColor, { transparent: true, opacity: 0.6 }), false)
        add(new THREE.TorusGeometry(radius * 0.9, size * 0.03, 8, 40).rotateX(Math.PI / 2).translate(0, tall + size * 0.25, 0), solid(rimColor), false)
        const inputs = Math.min(4, Math.max(1, Math.round(options.inputs ?? 1)))
        const outputs = Math.min(4, Math.max(1, Math.round(options.outputs ?? 1)))
        for (let index = 0; index < inputs; index++) {
            // a dish: open cone facing up and out
            const angle = Math.PI * (0.65 + (index / Math.max(1, inputs)) * 0.7)
            const dish = new THREE.Mesh(new THREE.CylinderGeometry(size * 0.16, size * 0.03, size * 0.1, 16, 1, true), solid("#83bbf4", { side: THREE.DoubleSide }))
            dish.position.set(Math.cos(angle) * radius * 1.05, tall * 0.75, Math.sin(angle) * radius * 1.05)
            dish.rotation.z = Math.cos(angle) > 0 ? -0.8 : 0.8
            group.add(dish)
        }
        for (let index = 0; index < outputs; index++) {
            // a mast with a little flag-box on top
            const angle = Math.PI * (-0.35 + (index / Math.max(1, outputs)) * 0.7)
            const x = Math.cos(angle) * radius * 0.7
            const z = Math.sin(angle) * radius * 0.7
            const mast = new THREE.Mesh(new THREE.CylinderGeometry(size * 0.02, size * 0.02, size * 0.45, 6).translate(0, tall + size * 0.22, 0), solid(rimColor))
            mast.position.set(x, 0, z)
            group.add(mast)
            const head = new THREE.Mesh(new THREE.BoxGeometry(size * 0.08, size * 0.08, size * 0.08).translate(0, tall + size * 0.47, 0), solid("#f2bd46"))
            head.position.set(x, 0, z)
            group.add(head)
        }
    } else if (category === "test") {
        // dome: a half sphere on a disc
        const radius = size * 0.38
        add(new THREE.CylinderGeometry(radius * 1.1, radius * 1.1, size * 0.08, 24).translate(0, size * 0.04, 0), solid(dark ? "#3a4552" : "#c5ccd4"), false)
        body = add(new THREE.SphereGeometry(radius, 20, 12, 0, Math.PI * 2, 0, Math.PI / 2).translate(0, size * 0.08, 0), glassy(color, 0.6))
    } else if (category === "config") {
        // prism: a triangular roof shape (wiring, settings)
        body = add(new THREE.CylinderGeometry(0, size * 0.48, Math.max(size * 0.8, height * 0.7), 3).translate(0, Math.max(size * 0.8, height * 0.7) / 2, 0), solid(color))
    } else {
        // gem: an octahedron standing on a point
        body = add(new THREE.OctahedronGeometry(size * 0.4).translate(0, size * 0.45, 0), solid(color))
    }
    group.userData.body = body
    group.userData.setOpacity = (value) => {
        group.traverse((node) => {
            if (node.material) {
                node.userData.baseOpacity ??= node.material.opacity ?? 1
                node.material.transparent = true
                node.material.opacity = node.userData.baseOpacity * value
            }
        })
    }
    return group
}

/** A glass room on a thick rounded slab (code-space's "room"); base at y = 0. */
export function room(width, depth, height, { dark = true, tint } = {}) {
    const group = new THREE.Group()
    const slabHeight = 1.4
    const slab = new THREE.Mesh(roundedBox(width, slabHeight, depth, Math.min(width, depth) * 0.06), [
        new THREE.MeshStandardMaterial({ color: dark ? "#2c3a48" : "#e4ebf1", roughness: 0.85 }),
        new THREE.MeshStandardMaterial({ color: dark ? "#151c24" : "#7d8d9b", roughness: 0.9 }),
    ])
    group.add(slab)
    const glassGeometry = new THREE.BoxGeometry(width * 0.9, height, depth * 0.9).translate(0, slabHeight + height / 2, 0)
    const glass = new THREE.Mesh(glassGeometry, new THREE.MeshPhysicalMaterial({ color: tint ?? (dark ? "#a9c7e6" : "#dbe8f4"), transparent: true, opacity: dark ? 0.1 : 0.25, roughness: 0.1, clearcoat: 1, depthWrite: false, side: THREE.DoubleSide }))
    group.add(glass)
    group.add(outline(glassGeometry, dark ? "#c2d8e5" : "#8aa0b2", dark ? 0.5 : 0.8))
    group.userData = { slab, glass, floor: slabHeight }
    return group
}
