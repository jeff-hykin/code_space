// dimos blueprints in 3D: what runs and how data moves at runtime. Modules are buildings; each output stream is a mast,
// each input a dish; every topic gets its own altitude lane so the flow untangles in height. RPC references are arches.
import { THREE, LineBatch, css, flowTube } from "../scene.js"
import { layered } from "../layouts.js"
import { h, fill, api, folderColor, topicColor, plural, baseName } from "../util.js"
import { select, navigate, showTooltip, app as appState } from "../app.js"
import { legend } from "./universe.js"

const shortType = (type) => (type ?? "").split(".").pop()
const topicOf = (stream) => (stream.topic ?? stream.wire ?? stream.name).replace(/^\/+/, "").replace(/^dimos-domains\/[^/]+\//, "")

export const blueprintView = {
    layers: () => ["topics", "rpc"],
    layouts: () => [["flow", "Flow (layered)"], ["ring", "Ring"]],
    filters: () => [],

    async sourceList(app, container) {
        const list = await this.list(app)
        document.querySelector("#file-count").textContent = plural(list.length, "blueprint")
        const filter = h("input", { type: "search", placeholder: "Filter blueprints", style: { width: "100%", marginBottom: "6px", background: "var(--bg)", border: "1px solid var(--line)", borderRadius: "6px", padding: "3px 7px" } })
        const rows = h("div")
        const draw = () => {
            const query = filter.value.toLowerCase()
            fill(rows, ...list.filter((item) => item.name.includes(query)).map((item) => h("div", {
                class: `file ${item.changed ? "modified" : ""} ${item.name === app.route.name ? "selected" : ""}`,
                title: `${item.file ?? ""}`,
                onclick: () => navigate({ view: "blueprint", name: item.name }),
            }, item.name)))
        }
        filter.addEventListener("input", draw)
        draw()
        fill(container, filter, rows)
    },

    async list(app) {
        if (!this.cachedList) {
            const result = await api("/api/blueprints")
            const changed = new Set(app.model.files.filter((file) => file.changed).map((file) => file.path))
            this.cachedList = (result.blueprints ?? []).map((item) => ({ ...item, changed: item.file && changed.has(item.file) }))
                .sort((a, b) => Number(b.changed) - Number(a.changed) || a.name.localeCompare(b.name))
        }
        return this.cachedList
    },

    async render(app, route, { keepCamera }) {
        const world = app.world
        const dark = world.dark
        if (!route.name) {
            const list = await this.list(app)
            const preferred = list.find((item) => item.changed) ?? list.find((item) => item.name === "unitree-go2") ?? list[0]
            if (!preferred) {
                throw new Error("No blueprints found")
            }
            navigate({ view: "blueprint", name: preferred.name }, { replace: true })
            return
        }
        document.querySelector("#loading").textContent = `Loading blueprint ${route.name} (imports its modules)…`
        const result = await api(`/api/blueprint?name=${encodeURIComponent(route.name)}`)
        document.querySelector("#loading").textContent = "Loading…"
        const blueprint = result.blueprints?.[0]
        if (!blueprint || blueprint.error) {
            throw new Error(blueprint?.error ?? result.error ?? "blueprint failed to load")
        }
        const modules = blueprint.modules
        const changedFiles = new Set(app.model.files.filter((file) => file.changed).map((file) => file.path))

        // topics: who publishes, who subscribes
        const topics = new Map()
        for (const module of modules) {
            for (const stream of module.streams) {
                const name = topicOf(stream)
                if (!topics.has(name)) {
                    topics.set(name, { name, type: stream.type, publishers: [], subscribers: [] })
                }
                topics.get(name)[stream.direction === "in" ? "subscribers" : "publishers"].push({ module: module.name, stream })
            }
        }
        const moduleEdges = []
        for (const topic of topics.values()) {
            for (const publisher of topic.publishers) {
                for (const subscriber of topic.subscribers) {
                    if (publisher.module !== subscriber.module) {
                        moduleEdges.push({ from: publisher.module, to: subscriber.module, topic: topic.name })
                    }
                }
            }
        }
        const names = modules.map((module) => module.name)
        markBack(names, moduleEdges)
        const layout = app.layout.blueprint ?? "flow"
        const layers = layered(names, moduleEdges, { maxPerLayer: 12 })
        const positions = new Map()
        const sizes = new Map()
        modules.forEach((module, index) => {
            const inputs = module.streams.filter((stream) => stream.direction === "in").length
            const outputs = module.streams.length - inputs
            const depth = 7 + Math.max(inputs, outputs) * 2.4
            const height = 7 + Math.sqrt((module.rpcs?.length ?? 0) + 1) * 2
            sizes.set(module.name, { w: 13, d: depth, h: height })
            if (layout === "ring") {
                const angle = (index / modules.length) * Math.PI * 2
                const radius = Math.max(30, modules.length * 7)
                positions.set(module.name, new THREE.Vector3(Math.cos(angle) * radius, 0, Math.sin(angle) * radius))
            } else {
                const place = layers.get(module.name)
                positions.set(module.name, new THREE.Vector3(place.layer * 46, 0, (place.index - (place.count - 1) / 2) * 30))
            }
        })

        // buildings + ports
        const box = new THREE.Box3()
        const ports = new Map()
        const dish = new THREE.CylinderGeometry(1.1, 0.25, 0.7, 16, 1, true).translate(0, 0.35, 0)
        const mast = new THREE.CylinderGeometry(0.18, 0.18, 1, 8).translate(0, 0.5, 0)
        for (const module of modules) {
            const position = positions.get(module.name)
            const size = sizes.get(module.name)
            const changed = module.file && changedFiles.has(module.file)
            const color = changed ? css("--modified") : folderColor(module.file ?? module.class, dark, 0.3)
            const building = new THREE.Mesh(new THREE.BoxGeometry(size.w, size.h, size.d).translate(0, size.h / 2, 0), new THREE.MeshStandardMaterial({ color, roughness: 0.6 }))
            building.position.copy(position)
            world.add(world.pickable(building, { type: "module", id: module.name, module }))
            const outline = new THREE.LineSegments(new THREE.EdgesGeometry(building.geometry), new THREE.LineBasicMaterial({ color: dark ? "#c2d8e5" : "#587389", transparent: true, opacity: 0.4 }))
            outline.position.copy(position)
            world.add(outline)
            world.label(module.class.split(".").pop(), position.clone().add(new THREE.Vector3(0, size.h + 2.2, 0)), "big")
            box.expandByPoint(position.clone().add(new THREE.Vector3(-size.w, 0, -size.d))).expandByPoint(position.clone().add(new THREE.Vector3(size.w, size.h + 10, size.d)))
            const inputs = module.streams.filter((stream) => stream.direction === "in")
            const outputs = module.streams.filter((stream) => stream.direction !== "in")
            const portZ = (index, count) => (index - (count - 1) / 2) * 2.2
            inputs.forEach((stream, index) => {
                const topic = topicOf(stream)
                const at = position.clone().add(new THREE.Vector3(-size.w / 2 - 0.6, size.h * 0.55, portZ(index, inputs.length)))
                const mesh = new THREE.Mesh(dish, new THREE.MeshStandardMaterial({ color: topicColor(topic, dark), side: THREE.DoubleSide }))
                mesh.position.copy(at)
                mesh.rotation.z = Math.PI / 2
                world.add(world.pickable(mesh, { type: "port", id: `${module.name}.${stream.name}`, module, stream, topic: topics.get(topic) }))
                ports.set(`${module.name}|in|${topic}`, at.clone().add(new THREE.Vector3(-0.6, 0, 0)))
            })
            outputs.forEach((stream, index) => {
                const topic = topicOf(stream)
                const at = position.clone().add(new THREE.Vector3(size.w / 2 + 0.4, size.h * 0.55, portZ(index, outputs.length)))
                const pole = new THREE.Mesh(mast, new THREE.MeshStandardMaterial({ color: topicColor(topic, dark) }))
                pole.position.copy(at)
                pole.rotation.z = -Math.PI / 2
                pole.scale.set(1, 1.6, 1)
                const head = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.7, 0.7), new THREE.MeshStandardMaterial({ color: topicColor(topic, dark) }))
                head.position.copy(at.clone().add(new THREE.Vector3(1.6, 0, 0)))
                world.add(world.pickable(head, { type: "port", id: `${module.name}.${stream.name}`, module, stream, topic: topics.get(topic) }))
                world.add(pole)
                ports.set(`${module.name}|out|${topic}`, at.clone().add(new THREE.Vector3(1.9, 0, 0)))
            })
        }

        // topic pipes: up from the mast to the topic's lane, across, down into the dish
        const pipes = new LineBatch()
        const pipeRefs = []
        const topicList = [...topics.values()].sort((a, b) => a.name.localeCompare(b.name))
        const laneOf = new Map(topicList.map((topic, index) => [topic.name, 18 + index * 1.3]))
        let dangling = 0
        let unfed = 0
        if (app.layers.topics) {
            for (const edge of moduleEdges) {
                if (edge.topic === "tf" || edge.topic === "tf_static") {
                    continue
                }
                const from = ports.get(`${edge.from}|out|${edge.topic}`)
                const to = ports.get(`${edge.to}|in|${edge.topic}`)
                if (!from || !to) {
                    continue
                }
                const lane = laneOf.get(edge.topic) + (edge.back ? 10 : 0)
                const sideways = edge.back ? 18 : 0
                const points = new THREE.CatmullRomCurve3([
                    from,
                    from.clone().add(new THREE.Vector3(3, 0, 0)),
                    new THREE.Vector3(from.x + 6, lane, from.z + sideways),
                    new THREE.Vector3(to.x - 6, lane, to.z + sideways),
                    to.clone().add(new THREE.Vector3(-3, 0, 0)),
                    to,
                ], false, "catmullrom", 0.2).getPoints(60)
                const color = topicColor(edge.topic, dark)
                const index = pipes.add(points, color, 0.9)
                pipeRefs[index] = { edge, baseAlpha: 0.9 }
                // a soft tube under the pulse line so the pipe reads as a road
                const tube = flowTube(world, new THREE.CatmullRomCurve3(points), color, { radius: 0.32, speed: 9, dash: 5, opacity: 0.25 })
                pipeRefs[index].tube = tube
            }
            world.batch(pipes)
            // topic labels at lane height, once per topic
            for (const topic of topicList) {
                if (!topic.publishers.length || !topic.subscribers.length) {
                    continue
                }
                const from = ports.get(`${topic.publishers[0].module}|out|${topic.name}`)
                if (from) {
                    world.label(`${topic.name} · ${shortType(topic.type)}`, new THREE.Vector3(from.x + 10, laneOf.get(topic.name) + 0.9, from.z), "topic")
                }
            }
            // outputs nobody listens to: a short stub; inputs nobody feeds: a red marker
            for (const topic of topicList) {
                if (!topic.subscribers.length) {
                    for (const publisher of topic.publishers) {
                        const from = ports.get(`${publisher.module}|out|${topic.name}`)
                        if (from) {
                            dangling += 1
                            pipes.add([from, from.clone().add(new THREE.Vector3(4, 2, 0))], dark ? "#5f6b78" : "#9aa5b1", 0.5)
                        }
                    }
                }
                if (!topic.publishers.length) {
                    for (const subscriber of topic.subscribers) {
                        const to = ports.get(`${subscriber.module}|in|${topic.name}`)
                        if (to) {
                            unfed += 1
                            const marker = new THREE.Mesh(new THREE.ConeGeometry(0.6, 1.4, 4), new THREE.MeshBasicMaterial({ color: css("--danger") }))
                            marker.position.copy(to.clone().add(new THREE.Vector3(-2, 1.4, 0)))
                            marker.rotation.z = Math.PI
                            world.add(world.pickable(marker, { type: "port", id: `${subscriber.module}.${subscriber.stream.name}`, module: modules.find((module) => module.name === subscriber.module), stream: subscriber.stream, topic, unfed: true }))
                        }
                    }
                }
            }
        }

        // rpc references: purple arches from caller to provider
        const rpcLines = new LineBatch()
        let rpcCount = 0
        if (app.layers.rpc) {
            for (const module of modules) {
                for (const ref of module.refs ?? []) {
                    const from = positions.get(module.name)
                    const to = positions.get(ref.provider)
                    if (!from || !to) {
                        continue
                    }
                    rpcCount += 1
                    const a = from.clone().add(new THREE.Vector3(0, sizes.get(module.name).h, 0))
                    const b = to.clone().add(new THREE.Vector3(0, sizes.get(ref.provider).h, 0))
                    const mid = a.clone().add(b).multiplyScalar(0.5)
                    mid.y = Math.max(a.y, b.y) + 8 + a.distanceTo(b) * 0.25
                    rpcLines.add(new THREE.QuadraticBezierCurve3(a, mid, b).getPoints(30), "#dc97ec", 0.85)
                }
            }
            world.batch(rpcLines)
        }

        this.focusOn = (moduleName, topicName) => pipes.restyle((curve, index) => {
            const ref = pipeRefs[index]
            if (!ref) {
                return 0.5
            }
            const focused = !!(moduleName || topicName)
            const hit = topicName ? ref.edge.topic === topicName : ref.edge.from === moduleName || ref.edge.to === moduleName
            if (ref.tube) {
                ref.tube.userData.setStrength(!focused || hit ? 1 : 0.08)
            }
            return !focused ? ref.baseAlpha : hit ? 1 : 0.08
        })
        world.on("hover", (info, event) => {
            if (!info) {
                showTooltip(null)
                this.focusOn(null)
                return
            }
            if (info.type === "module") {
                const module = info.module
                const inputs = module.streams.filter((stream) => stream.direction === "in").length
                showTooltip(event, module.class.split(".").pop(), `${inputs} in · ${module.streams.length - inputs} out · ${plural(module.rpcs?.length ?? 0, "rpc")}`)
                this.focusOn(module.name)
            } else if (info.type === "port") {
                const topic = info.topic
                showTooltip(event, `${info.stream.name} → ${topic.name}`, `${shortType(info.stream.type)} · ${topic.publishers.length} publisher${topic.publishers.length === 1 ? "" : "s"}, ${topic.subscribers.length} subscriber${topic.subscribers.length === 1 ? "" : "s"}${info.unfed ? " · nothing publishes this" : ""}`)
                this.focusOn(null, topic.name)
            }
        })
        world.on("click", (info) => select(info))
        world.on("dblclick", (info) => {
            if (info.module?.file) {
                navigate({ view: "file", path: info.module.file })
            }
        })
        this.topics = topics

        document.querySelector("#scene-title").textContent = `blueprint ${blueprint.name}`
        document.querySelector("#scene-description").textContent = `${plural(modules.length, "module")}, ${plural(moduleEdges.length, "topic link")}${rpcCount ? `, ${plural(rpcCount, "RPC reference")}` : ""}. Each topic flies at its own height; moving dashes and arrows show which way data goes (tf left out: it reaches every module).${unfed ? ` ${unfed} inputs have no publisher (red).` : ""}${dangling ? ` ${dangling} outputs go nowhere.` : ""}`
        legend([
            ...topicList.filter((topic) => topic.publishers.length && topic.subscribers.length).slice(0, 7).map((topic) => [topicColor(topic.name, dark), topic.name]),
            ["#dc97ec", "RPC reference"], ["--danger", "input nobody publishes"], ["--modified", "module changed in this PR"],
        ])
        if (!keepCamera) {
            world.frame(box, { direction: new THREE.Vector3(-0.2, 0.55, 1), padding: 1.12 })
        }
    },

    inspect(app, info, panel) {
        if (info.type === "module") {
            const module = info.module
            const inputs = module.streams.filter((stream) => stream.direction === "in")
            const outputs = module.streams.filter((stream) => stream.direction !== "in")
            const streamRow = (stream) => h("button", { onclick: () => this.focusOn?.(null, topicOf(stream)) }, h("span", {}, stream.name), h("small", {}, `${topicOf(stream) !== stream.name ? `${topicOf(stream)} · ` : ""}${shortType(stream.type)}`))
            fill(panel, 
                h("h2", {}, module.class.split(".").pop()),
                h("small", {}, `${module.name}${module.file ? ` · ${module.file}:${module.line ?? ""}` : ""}`),
                module.summary || module.doc ? h("p", {}, (module.summary || module.doc).split("\n")[0]) : null,
                h("div", { class: "stats" }, h("div", {}, h("b", {}, inputs.length), h("span", {}, "inputs")), h("div", {}, h("b", {}, outputs.length), h("span", {}, "outputs")), h("div", {}, h("b", {}, module.rpcs?.length ?? 0), h("span", {}, "rpcs"))),
                module.file ? h("button", { class: "primary", onclick: () => navigate({ view: "file", path: module.file }) }, "Go inside the module's file") : null,
                h("h3", {}, "INPUTS (dishes)"), h("div", { class: "list" }, inputs.map(streamRow)),
                h("h3", {}, "OUTPUTS (masts)"), h("div", { class: "list" }, outputs.map(streamRow)),
                module.refs?.length ? h("h3", {}, "CALLS RPCS ON") : null,
                module.refs?.length ? h("div", { class: "list" }, module.refs.map((ref) => h("button", {}, h("span", {}, ref.provider), h("small", {}, (ref.methods ?? []).slice(0, 3).join(", "))))) : null,
                module.rpcs?.length ? h("h3", {}, "RPCS") : null,
                module.rpcs?.length ? h("p", { class: "muted" }, module.rpcs.slice(0, 30).join(", ")) : null,
            )
            return true
        }
        if (info.type === "port") {
            const topic = info.topic
            fill(panel, 
                h("h2", {}, topic.name),
                h("small", {}, `topic · ${topic.type ?? ""}`),
                h("h3", {}, "PUBLISHED BY"), h("div", { class: "list" }, topic.publishers.map((item) => h("button", {}, h("span", {}, item.module), h("small", {}, item.stream.name)))),
                topic.publishers.length ? null : h("p", { class: "muted" }, "Nothing in this blueprint publishes it, so this input never receives data."),
                h("h3", {}, "SUBSCRIBED BY"), h("div", { class: "list" }, topic.subscribers.map((item) => h("button", {}, h("span", {}, item.module), h("small", {}, item.stream.name)))),
                topic.subscribers.length ? null : h("p", { class: "muted" }, "Nobody in this blueprint subscribes."),
            )
            this.focusOn?.(null, topic.name)
            return true
        }
        return false
    },
}

function markBack(nodes, edges) {
    const adjacency = new Map(nodes.map((node) => [node, []]))
    edges.forEach((edge) => adjacency.get(edge.from)?.push(edge))
    const state = new Map()
    const hasIncoming = new Set(edges.map((edge) => edge.to))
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
    ;[...nodes.filter((node) => !hasIncoming.has(node)), ...nodes].forEach((node) => !state.has(node) && visit(node))
}
