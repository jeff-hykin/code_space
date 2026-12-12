// The 3D stage: renderer, camera, labels, picking, batched animated edges.
import * as THREE from "three"
import { OrbitControls } from "three/addons/controls/OrbitControls.js"
import { CSS2DRenderer, CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js"

export { THREE }

export const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim()

/** Lines whose color pulses along their length, so direction reads without arrows. */
export class LineBatch {
    constructor() {
        this.positions = []
        this.colors = []
        this.along = []
        this.alpha = []
        this.curves = []
        this.object = null
    }

    /**
     * @param {THREE.Vector3[]} points
     * @param {THREE.Color|string|number} color
     * @param {number} alpha
     * @returns {number} curve index
     */
    add(points, color, alpha = 0.6) {
        const tint = new THREE.Color(color)
        const start = this.alpha.length
        let distance = 0
        for (let index = 0; index < points.length - 1; index++) {
            const a = points[index]
            const b = points[index + 1]
            const length = a.distanceTo(b)
            this.positions.push(a.x, a.y, a.z, b.x, b.y, b.z)
            this.colors.push(tint.r, tint.g, tint.b, tint.r, tint.g, tint.b)
            this.along.push(distance, distance + length)
            this.alpha.push(alpha, alpha)
            distance += length
        }
        this.curves.push({ start, end: this.alpha.length, alpha, color: tint })
        return this.curves.length - 1
    }

    build(flow = true) {
        const geometry = new THREE.BufferGeometry()
        geometry.setAttribute("position", new THREE.Float32BufferAttribute(this.positions, 3))
        geometry.setAttribute("color", new THREE.Float32BufferAttribute(this.colors, 3))
        geometry.setAttribute("along", new THREE.Float32BufferAttribute(this.along, 1))
        geometry.setAttribute("alpha", new THREE.Float32BufferAttribute(this.alpha, 1))
        this.material = new THREE.ShaderMaterial({
            transparent: true, depthWrite: false,
            uniforms: { time: { value: 0 }, flow: { value: flow ? 1 : 0 } },
            vertexShader: `
                attribute vec3 color; attribute float along; attribute float alpha;
                varying vec3 vColor; varying float vAlong; varying float vAlpha;
                void main() { vColor = color; vAlong = along; vAlpha = alpha; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
            fragmentShader: `
                uniform float time; uniform float flow;
                varying vec3 vColor; varying float vAlong; varying float vAlpha;
                void main() {
                    float t = fract(vAlong * 0.08 - time * 0.6);
                    float pulse = flow * smoothstep(0.0, 0.05, t) * (1.0 - smoothstep(0.05, 0.22, t));
                    gl_FragColor = vec4(mix(vColor, vec3(1.0), pulse * 0.45), vAlpha * (0.55 + pulse * 0.9));
                }`,
        })
        this.object = new THREE.LineSegments(geometry, this.material)
        this.object.frustumCulled = false
        return this.object
    }

    /** @param {(curve: any, index: number) => number} alphaOf */
    restyle(alphaOf) {
        if (!this.object) {
            return
        }
        const attribute = this.object.geometry.getAttribute("alpha")
        this.curves.forEach((curve, index) => {
            const value = alphaOf(curve, index)
            for (let vertex = curve.start; vertex < curve.end; vertex++) {
                attribute.array[vertex] = value
            }
        })
        attribute.needsUpdate = true
    }
}

/** An arc between two points that rises with distance. */
export function arc(from, to, lift = 0.35, segments = 24, minHeight = 2) {
    const mid = from.clone().add(to).multiplyScalar(0.5)
    const height = Math.max(minHeight, from.distanceTo(to) * lift)
    mid.y = Math.max(from.y, to.y) + height
    return new THREE.QuadraticBezierCurve3(from, mid, to).getPoints(segments)
}

export class World {
    constructor(container) {
        this.container = container
        this.scene = new THREE.Scene()
        this.camera = new THREE.PerspectiveCamera(45, 1, 0.5, 40000)
        this.camera.position.set(0, 220, 260)
        this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true })
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
        container.appendChild(this.renderer.domElement)
        this.labels = new CSS2DRenderer()
        this.labels.domElement.style.position = "absolute"
        this.labels.domElement.style.inset = "0"
        this.labels.domElement.style.pointerEvents = "none"
        container.appendChild(this.labels.domElement)
        this.controls = new OrbitControls(this.camera, this.renderer.domElement)
        this.controls.enableDamping = true
        this.controls.dampingFactor = 0.12
        this.controls.maxPolarAngle = Math.PI * 0.495
        this.content = new THREE.Group()
        this.scene.add(this.content)
        this.hemi = new THREE.HemisphereLight(0xffffff, 0x445566, 1.6)
        this.scene.add(this.hemi)
        this.sun = new THREE.DirectionalLight(0xffffff, 1.6)
        this.sun.position.set(300, 600, 200)
        this.scene.add(this.sun)
        this.pickables = []
        this.batches = []
        this.animators = []
        this.labelList = []
        this.frameCount = 0
        this.raycaster = new THREE.Raycaster()
        this.pointer = new THREE.Vector2()
        this.handlers = { hover: () => {}, click: () => {}, dblclick: () => {}, background: () => {} }
        this.hovered = null
        this.flight = null
        this.resize()
        new ResizeObserver(() => this.resize()).observe(container)
        this.bindPointer()
        this.applyTheme()
        const loop = (time) => {
            requestAnimationFrame(loop)
            this.tick(time / 1000)
        }
        requestAnimationFrame(loop)
    }

    applyTheme() {
        const dark = document.documentElement.dataset.theme === "dark"
        this.dark = dark
        this.scene.background = new THREE.Color(css("--bg") || (dark ? "#0b0f14" : "#f3f5f8"))
        this.scene.fog = new THREE.Fog(this.scene.background, 1500, 9000)
        this.hemi.intensity = dark ? 1.25 : 1.7
        this.sun.intensity = dark ? 1.3 : 1.6
    }

    resize() {
        const { clientWidth: width, clientHeight: height } = this.container
        if (!width || !height) {
            return
        }
        this.camera.aspect = width / height
        this.camera.updateProjectionMatrix()
        this.renderer.setSize(width, height)
        this.labels.setSize(width, height)
    }

    clear() {
        for (const child of [...this.content.children]) {
            this.content.remove(child)
            child.traverse?.((node) => {
                if (node.isCSS2DObject) {
                    node.element.remove()
                }
                node.geometry?.dispose?.()
            })
        }
        this.pickables = []
        this.batches = []
        this.animators = []
        this.labelList = []
        this.hovered = null
        // async loaders compare against this so a slow robot never lands in the next view
        this.generation = (this.generation ?? 0) + 1
    }

    add(object) {
        this.content.add(object)
        return object
    }

    /** @param {THREE.Object3D} object @param {any} info */
    pickable(object, info) {
        object.userData.pick = info
        this.pickables.push(object)
        return object
    }

    /** `avoid`: objects the label must not cover; it then hangs just below their outline on screen. */
    label(text, position, className = "", html = false, avoid = null) {
        const element = document.createElement("div")
        element.className = `label3d ${className}`
        if (html) {
            element.innerHTML = text
        } else {
            element.textContent = text
        }
        const object = new CSS2DObject(element)
        object.position.copy(position)
        if (avoid) {
            const box = new THREE.Box3()
            for (const target of [avoid].flat()) {
                box.expandByObject(target)
            }
            object.userData.avoid = box
            object.position.copy(box.getCenter(new THREE.Vector3()))
            object.center.set(0.5, 0)
        }
        this.content.add(object)
        // earlier labels win when two overlap on screen
        this.labelList.push(element)
        return object
    }

    /** Push each avoiding label down by the distance from its anchor to the bottom of its objects' outline on screen. */
    placeAvoidingLabels() {
        const height = this.renderer.domElement.clientHeight
        const point = new THREE.Vector3()
        this.content.traverse((node) => {
            const box = node.userData?.avoid
            if (!box || !node.isCSS2DObject) {
                return
            }
            const anchorY = point.copy(node.position).project(this.camera).y
            let lowest = anchorY
            for (let corner = 0; corner < 8; corner++) {
                point.set(corner & 1 ? box.max.x : box.min.x, corner & 2 ? box.max.y : box.min.y, corner & 4 ? box.max.z : box.min.z).project(this.camera)
                lowest = Math.min(lowest, point.y)
            }
            node.element.style.marginTop = `${Math.round(((anchorY - lowest) / 2) * height) + 4}px`
        })
    }

    /** Hide labels that overlap a higher-priority (earlier) one. */
    declutter() {
        const accepted = []
        for (const element of this.labelList) {
            if (!element.isConnected || element.style.display === "none") {
                continue
            }
            element.style.visibility = "visible"
            const rect = element.getBoundingClientRect()
            if (!rect.width || element.classList.contains("keep")) {
                // "keep" labels sit in rows laid out not to collide (the file tree), so they are never hidden
                continue
            }
            const hit = accepted.some((other) => rect.left < other.right + 4 && rect.right > other.left - 4 && rect.top < other.bottom + 2 && rect.bottom > other.top - 2)
            if (hit) {
                element.style.visibility = "hidden"
            } else {
                accepted.push(rect)
            }
        }
    }

    batch(lines, flow = true) {
        const object = lines.build(flow)
        this.batches.push(lines)
        this.content.add(object)
        return object
    }

    animate(fn) {
        this.animators.push(fn)
    }

    on(event, handler) {
        this.handlers[event] = handler
    }

    pick(event) {
        const rect = this.renderer.domElement.getBoundingClientRect()
        this.pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1)
        this.raycaster.setFromCamera(this.pointer, this.camera)
        const hits = this.raycaster.intersectObjects(this.pickables, true)
        for (const hit of hits) {
            let node = hit.object
            while (node && !node.userData.pick) {
                node = node.parent
            }
            if (!node || node.visible === false) {
                continue
            }
            const info = node.userData.pick
            if (node.isInstancedMesh && hit.instanceId !== undefined) {
                const item = info.items[hit.instanceId]
                if (item && !item.hidden) {
                    return item
                }
                continue
            }
            return info
        }
        return null
    }

    bindPointer() {
        const element = this.renderer.domElement
        let downAt = null
        element.addEventListener("pointermove", (event) => {
            const info = this.pick(event)
            if (info !== this.hovered) {
                this.hovered = info
                element.style.cursor = info ? "pointer" : "default"
            }
            this.handlers.hover(info, event)
        })
        element.addEventListener("pointerleave", () => this.handlers.hover(null, null))
        element.addEventListener("pointerdown", (event) => {
            downAt = [event.clientX, event.clientY]
        })
        element.addEventListener("click", (event) => {
            if (downAt && Math.hypot(event.clientX - downAt[0], event.clientY - downAt[1]) > 5) {
                return
            }
            const info = this.pick(event)
            if (info) {
                this.handlers.click(info, event)
            } else {
                this.handlers.background(event)
            }
        })
        element.addEventListener("dblclick", (event) => {
            const info = this.pick(event)
            if (info) {
                this.handlers.dblclick(info, event)
            }
        })
    }

    /** Fly the camera so the box fills the view, looking from `direction`. */
    frame(box, { direction = new THREE.Vector3(0, 0.9, 1), duration = 0.9, padding = 1.15 } = {}) {
        const center = box.getCenter(new THREE.Vector3())
        const size = box.getSize(new THREE.Vector3())
        const radius = Math.max(size.x, size.z, size.y * 1.4, 10) * 0.5 * padding
        // fit both ways: on a portrait phone the horizontal field of view is the tight one
        const vertical = Math.tan((this.camera.fov * Math.PI) / 360)
        const horizontal = vertical * this.camera.aspect
        const distance = radius / Math.min(vertical, horizontal)
        const position = center.clone().add(direction.clone().normalize().multiplyScalar(distance))
        if (duration <= 0) {
            this.camera.position.copy(position)
            this.controls.target.copy(center)
            this.controls.update()
            return
        }
        this.flight = { fromPosition: this.camera.position.clone(), fromTarget: this.controls.target.clone(), toPosition: position, toTarget: center, start: performance.now() / 1000, duration }
    }

    tick(time) {
        if (this.flight) {
            const progress = Math.min(1, (time - this.flight.start) / this.flight.duration)
            const eased = 1 - Math.pow(1 - progress, 3)
            this.camera.position.lerpVectors(this.flight.fromPosition, this.flight.toPosition, eased)
            this.controls.target.lerpVectors(this.flight.fromTarget, this.flight.toTarget, eased)
            if (progress >= 1) {
                this.flight = null
            }
        }
        for (const lines of this.batches) {
            if (lines.material) {
                lines.material.uniforms.time.value = time
            }
        }
        for (const fn of this.animators) {
            fn(time)
        }
        this.controls.update()
        this.renderer.render(this.scene, this.camera)
        this.placeAvoidingLabels()
        this.labels.render(this.scene, this.camera)
        this.frameCount += 1
        if (this.frameCount % 12 === 0) {
            this.declutter()
        }
    }
}

/** Instanced boxes with per-instance color, picking through `items`. */
export function instancedBoxes(items, { colorOf, opacity = 1 } = {}) {
    const geometry = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0)
    const material = new THREE.MeshStandardMaterial({ roughness: 0.7, metalness: 0.05, transparent: opacity < 1, opacity })
    const mesh = new THREE.InstancedMesh(geometry, material, Math.max(1, items.length))
    const matrix = new THREE.Matrix4()
    items.forEach((item, index) => {
        matrix.compose(new THREE.Vector3(item.x, item.y ?? 0, item.z), new THREE.Quaternion(), new THREE.Vector3(item.w, item.h, item.d))
        mesh.setMatrixAt(index, matrix)
        mesh.setColorAt(index, new THREE.Color(colorOf(item)))
    })
    mesh.count = items.length
    mesh.instanceMatrix.needsUpdate = true
    if (mesh.instanceColor) {
        mesh.instanceColor.needsUpdate = true
    }
    mesh.userData.recolor = (fn) => {
        items.forEach((item, index) => mesh.setColorAt(index, new THREE.Color(fn(item))))
        mesh.instanceColor.needsUpdate = true
    }
    mesh.userData.rescale = (fn) => {
        items.forEach((item, index) => {
            const scale = fn(item)
            matrix.compose(new THREE.Vector3(item.x, item.y ?? 0, item.z), new THREE.Quaternion(), new THREE.Vector3(item.w * scale, item.h * scale, item.d * scale))
            mesh.setMatrixAt(index, matrix)
        })
        mesh.instanceMatrix.needsUpdate = true
    }
    return mesh
}

/**
 * A road with moving dashes and an arrowhead, so data visibly flows one way (borrowed from code-space's flow edges).
 * @param {World} world
 * @param {THREE.Curve<THREE.Vector3>} curve
 * @param {string} color
 */
export function flowTube(world, curve, color, { radius = 0.35, speed = 6, dash = 3.5, opacity = 0.3, arrow = true } = {}) {
    const group = new THREE.Group()
    const length = curve.getLength()
    const geometry = new THREE.TubeGeometry(curve, Math.max(24, Math.round(length * 2)), radius, 8, false)
    const road = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false }))
    group.add(road)
    const uniforms = { time: { value: 0 }, routeLength: { value: length }, color: { value: new THREE.Color(color) }, speed: { value: speed }, dash: { value: dash }, strength: { value: 1 } }
    const dashes = new THREE.Mesh(new THREE.TubeGeometry(curve, Math.max(24, Math.round(length * 2)), radius * 1.15, 8, false), new THREE.ShaderMaterial({
        uniforms,
        transparent: true, depthWrite: false, toneMapped: false,
        vertexShader: "varying float along; uniform float routeLength; void main() { along = uv.x * routeLength; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
        fragmentShader: `uniform float time; uniform float speed; uniform float dash; uniform vec3 color; uniform float strength; varying float along;
            void main() {
                float phase = mod(along - time * speed, dash);
                if (phase > dash * 0.3) discard;
                gl_FragColor = vec4(mix(color, vec3(1.0), 0.25), 0.95 * strength);
            }`,
    }))
    group.add(dashes)
    if (arrow) {
        // a slim, flat arrowhead (like an SVG marker) lying in the curve's plane, its tip exactly at the end
        const end = curve.getPointAt(1)
        const direction = end.clone().sub(curve.getPointAt(Math.max(0, 1 - 1.5 / length))).normalize()
        const headLength = Math.max(1.2, radius * 4.5)
        const headWidth = Math.max(0.8, radius * 3)
        const shape = new THREE.Shape()
        shape.moveTo(0, 0)
        shape.lineTo(-headLength, headWidth / 2)
        shape.lineTo(-headLength * 0.78, 0)
        shape.lineTo(-headLength, -headWidth / 2)
        shape.lineTo(0, 0)
        const head = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, { depth: Math.max(0.15, radius * 0.6), bevelEnabled: false }).translate(0, 0, -Math.max(0.15, radius * 0.6) / 2), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.95 }))
        // orient: shape's +x along the direction, its plane facing up
        const up = Math.abs(direction.y) > 0.95 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0)
        const side = new THREE.Vector3().crossVectors(up, direction).normalize()
        const normal = new THREE.Vector3().crossVectors(direction, side).normalize()
        head.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(direction, side, normal))
        head.rotateX(Math.PI / 2)
        head.position.copy(end)
        group.add(head)
    }
    world.animate((time) => {
        uniforms.time.value = time
    })
    group.userData.setStrength = (value) => {
        uniforms.strength.value = value
        road.material.opacity = opacity * value
        group.children.at(-1).material.opacity = arrow ? 0.95 * value : group.children.at(-1).material.opacity
    }
    world.add(group)
    return group
}
