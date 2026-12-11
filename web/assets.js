// Assets in the universe: URDF robots stand over their folder's district, images float above theirs as billboards,
// meshes and USD stages as small previews.
import * as THREE from "three"
import { STLLoader } from "three/addons/loaders/STLLoader.js"
import { ColladaLoader } from "three/addons/loaders/ColladaLoader.js"
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js"
import { OBJLoader } from "three/addons/loaders/OBJLoader.js"
import { USDZLoader } from "three/addons/loaders/USDZLoader.js"
import { zipSync, strToU8 } from "three/addons/libs/fflate.module.js"

let URDFLoader = null

/** Deepest district that contains a folder. */
function districtFor(folder, districts) {
    let best = null
    for (const district of districts) {
        const path = district.node.path
        if ((folder === path || folder.startsWith(`${path}/`)) && (!best || path.length > best.node.path.length)) {
            best = district
        }
    }
    return best
}

/**
 * @param {any} world
 * @param {any[]} assets
 * @param {any[]} districts treemap rects
 */
export function placeAssets(world, assets, districts, { dark, changes }) {
    if (!districts.length) {
        return
    }
    // anything that finishes loading after the view changed is dropped
    const generation = world.generation
    const live = () => world.generation === generation
    const robots = assets.filter((asset) => asset.kind === "urdf" && asset.links > 1).slice(0, 8)
    for (const asset of robots) {
        const district = districtFor(asset.folder, districts)
        if (district) {
            loadRobot(world, asset, district, live)
        }
    }
    // images: one or two per district, the biggest districts first
    const images = assets.filter((asset) => asset.kind === "image" && asset.bytes < 4e6 && !/icon|favicon|logo/i.test(asset.path))
    const usedDistricts = new Map()
    let placedImages = 0
    for (const asset of images) {
        const district = districtFor(asset.folder, districts)
        if (!district || placedImages >= (changes ? 12 : 36)) {
            continue
        }
        const count = usedDistricts.get(district) ?? 0
        if (count >= 2) {
            continue
        }
        usedDistricts.set(district, count + 1)
        placedImages += 1
        const size = Math.max(6, Math.min(district.w, district.d) * 0.35)
        new THREE.TextureLoader().load(`/repo/${asset.path}`, (texture) => {
            if (!live()) {
                return
            }
            texture.colorSpace = THREE.SRGBColorSpace
            const aspect = texture.image.width / Math.max(1, texture.image.height)
            const plane = new THREE.Mesh(new THREE.PlaneGeometry(size * aspect, size), new THREE.MeshBasicMaterial({ map: texture, side: THREE.DoubleSide, transparent: true, opacity: 0.92 }))
            plane.position.set(district.x + district.w * (0.3 + count * 0.4), size * 0.8 + 14, district.z + district.d * 0.5)
            world.add(world.pickable(plane, { type: "asset", id: asset.path, asset }))
            // a thin stalk down to the folder so it's clear where it lives
            const stalk = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.15, plane.position.y, 6).translate(0, plane.position.y / 2, 0), new THREE.MeshBasicMaterial({ color: dark ? "#5f6b78" : "#9aa5b1" }))
            stalk.position.set(plane.position.x, 0, plane.position.z)
            world.add(stalk)
            world.animate(() => plane.quaternion.copy(world.camera.quaternion))
        })
    }
    // meshes (not URDF parts): small previews, biggest districts first
    const meshes = assets.filter((asset) => asset.kind === "mesh" && asset.bytes < 3e6 && /\.(glb|gltf|stl|obj)$/i.test(asset.path)).slice(0, changes ? 6 : 14)
    for (const asset of meshes) {
        const district = districtFor(asset.folder, districts)
        if (district) {
            loadMesh(`/repo/${asset.path}`, asset.path).then((object) => object && live() && standOn(world, object, district, 0.18, asset, { float: 10 })).catch(() => {})
        }
    }
    const stages = assets.filter((asset) => asset.kind === "usd" && asset.bytes < 8e6).slice(0, 6)
    for (const asset of stages) {
        const district = districtFor(asset.folder, districts)
        if (district) {
            loadUsd(asset).then((object) => object && live() && standOn(world, object, district, 0.4, asset)).catch(() => {})
        }
    }
}

/** Scale an object to a fraction of the district and stand it on the district's middle. */
function standOn(world, object, district, fraction, asset, { float = 0 } = {}) {
    const box = new THREE.Box3().setFromObject(object)
    const size = box.getSize(new THREE.Vector3())
    const target = Math.max(district.w, district.d) * fraction
    const scale = target / Math.max(size.x, size.y, size.z, 1e-6)
    object.scale.multiplyScalar(scale)
    const scaled = new THREE.Box3().setFromObject(object)
    const center = scaled.getCenter(new THREE.Vector3())
    object.position.x += district.x + district.w / 2 - center.x
    object.position.z += district.z + district.d / 2 - center.z
    object.position.y += -scaled.min.y + float
    world.add(world.pickable(object, { type: "asset", id: asset.path, asset }))
    return object
}

async function loadRobot(world, asset, district, live) {
    if (!URDFLoader) {
        URDFLoader = (await import("urdf-loader")).default
    }
    const manager = new THREE.LoadingManager()
    const loader = new URDFLoader(manager)
    loader.parseCollision = false
    let loaded = 0
    loader.loadMeshCb = (path, meshManager, done) => {
        const name = path.split("/").pop()
        const url = `/api/mesh?urdf=${encodeURIComponent(asset.path)}&ref=${encodeURIComponent(path.replace(/^.*?meshes\//, "meshes/"))}`
        loadMesh(url, name).then((object) => {
            loaded += object ? 1 : 0
            done(object ?? new THREE.Object3D())
        }).catch(() => done(new THREE.Object3D()))
    }
    const text = await (await fetch(`/repo/${asset.path}`)).text()
    const robot = loader.parse(text)
    // URDF is z-up
    robot.rotation.x = -Math.PI / 2
    const holder = new THREE.Group()
    holder.add(robot)
    let finished = false
    manager.onLoad = () => {
        if (finished) {
            return
        }
        finished = true
        if (!live()) {
            return
        }
        if (!loaded) {
            // the URDF's meshes aren't in the repo (e.g. downloaded at runtime): say so instead of an invisible robot
            world.label(`🤖 ${asset.robot ?? asset.path.split("/").pop()} (meshes not in repo)`, new THREE.Vector3(district.x + district.w / 2, 6, district.z + district.d / 2), "folder")
            return
        }
        robot.traverse((node) => {
            if (node.isMesh) {
                node.material = new THREE.MeshStandardMaterial({ color: "#d8dee6", roughness: 0.45, metalness: 0.25 })
            }
        })
        // a robot stands over its folder, towering over the file buildings
        const tower = Math.max(district.w, district.d) < 40 ? Math.max(40, Math.max(district.w, district.d) * 2.2) / Math.max(district.w, district.d) : 1.1
        standOn(world, holder, district, tower, asset)
        world.robots = [...(world.robots ?? []).filter((robot) => robot.object.parent), { asset, object: holder }]
        world.label(`🤖 ${asset.robot ?? asset.path.split("/").pop()}`, new THREE.Vector3(district.x + district.w / 2, new THREE.Box3().setFromObject(holder).max.y + 3, district.z + district.d / 2), "folder big")
        // a slow idle sway so it reads as a robot, not a statue
        const joints = Object.values(robot.joints ?? {}).filter((joint) => joint.jointType === "revolute").slice(0, 12)
        world.animate((time) => {
            joints.forEach((joint, index) => joint.setJointValue?.(Math.sin(time * 0.8 + index) * 0.08))
        })
    }
    // no meshes requested at all (empty URDF): still finish
    setTimeout(() => manager.onLoad?.(), 8000)
}

async function loadMesh(url, name) {
    const extension = name.split(".").pop().toLowerCase().split("?")[0]
    const response = await fetch(url)
    if (!response.ok) {
        return null
    }
    const buffer = await response.arrayBuffer()
    if (extension === "stl") {
        const geometry = new STLLoader().parse(buffer)
        geometry.computeVertexNormals()
        return new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: "#d8dee6", roughness: 0.5 }))
    }
    if (extension === "dae") {
        return new ColladaLoader().parse(new TextDecoder().decode(buffer), url.slice(0, url.lastIndexOf("/") + 1)).scene
    }
    if (extension === "obj") {
        return new OBJLoader().parse(new TextDecoder().decode(buffer))
    }
    if (extension === "glb" || extension === "gltf") {
        return await new Promise((resolve, reject) => new GLTFLoader().parse(buffer, "", (gltf) => resolve(gltf.scene), reject))
    }
    return null
}

/** USDZ loads directly; a text .usda gets zipped on the fly so three's USDZ loader can read it. Binary .usd/.usdc are skipped. */
async function loadUsd(asset) {
    const response = await fetch(`/repo/${asset.path}`)
    const buffer = await response.arrayBuffer()
    const extension = asset.path.split(".").pop().toLowerCase()
    const loader = new USDZLoader()
    if (extension === "usdz") {
        return loader.parse(buffer)
    }
    const text = new TextDecoder().decode(buffer.slice(0, 64))
    if (!text.startsWith("#usda")) {
        return null
    }
    return loader.parse(zipSync({ "scene.usda": new Uint8Array(buffer) }).buffer)
}
