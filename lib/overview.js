// PR overview: changed files grouped into components (a Rust crate + its Python wrapper, a module folder, ...),
// with import counts and stream topics between the groups.
import { join, dirname } from "jsr:@std/path@1.1.2"
import { exists } from "jsr:@std/fs@1.0.19"
import { categorizeFile } from "./categorize.js"
import { TEST_PATTERN } from "./model.js"

const IN_OUT_PY = /^\s+(\w+)\s*:\s*(In|Out)\[\s*([\w.]+)/gm
const IN_OUT_RS = /^\s*(?:pub\s+)?(\w+)\s*:\s*(Input|Output)<\s*([\w:]+)/gm

/** The folder that names a component: nearest ancestor holding Cargo.toml or module.py (a `rust/` crate folds into its parent). */
async function componentOf(root, path, cache) {
    let folder = dirname(path)
    const visited = []
    while (folder && folder !== ".") {
        if (cache.has(folder)) {
            const found = cache.get(folder)
            visited.forEach((seen) => cache.set(seen, found))
            return found
        }
        visited.push(folder)
        const isCrate = await exists(join(root, folder, "Cargo.toml"))
        const hasModule = await exists(join(root, folder, "module.py"))
        if (isCrate || hasModule) {
            let component = folder
            const name = folder.split("/").pop()
            if (isCrate && ["rust", "py", "rs", "native"].includes(name)) {
                component = dirname(folder)
            }
            visited.forEach((seen) => cache.set(seen, component))
            return component
        }
        folder = folder.includes("/") ? dirname(folder) : ""
    }
    // no marker: the first three folders (dimos/msgs/gsc_msgs), or the top folder for shallow paths
    const parts = path.split("/").slice(0, -1)
    return parts.slice(0, Math.min(3, parts.length)).join("/") || "."
}

async function portsIn(root, paths) {
    const ports = []
    for (const path of paths) {
        if (!/\.(py|rs)$/.test(path)) {
            continue
        }
        let text
        try {
            text = await Deno.readTextFile(join(root, path))
        } catch {
            continue
        }
        const pattern = path.endsWith(".py") ? IN_OUT_PY : IN_OUT_RS
        for (const match of text.matchAll(pattern)) {
            const direction = match[2].startsWith("In") ? "in" : "out"
            ports.push({ name: match[1], direction, type: match[3].split(/[.:]/).pop(), file: path })
        }
    }
    return ports
}

const MODULE_CLASS_PY = /^class\s+(\w+)\s*\(([^)]*)\)\s*:/gm
const MODULE_STRUCT_RS = /#\[derive\([^)]*\bModule\b[^)]*\)\][\s\S]{0,200}?pub\s+struct\s+(\w+)/g

/**
 * Modules in a part: Python classes deriving from Module/NativeModule, Rust structs with #[derive(Module)].
 * A Python wrapper and its Rust struct of the same name are one module. Size = the lines of every file in the part
 * the module's own files reach through imports (its helpers), so a big controller looks big.
 */
async function modulesIn(state, group, paths) {
    const byName = new Map()
    for (const path of paths) {
        // modules declared inside tests are fixtures, not part of the design
        if (TEST_PATTERN.test(path) || /(^|\/)(fake|mock|demo)_?\w*\.(py|rs)$|smoke/i.test(path)) {
            continue
        }
        let text
        try {
            text = await Deno.readTextFile(join(state.root, path))
        } catch {
            continue
        }
        const found = []
        if (path.endsWith(".py")) {
            for (const match of text.matchAll(MODULE_CLASS_PY)) {
                if (/\b(Native)?Module\b|ModuleBase/.test(match[2]) && !/Config|Spec|Api$/.test(match[1])) {
                    found.push(match[1])
                }
            }
        } else if (path.endsWith(".rs")) {
            for (const match of text.matchAll(MODULE_STRUCT_RS)) {
                found.push(match[1])
            }
        }
        for (const name of found) {
            if (!byName.has(name)) {
                byName.set(name, { name, files: [], ports: [] })
            }
            byName.get(name).files.push(path)
        }
    }
    const model = state.analysis.model
    const inPart = new Set(paths)
    const outgoing = new Map()
    for (const edge of model.edges) {
        if (inPart.has(edge.from) && inPart.has(edge.to)) {
            if (!outgoing.has(edge.from)) {
                outgoing.set(edge.from, [])
            }
            outgoing.get(edge.from).push(edge.to)
        }
    }
    const linesOf = (path) => state.analysis.filesByPath.get(path)?.lines ?? 0
    const modules = [...byName.values()]
    for (const module of modules) {
        const reach = new Set(module.files)
        const queue = [...module.files]
        while (queue.length) {
            const next = queue.pop()
            for (const to of outgoing.get(next) ?? []) {
                if (!reach.has(to)) {
                    reach.add(to)
                    queue.push(to)
                }
            }
        }
        module.lines = [...reach].reduce((sum, path) => sum + linesOf(path), 0)
        module.reach = reach.size
        module.ports = group.ports.filter((port) => module.files.includes(port.file))
        module.inputs = module.ports.filter((port) => port.direction === "in").length
        module.outputs = module.ports.length - module.inputs
    }
    return modules.sort((a, b) => b.lines - a.lines)
}

/**
 * @param {any} state server state (root, analysis, target)
 */
export async function buildOverview(state) {
    const model = state.analysis.model
    const root = state.root
    const cache = new Map()
    const changed = model.files.filter((file) => file.changed)
    const otherChanged = []
    // changed non-source files (docs, configs) still belong to the picture
    const groups = new Map()
    const groupFor = (id) => {
        if (!groups.has(id)) {
            groups.set(id, { id, name: id.split("/").pop(), path: id, files: [], languages: new Set(), additions: 0, deletions: 0, added: 0, modified: 0, deleted: 0 })
        }
        return groups.get(id)
    }
    for (const file of changed) {
        const component = await componentOf(root, file.path, cache)
        const group = groupFor(component)
        group.files.push({ path: file.path, status: file.changed, lines: file.lines, additions: file.additions ?? 0, deletions: file.deletions ?? 0, language: file.language, category: categorizeFile(state.analysis.filesByPath.get(file.path)) })
        group.languages.add(file.language)
        group.additions += file.additions ?? 0
        group.deletions += file.deletions ?? 0
        group[file.changed === "added" ? "added" : file.changed === "deleted" ? "deleted" : "modified"] += 1
    }
    // small groups fold into "other changes" (remembering their folders)
    const totalChanged = [...groups.values()].reduce((sum, group) => sum + group.additions + group.deletions, 0) || 1
    const main = []
    const other = { id: "__other__", name: "other changes", path: "", files: [], languages: new Set(), additions: 0, deletions: 0, added: 0, modified: 0, deleted: 0, folders: [] }
    for (const group of groups.values()) {
        const weight = (group.additions + group.deletions) / totalChanged
        if (group.files.length >= 3 || weight >= 0.04) {
            main.push(group)
        } else {
            other.files.push(...group.files)
            other.folders.push(group.path)
            group.languages.forEach((language) => other.languages.add(language))
            for (const key of ["additions", "deletions", "added", "modified", "deleted"]) {
                other[key] += group[key]
            }
        }
    }
    if (other.files.length) {
        main.push(other)
    }
    // name each part by the deepest folder all its changed files share (dimos/robot/deeprobotics/m20 → "m20")
    for (const group of main) {
        if (group.id === "__other__") {
            continue
        }
        const folders = group.files.map((file) => file.path.split("/").slice(0, -1))
        let common = folders[0] ?? []
        for (const parts of folders) {
            let index = 0
            while (index < common.length && common[index] === parts[index]) {
                index += 1
            }
            common = common.slice(0, index)
        }
        if (common.length > group.path.split("/").length) {
            group.name = common.at(-1)
            group.home = common.join("/")
        }
        // a crate's src/ or rust/ is not a good name
        if (["src", "rust", "py"].includes(group.name)) {
            group.name = group.path.split("/").pop()
        }
    }
    // which group does any repo file belong to (all files in a component folder, changed or not)
    const memberOf = new Map()
    for (const group of main) {
        for (const file of group.files) {
            memberOf.set(file.path, group.id)
        }
    }
    for (const file of model.files) {
        if (memberOf.has(file.path)) {
            continue
        }
        const owner = main.find((group) => group.id !== "__other__" && (file.path.startsWith(`${group.path}/`)))
        if (owner) {
            memberOf.set(file.path, owner.id)
        }
    }
    // ports per group, from every file in the component (the Python wrapper may be unchanged)
    for (const group of main) {
        const paths = group.id === "__other__" ? group.files.map((file) => file.path) : model.files.filter((file) => memberOf.get(file.path) === group.id).map((file) => file.path)
        group.ports = await portsIn(root, paths)
        group.modules = await modulesIn(state, group, paths)
        // the files that define a module are drawn as part of that module's machine
        const moduleFiles = new Set(group.modules.flatMap((module) => module.files))
        for (const file of group.files) {
            if (moduleFiles.has(file.path)) {
                file.category = "module"
                file.module = group.modules.find((module) => module.files.includes(file.path))?.name
            }
        }
        group.allFiles = paths.length
        group.languages = [...group.languages]
        // floor level: how many files in the repo depend (directly or not) on this part's files
        const dependentCounts = paths.map((path) => model.files.find((file) => file.path === path)?.metrics?.dependents ?? 0)
        group.dependents = Math.max(0, ...dependentCounts)
        group.kind = group.languages.includes("rust") && group.languages.includes("python") ? "Rust + Python" : group.languages.includes("rust") ? "Rust" : "Python"
    }
    // imports between groups, and the unchanged code they lean on most
    const importCounts = new Map()
    const outside = new Map()
    for (const edge of model.edges) {
        const from = memberOf.get(edge.from)
        const to = memberOf.get(edge.to)
        if (from && to && from !== to) {
            const key = `${from}|${to}`
            importCounts.set(key, (importCounts.get(key) ?? 0) + 1)
        } else if (from && !to) {
            const area = edge.to.split("/").slice(0, 2).join("/")
            const key = `${from}|${area}`
            outside.set(key, (outside.get(key) ?? 0) + 1)
        }
    }
    const imports = [...importCounts].map(([key, count]) => {
        const [from, to] = key.split("|")
        return { from, to, count }
    })
    const outsideTotals = new Map()
    for (const [key, count] of outside) {
        const area = key.split("|")[1]
        outsideTotals.set(area, (outsideTotals.get(area) ?? 0) + count)
    }
    const neighbors = [...outsideTotals].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([area, count]) => ({
        id: `ext:${area}`, name: area, count,
        dependents: Math.max(0, ...model.files.filter((file) => file.path.startsWith(`${area}/`)).map((file) => file.metrics?.dependents ?? 0)),
    }))
    const neighborIds = new Set(neighbors.map((neighbor) => neighbor.name))
    const neighborEdges = [...outside].map(([key, count]) => {
        const [from, area] = key.split("|")
        return { from, to: `ext:${area}`, count }
    }).filter((edge) => neighborIds.has(edge.to.slice(4)))
    // topics: an output in one group feeds an input of the same name in another (default blueprint wiring).
    // tf goes everywhere, so it would only add noise between every pair of parts.
    const NOISY_TOPICS = new Set(["tf", "tf_static"])
    const topics = []
    for (const source of main) {
        for (const out of source.ports.filter((port) => port.direction === "out" && !NOISY_TOPICS.has(port.name))) {
            for (const target of main) {
                if (target === source) {
                    continue
                }
                const input = target.ports.find((port) => port.direction === "in" && port.name === out.name)
                if (input && !topics.some((topic) => topic.from === source.id && topic.to === target.id && topic.name === out.name)) {
                    topics.push({ from: source.id, to: target.id, name: out.name, type: out.type })
                }
            }
        }
    }
    // containers: every folder that holds two or more parts (mapping/ holds dim_slam and ray_tracing; m20/ holds controller and its own files);
    // a folder holding exactly the same parts as one of its subfolders is skipped (the deeper one names them better), and so is the folder holding everything
    const folderOf = (group) => group.home ?? group.path
    const parts = main.filter((group) => group.id !== "__other__")
    const holds = (folder, group) => folderOf(group) === folder || folderOf(group).startsWith(`${folder}/`)
    const folders = new Set()
    for (const group of parts) {
        const segments = folderOf(group).split("/")
        for (let depth = 1; depth <= segments.length; depth++) {
            folders.add(segments.slice(0, depth).join("/"))
        }
    }
    const membersOf = new Map([...folders].map((folder) => [folder, parts.filter((group) => holds(folder, group)).map((group) => group.id)]))
    const containers = []
    for (const [folder, members] of membersOf) {
        if (members.length < 2 || members.length === parts.length) {
            continue
        }
        const sameAsSubfolder = [...membersOf].some(([other, otherMembers]) => other.startsWith(`${folder}/`) && otherMembers.length === members.length)
        if (sameAsSubfolder) {
            continue
        }
        containers.push({ id: `container:${folder}`, folder, name: folder.split("/").pop(), members })
        for (const group of parts) {
            if (folderOf(group) === folder) {
                // the part made of the files sitting directly in the folder (not in its subfolders)
                group.name = `${group.name.replace(/\/ top-level files$/, "")}/ top-level files`
            }
        }
    }
    // a part belongs to its innermost container
    for (const group of main) {
        const holders = containers.filter((container) => container.members.includes(group.id)).sort((a, b) => b.folder.length - a.folder.length)
        group.container = holders[0]?.id ?? null
    }
    return {
        title: state.target.title,
        containers,
        groups: main.map((group) => ({ ...group, files: group.files.sort((a, b) => (b.additions + b.deletions) - (a.additions + a.deletions)) })),
        imports, topics, neighbors, neighborEdges,
    }
}
