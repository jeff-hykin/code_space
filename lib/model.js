// Turns per-file extractions (SCHEMA.md) into one graph: resolved imports, calls, cycles, metrics, smells.
import { dirname, join, normalize as normalizePath } from "jsr:@std/path@1.1.2"

const UTIL_PATTERN = /(^|\/)(utils?|helpers?|common|constants?|types|typing|_typing|compat|logging|log|conftest|testing|test_utils|errors?|exceptions?)(\/|\.py$|\.rs$|_)/i
export const TEST_PATTERN = /(^|\/)(tests?|test_[^/]*\.py|[^/]*_test\.py|conftest\.py|benches)(\/|$)/i

/** @param {string} path */
export const folderOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".")

/**
 * Python: dotted module name -> repo file, trying each source root ("" plus any folder holding a top-level package).
 * @param {Set<string>} fileSet
 * @param {string[]} sourceRoots
 */
function pythonModuleToFile(moduleName, fileSet, sourceRoots) {
    const relative = moduleName.replace(/\./g, "/")
    for (const sourceRoot of sourceRoots) {
        const base = sourceRoot ? `${sourceRoot}/${relative}` : relative
        if (fileSet.has(`${base}.py`)) {
            return `${base}.py`
        }
        if (fileSet.has(`${base}/__init__.py`)) {
            return `${base}/__init__.py`
        }
    }
    return null
}

/** Resolve `from ..x import y` against the importing file's package. */
function absolutePythonModule(file, imp) {
    if (!imp.level) {
        return imp.module
    }
    const parts = file.path.split("/").slice(0, -1)
    const up = imp.level - 1
    const base = up > 0 ? parts.slice(0, parts.length - up) : parts
    return [...base, ...(imp.module ? imp.module.split(".") : [])].join(".")
}

/** Rust: crates are folders with a Cargo.toml; module paths resolve from the crate's src/lib.rs or main.rs. */
function rustCrates(files, manifests) {
    const crates = []
    for (const manifest of manifests) {
        if (!manifest.endsWith("Cargo.toml")) {
            continue
        }
        const dir = manifest === "Cargo.toml" ? "" : manifest.slice(0, -"/Cargo.toml".length)
        const prefix = dir ? `${dir}/` : ""
        const rootFile = [`${prefix}src/lib.rs`, `${prefix}src/main.rs`].find((path) => files.has(path))
        if (rootFile) {
            crates.push({ dir, rootFile, name: dir.split("/").at(-1)?.replace(/-/g, "_") ?? "" })
        }
    }
    // deepest first so nested crates win
    return crates.sort((a, b) => b.dir.length - a.dir.length)
}

function rustModuleDir(path) {
    // foo/mod.rs, lib.rs, main.rs own their folder; foo.rs owns foo/
    if (/(^|\/)(mod|lib|main)\.rs$/.test(path)) {
        return dirname(path)
    }
    return path.slice(0, -3)
}

function rustPathToFile(segments, fromFile, crate, fileSet, cratesByName) {
    let baseDir
    let rest = [...segments]
    if (rest[0] === "crate") {
        baseDir = dirname(crate.rootFile)
        rest = rest.slice(1)
    } else if (rest[0] === "self") {
        baseDir = rustModuleDir(fromFile)
        rest = rest.slice(1)
    } else if (rest[0] === "super") {
        baseDir = rustModuleDir(fromFile)
        while (rest[0] === "super") {
            baseDir = dirname(baseDir)
            rest = rest.slice(1)
        }
    } else if (cratesByName.has(rest[0])) {
        const other = cratesByName.get(rest[0])
        baseDir = dirname(other.rootFile)
        rest = rest.slice(1)
        if (rest.length === 0) {
            return other.rootFile
        }
    } else {
        return null
    }
    // longest prefix that is a file
    let found = null
    for (let length = 1; length <= rest.length; length++) {
        const stem = normalizePath(join(baseDir, ...rest.slice(0, length)))
        if (fileSet.has(`${stem}.rs`)) {
            found = `${stem}.rs`
        } else if (fileSet.has(`${stem}/mod.rs`)) {
            found = `${stem}/mod.rs`
        } else {
            break
        }
    }
    if (!found && rest.length) {
        // `use crate::Thing` with Thing defined in the crate root
        const rootLike = [join(baseDir, "lib.rs"), join(baseDir, "main.rs"), join(baseDir, "mod.rs")].map((path) => normalizePath(path))
        found = rootLike.find((path) => fileSet.has(path)) ?? null
    }
    return found
}

/**
 * @param {{ files: any[], manifests: string[], dependencies: any[], installedPython?: Map<string, any>, changed?: Map<string, any>, assets?: any[] }} input
 */
export function buildModel({ files, manifests, dependencies, changed = new Map(), assets = [] }) {
    const fileSet = new Set(files.map((file) => file.path))
    const byPath = new Map(files.map((file) => [file.path, file]))

    // python source roots: "" plus folders that contain a top-level package referenced by imports
    const sourceRoots = [""]
    for (const file of files) {
        const match = file.path.match(/^(.*?\/)?(src|python|lib)\/[^/]+\/__init__\.py$/)
        if (match) {
            const sourceRoot = `${match[1] ?? ""}${match[2]}`
            if (!sourceRoots.includes(sourceRoot)) {
                sourceRoots.push(sourceRoot)
            }
        }
    }
    const crates = rustCrates(fileSet, manifests)
    const cratesByName = new Map(crates.map((crate) => [crate.name, crate]))
    const crateOf = (path) => crates.find((crate) => !crate.dir || path.startsWith(`${crate.dir}/`))

    // which external package an import belongs to
    const externalByImport = new Map()
    for (const dep of dependencies) {
        for (const importName of dep.importNames) {
            externalByImport.set(`${dep.ecosystem}:${importName}`, dep)
        }
    }
    const externals = new Map()
    const externalFor = (language, top) => {
        const id = `ext:${language}:${top}`
        if (!externals.has(id)) {
            const dep = externalByImport.get(`${language}:${top}`)
            const stdlib = language === "rust" ? ["std", "core", "alloc"].includes(top) : PYTHON_STDLIB.has(top)
            externals.set(id, {
                id, name: dep?.name ?? top, importName: top, language, ecosystem: dep?.ecosystem ?? language,
                bytes: dep?.bytes ?? null, files: dep?.files ?? null, version: dep?.version ?? null, declared: !!dep,
                declaredIn: dep?.declaredIn ?? [], stdlib, importers: new Set(), importCount: 0,
            })
        }
        return externals.get(id)
    }

    const edges = []
    const externalEdges = []
    for (const file of files) {
        for (const imp of file.imports ?? []) {
            let target = null
            let names = imp.names ?? []
            let externalTop = null
            if (file.language === "python") {
                const absolute = absolutePythonModule(file, imp)
                target = pythonModuleToFile(absolute, fileSet, sourceRoots)
                // `from pkg import submodule` → the submodule's file when it exists
                const submoduleTargets = []
                for (const name of names) {
                    const sub = pythonModuleToFile(`${absolute}.${name}`, fileSet, sourceRoots)
                    if (sub) {
                        submoduleTargets.push([sub, name])
                    }
                }
                for (const [sub, name] of submoduleTargets) {
                    edges.push({ from: file.path, to: sub, names: [name], line: imp.line, typeOnly: !!imp.typeOnly, kind: "import" })
                }
                if (submoduleTargets.length === names.length && names.length) {
                    continue
                }
                if (!target && !imp.level) {
                    externalTop = absolute.split(".")[0]
                }
            } else if (file.language === "rust") {
                const segments = imp.module.split("::").filter(Boolean)
                const crate = crateOf(file.path)
                if (crate) {
                    target = rustPathToFile(segments, file.path, crate, fileSet, cratesByName)
                    if (!target && segments[0] === "mod") {
                        target = null
                    }
                }
                if (!target && !["crate", "self", "super"].includes(segments[0])) {
                    externalTop = segments[0]
                }
            }
            if (target && target !== file.path) {
                // Rust `use crate::X` / `use super::X` back up to an ancestor module is name lookup, not a dependency loop
                const upward = file.language === "rust" && /(^|\/)(lib|main|mod)\.rs$/.test(target) && file.path.startsWith(`${dirname(target)}/`) && !imp.module.startsWith("self::")
                edges.push({ from: file.path, to: target, names, line: imp.line, typeOnly: !!imp.typeOnly || upward, upward, kind: "import" })
            } else if (externalTop) {
                const external = externalFor(file.language, externalTop)
                external.importers.add(file.path)
                external.importCount += 1
                externalEdges.push({ from: file.path, to: external.id, line: imp.line, names })
            }
        }
    }
    dedupeEdges(edges)

    // cycles (Tarjan SCC, runtime imports only) and DFS back edges for the tree layouts
    const runtimeEdges = edges.filter((edge) => !edge.typeOnly)
    const { components } = stronglyConnected([...fileSet], runtimeEdges)
    const cycles = components.filter((component) => component.length > 1)
    const cycleOf = new Map()
    cycles.forEach((component, index) => component.forEach((path) => cycleOf.set(path, index)))
    markBackEdges([...fileSet].sort(), runtimeEdges)
    for (const edge of runtimeEdges) {
        edge.inCycle = cycleOf.has(edge.from) && cycleOf.get(edge.from) === cycleOf.get(edge.to)
    }

    // metrics
    const outgoing = new Map([...fileSet].map((path) => [path, []]))
    const incoming = new Map([...fileSet].map((path) => [path, []]))
    for (const edge of edges) {
        outgoing.get(edge.from)?.push(edge.to)
        incoming.get(edge.to)?.push(edge.from)
    }
    const reach = transitiveReach([...fileSet], outgoing)
    const dependents = transitiveReach([...fileSet], incoming)
    const reachValues = [...reach.values()].sort((a, b) => a - b)
    const bigThreshold = Math.max(8, reachValues[Math.floor(reachValues.length * 0.8)] ?? 8)

    const fileNodes = files.map((file) => {
        const isTest = TEST_PATTERN.test(file.path)
        const internalOut = outgoing.get(file.path)?.length ?? 0
        const isUtil = UTIL_PATTERN.test(file.path) || (internalOut === 0 && (incoming.get(file.path)?.length ?? 0) > 3)
        const transitive = reach.get(file.path) ?? 0
        const functions = (file.symbols ?? []).filter((symbol) => symbol.kind === "function" || symbol.kind === "method")
        const maxComplexity = Math.max(0, ...functions.map((symbol) => symbol.complexity ?? 1))
        return {
            id: file.path, path: file.path, language: file.language, lines: file.lines, summary: file.summary ?? "",
            folder: folderOf(file.path), error: file.error ?? null, isTest, isUtil,
            isBig: !isUtil && (transitive >= bigThreshold || cycleOf.has(file.path)),
            cycle: cycleOf.get(file.path) ?? null,
            changed: changed.get(file.path)?.status ?? null,
            additions: changed.get(file.path)?.additions ?? 0,
            deletions: changed.get(file.path)?.deletions ?? 0,
            changedLines: changed.get(file.path)?.lines ?? [],
            counts: {
                classes: (file.symbols ?? []).filter((symbol) => ["class", "struct", "enum", "trait"].includes(symbol.kind)).length,
                functions: functions.length, consts: file.consts?.length ?? 0, env: file.env?.length ?? 0,
                files: file.files?.length ?? 0, hardcoded: file.hardcoded?.length ?? 0, loops: countLoops(functions),
            },
            metrics: {
                fanIn: incoming.get(file.path)?.length ?? 0, fanOut: internalOut, transitive,
                dependents: dependents.get(file.path) ?? 0,
                externals: externalEdges.filter((edge) => edge.from === file.path).length, maxComplexity,
            },
        }
    })
    // files deleted by a PR still show up, as ghosts
    for (const [path, info] of changed) {
        if (info.status === "deleted" && !fileSet.has(path) && /\.(py|rs)$/.test(path)) {
            fileNodes.push({ id: path, path, language: path.endsWith(".rs") ? "rust" : "python", lines: info.oldLines ?? 0, summary: "", folder: folderOf(path), error: null, isTest: TEST_PATTERN.test(path), isUtil: false, isBig: false, cycle: null, changed: "deleted", changedLines: [], counts: { classes: 0, functions: 0, consts: 0, env: 0, files: 0, hardcoded: 0, loops: 0 }, metrics: { fanIn: 0, fanOut: 0, transitive: 0, externals: 0, maxComplexity: 0 } })
        }
    }

    // spaghetti: per folder, how tangled its files' imports are
    const folders = new Map()
    for (const node of fileNodes) {
        if (!folders.has(node.folder)) {
            folders.set(node.folder, { id: node.folder, files: 0, lines: 0, internalEdges: 0, crossEdges: 0, cycles: new Set() })
        }
        const folder = folders.get(node.folder)
        folder.files += 1
        folder.lines += node.lines
        if (node.cycle !== null) {
            folder.cycles.add(node.cycle)
        }
    }
    for (const edge of edges) {
        const from = folders.get(folderOf(edge.from))
        if (folderOf(edge.from) === folderOf(edge.to)) {
            from.internalEdges += 1
        } else {
            from.crossEdges += 1
        }
    }
    const folderList = [...folders.values()].map((folder) => {
        const possible = Math.max(1, folder.files * (folder.files - 1))
        const density = folder.internalEdges / possible
        return { ...folder, cycles: folder.cycles.size, density, tangle: Math.round(100 * Math.min(1, density * 2 + folder.cycles.size * 0.15)) / 100 }
    })

    // env vars and key files, gathered across files
    const env = new Map()
    const keyFiles = new Map()
    for (const file of files) {
        for (const read of file.env ?? []) {
            if (!env.has(read.name)) {
                env.set(read.name, { id: `env:${read.name}`, name: read.name, readers: [] })
            }
            env.get(read.name).readers.push({ file: file.path, line: read.line, scope: read.scope, how: read.how, default: read.default })
        }
        for (const access of file.files ?? []) {
            if (!keyFiles.has(access.path)) {
                keyFiles.set(access.path, { id: `keyfile:${access.path}`, path: access.path, readers: [] })
            }
            keyFiles.get(access.path).readers.push({ file: file.path, line: access.line, scope: access.scope, mode: access.mode })
        }
    }

    const symbols = []
    for (const file of files) {
        for (const symbol of file.symbols ?? []) {
            symbols.push([file.path, symbol.qualname, symbol.kind, symbol.line])
        }
    }

    return {
        files: fileNodes,
        folders: folderList,
        edges,
        externals: [...externals.values()].map((external) => ({ ...external, importers: external.importers.size })),
        externalEdges,
        env: [...env.values()],
        keyFiles: [...keyFiles.values()],
        cycles,
        bigThreshold,
        symbols,
        assets,
        sourceRoots,
        crates: crates.map((crate) => ({ dir: crate.dir, name: crate.name, rootFile: crate.rootFile })),
    }
}

function countLoops(functions) {
    let count = 0
    const visit = (blocks) => {
        for (const block of blocks ?? []) {
            if (["for", "while", "loop"].includes(block.kind)) {
                count += 1
            }
            visit(block.children)
        }
    }
    functions.forEach((symbol) => visit(symbol.blocks))
    return count
}

function dedupeEdges(edges) {
    const seen = new Map()
    for (let index = edges.length - 1; index >= 0; index--) {
        const edge = edges[index]
        const key = `${edge.from}|${edge.to}`
        if (seen.has(key)) {
            const kept = seen.get(key)
            kept.names = [...new Set([...kept.names, ...edge.names])]
            kept.typeOnly = kept.typeOnly && edge.typeOnly
            kept.line = Math.min(kept.line, edge.line)
            edges.splice(index, 1)
        } else {
            seen.set(key, edge)
        }
    }
}

/** Tarjan, iterative. */
export function stronglyConnected(nodes, edges) {
    const adjacency = new Map(nodes.map((node) => [node, []]))
    for (const edge of edges) {
        adjacency.get(edge.from)?.push(edge.to)
    }
    let counter = 0
    const index = new Map()
    const low = new Map()
    const onStack = new Set()
    const stack = []
    const components = []
    for (const start of nodes) {
        if (index.has(start)) {
            continue
        }
        const work = [[start, 0]]
        index.set(start, counter)
        low.set(start, counter)
        counter += 1
        stack.push(start)
        onStack.add(start)
        while (work.length) {
            const frame = work[work.length - 1]
            const [node, childIndex] = frame
            const children = adjacency.get(node) ?? []
            if (childIndex < children.length) {
                frame[1] += 1
                const child = children[childIndex]
                if (!adjacency.has(child)) {
                    continue
                }
                if (!index.has(child)) {
                    index.set(child, counter)
                    low.set(child, counter)
                    counter += 1
                    stack.push(child)
                    onStack.add(child)
                    work.push([child, 0])
                } else if (onStack.has(child)) {
                    low.set(node, Math.min(low.get(node), index.get(child)))
                }
            } else {
                work.pop()
                if (work.length) {
                    const parent = work[work.length - 1][0]
                    low.set(parent, Math.min(low.get(parent), low.get(node)))
                }
                if (low.get(node) === index.get(node)) {
                    const component = []
                    let member
                    do {
                        member = stack.pop()
                        onStack.delete(member)
                        component.push(member)
                    } while (member !== node)
                    components.push(component)
                }
            }
        }
    }
    return { components }
}

/** Marks edge.back = true for edges that point at a node still on the DFS stack (what makes a tree layout loop). */
export function markBackEdges(nodes, edges) {
    const adjacency = new Map(nodes.map((node) => [node, []]))
    for (const edge of edges) {
        edge.back = false
        adjacency.get(edge.from)?.push(edge)
    }
    const state = new Map()
    // start from roots (nothing imports them) so "back" means against the natural flow
    const hasIncoming = new Set(edges.map((edge) => edge.to))
    const order = [...nodes.filter((node) => !hasIncoming.has(node)), ...nodes]
    for (const start of order) {
        if (state.has(start)) {
            continue
        }
        const work = [[start, 0]]
        state.set(start, 1)
        while (work.length) {
            const frame = work[work.length - 1]
            const outgoing = adjacency.get(frame[0]) ?? []
            if (frame[1] < outgoing.length) {
                const edge = outgoing[frame[1]]
                frame[1] += 1
                const childState = state.get(edge.to)
                if (childState === 1) {
                    edge.back = true
                } else if (childState === undefined && adjacency.has(edge.to)) {
                    state.set(edge.to, 1)
                    work.push([edge.to, 0])
                }
            } else {
                state.set(frame[0], 2)
                work.pop()
            }
        }
    }
}

function transitiveReach(nodes, outgoing) {
    const reach = new Map()
    for (const start of nodes) {
        const seen = new Set([start])
        const queue = [start]
        while (queue.length) {
            const node = queue.pop()
            for (const next of outgoing.get(node) ?? []) {
                if (!seen.has(next)) {
                    seen.add(next)
                    queue.push(next)
                }
            }
        }
        reach.set(start, seen.size - 1)
    }
    return reach
}

/**
 * Resolve the calls of every symbol in `file` to symbol ids ("path::qualname").
 * @param {any} file extraction
 * @param {Map<string, any>} filesByPath
 * @param {any} model built model (for import edges)
 * @param {Map<string, string[]>} globalByName name -> symbol ids, for the "guess" fallback
 */
export function resolveCalls(file, filesByPath, model, globalByName) {
    const local = new Map()
    for (const symbol of file.symbols ?? []) {
        local.set(symbol.qualname, symbol)
    }
    // names brought in by imports -> [file, name]
    const imported = new Map()
    const moduleAliases = new Map()
    const importEdges = model.edges.filter((edge) => edge.from === file.path)
    for (const imp of file.imports ?? []) {
        const edge = importEdges.find((candidate) => candidate.line === imp.line) ?? importEdges.find((candidate) => imp.names?.some((name) => candidate.names.includes(name)))
        if (!edge) {
            continue
        }
        if (imp.names?.length) {
            for (const raw of imp.names) {
                const original = raw.split(" as ")[0].split("::").pop()
                const name = raw.split(" as ").pop().split("::").pop()
                // `from pkg import submodule` makes `submodule.x()` a module attribute call
                const submoduleEdge = importEdges.find((candidate) => candidate.line === imp.line && new RegExp(`(^|/)${original}(\\.py|/__init__\\.py|\\.rs|/mod\\.rs)$`).test(candidate.to))
                if (submoduleEdge) {
                    moduleAliases.set(name, submoduleEdge.to)
                } else {
                    imported.set(name, edge.to)
                }
            }
        } else {
            moduleAliases.set(imp.module.split(".").pop(), edge.to)
            moduleAliases.set(imp.module, edge.to)
        }
    }
    const findIn = (path, name) => {
        const target = filesByPath.get(path)
        if (!target) {
            return null
        }
        const symbol = (target.symbols ?? []).find((candidate) => candidate.qualname === name) ?? (target.symbols ?? []).find((candidate) => candidate.name === name && !candidate.parent)
        return symbol ? `${path}::${symbol.qualname}` : null
    }
    const methodOf = (className, method, path = file.path, depth = 0) => {
        const target = filesByPath.get(path)
        const cls = (target?.symbols ?? []).find((candidate) => candidate.qualname === className || candidate.name === className)
        if (!cls) {
            return null
        }
        const direct = (target.symbols ?? []).find((candidate) => candidate.parent === cls.qualname && candidate.name === method)
        if (direct) {
            return `${path}::${direct.qualname}`
        }
        if (depth > 4) {
            return null
        }
        for (const base of cls.bases ?? []) {
            const baseName = base.split(".").pop().split("[")[0]
            const basePath = target === file ? (imported.get(baseName) ?? file.path) : path
            const found = methodOf(baseName, method, basePath, depth + 1)
            if (found) {
                return found
            }
        }
        return null
    }
    const resolved = new Map()
    for (const symbol of file.symbols ?? []) {
        const out = []
        for (const call of symbol.calls ?? []) {
            const name = call.name.replace(/^(await\s+)/, "")
            const parts = name.split(/\.|::/)
            let target = null
            let confidence = "exact"
            const parentClass = symbol.parent && local.get(symbol.parent)?.kind !== "function" ? symbol.parent : null
            if ((parts[0] === "self" || parts[0] === "Self" || parts[0] === "cls") && parts.length === 2 && parentClass) {
                target = methodOf(parentClass, parts[1])
            } else if (parts.length === 1) {
                const own = local.get(name) ?? (file.symbols ?? []).find((candidate) => candidate.name === name && !candidate.parent)
                if (own) {
                    target = `${file.path}::${own.qualname}`
                } else if (imported.has(name)) {
                    target = findIn(imported.get(name), name)
                    confidence = "import"
                }
            } else if (parts.length === 2 && moduleAliases.has(parts[0])) {
                target = findIn(moduleAliases.get(parts[0]), parts[1])
                confidence = "import"
            } else if (parts.length === 2 && (local.has(parts[0]) || imported.has(parts[0]))) {
                // Class.method / Type::new
                target = methodOf(parts[0], parts[1], local.has(parts[0]) ? file.path : imported.get(parts[0]))
                confidence = local.has(parts[0]) ? "exact" : "import"
            }
            if (!target) {
                const last = parts.at(-1)
                const extension = file.path.split(".").pop()
                // a guess stays in the caller's language and never jumps from real code into tests
                const callerIsTest = TEST_PATTERN.test(file.path)
                const candidates = (globalByName.get(last) ?? []).filter((id) => {
                    const path = id.split("::")[0]
                    return path.endsWith(`.${extension}`) && (callerIsTest || !TEST_PATTERN.test(path))
                })
                if (candidates.length === 1 && last.length > 4 && !COMMON_NAMES.has(last)) {
                    target = candidates[0]
                    confidence = "guess"
                }
            }
            if (target && target !== `${file.path}::${symbol.qualname}` || (target && name.split(/\.|::/).at(-1) === symbol.name)) {
                out.push({ name: call.name, line: call.line, target, confidence })
            } else {
                out.push({ name: call.name, line: call.line, target: null, confidence: "unresolved" })
            }
        }
        resolved.set(symbol.qualname, out)
    }
    return resolved
}

const COMMON_NAMES = new Set(["get", "set", "run", "start", "stop", "close", "open", "read", "write", "update", "append", "items", "keys", "values", "copy", "send", "call", "load", "save", "init", "main", "build", "parse", "format", "join", "split", "new", "default", "clone", "into", "from", "unwrap", "push", "insert", "remove", "clear", "len", "next", "iter", "map", "filter", "publish", "subscribe", "dispose", "wait", "result", "info", "debug", "warning", "error", "exception"])

export const PYTHON_STDLIB = new Set(("__future__ abc argparse array ast asyncio atexit base64 bisect builtins bz2 calendar cmath collections colorsys concurrent configparser contextlib contextvars copy csv ctypes dataclasses datetime decimal difflib dis email enum errno faulthandler fcntl filecmp fnmatch fractions functools gc getpass gettext glob gzip hashlib heapq hmac html http importlib inspect io ipaddress itertools json keyword linecache locale logging lzma math mimetypes mmap multiprocessing numbers operator os pathlib pickle pkgutil platform plistlib pprint queue random re resource runpy sched secrets select selectors shlex shutil signal site socket socketserver sqlite3 ssl stat statistics string struct subprocess sys sysconfig tarfile tempfile textwrap threading time timeit tkinter token tokenize tomllib traceback tracemalloc types typing typing_extensions unicodedata unittest urllib uuid venv warnings weakref xml zipfile zlib zoneinfo").split(" "))
