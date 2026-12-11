// Analyze a folder: extract every source file (cached by content hash), collect deps and assets, build the model.
import { join, dirname, fromFileUrl } from "jsr:@std/path@1.1.2"
import { ensureDir } from "jsr:@std/fs@1.0.19"
import { crypto } from "jsr:@std/crypto@1.0.5"
import { encodeHex } from "jsr:@std/encoding@1.0.10/hex"
import { buildModel, resolveCalls } from "./model.js"
import { collectDependencies, findManifests } from "../extract/deps.js"
import { cacheRoot, listWorkingFiles, SOURCE_EXTENSIONS, ASSET_EXTENSIONS, MANIFEST_NAMES } from "./git.js"
import { walk } from "jsr:@std/fs@1.0.19/walk"

const EXTRACTOR_VERSION = "4"
const here = dirname(fromFileUrl(import.meta.url))
const PYTHON_EXTRACTOR = join(here, "../extract/python.py")

async function sha1(text) {
    return encodeHex(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text)))
}

async function listFiles(root, fromGit) {
    if (fromGit) {
        const listed = await listWorkingFiles(root)
        if (listed.length) {
            return listed
        }
    }
    const found = []
    for await (const entry of walk(root, { includeDirs: false, skip: [/\/\.git\//, /node_modules/, /\/\.venv/, /\/target\//, /__pycache__/] })) {
        const rel = entry.path.slice(root.length + 1)
        if (SOURCE_EXTENSIONS.test(rel) || MANIFEST_NAMES.test(rel) || ASSET_EXTENSIONS.test(rel)) {
            found.push(rel)
        }
    }
    return found
}

async function runPythonExtractor(root, paths) {
    const child = new Deno.Command("python3", { args: [PYTHON_EXTRACTOR, root, "--stdin"], stdin: "piped", stdout: "piped", stderr: "piped" }).spawn()
    const writer = child.stdin.getWriter()
    await writer.write(new TextEncoder().encode(paths.join("\n")))
    await writer.close()
    const output = await child.output()
    if (!output.success) {
        throw new Error(`python extractor failed: ${new TextDecoder().decode(output.stderr).slice(-2000)}`)
    }
    return JSON.parse(new TextDecoder().decode(output.stdout))
}

/**
 * @param {string} root
 * With `previous` (an earlier result) and `changedPaths`, only those files are re-read; everything else is reused.
 * @param {{ fromGit?: boolean, changed?: Map<string, any>, log?: (message: string) => void, workers?: number, previous?: any, changedPaths?: Set<string> }} options
 */
export async function analyze(root, { fromGit = true, changed = new Map(), log = () => {}, workers = 8, previous = null, changedPaths = null } = {}) {
    const started = performance.now()
    const allFiles = await listFiles(root, fromGit)
    const sourcePaths = allFiles.filter((path) => /\.(py|rs)$/.test(path))
    const cacheDir = join(cacheRoot(), "extract")
    await ensureDir(cacheDir)

    const results = new Map()
    const missing = { python: [], rust: [] }
    const keys = new Map()
    const incremental = previous && changedPaths
    const toRead = incremental ? sourcePaths.filter((path) => changedPaths.has(path) || !previous.results.has(path)) : sourcePaths
    if (incremental) {
        for (const path of sourcePaths) {
            if (!toRead.includes(path) && previous.results.has(path)) {
                results.set(path, previous.results.get(path))
            }
        }
    }
    await Promise.all(toRead.map(async (path) => {
        let text
        try {
            text = await Deno.readTextFile(join(root, path))
        } catch {
            return
        }
        const language = path.endsWith(".rs") ? "rust" : "python"
        const key = await sha1(`${EXTRACTOR_VERSION}|${language}|${path}|${text}`)
        keys.set(path, key)
        try {
            results.set(path, JSON.parse(await Deno.readTextFile(join(cacheDir, `${key}.json`))))
        } catch {
            missing[language].push(path)
        }
    }))
    log(`${sourcePaths.length} source files, ${toRead.length} read, ${missing.python.length + missing.rust.length} need extraction`)

    const store = async (extracted) => {
        for (const item of extracted) {
            results.set(item.path, item)
            const key = keys.get(item.path)
            if (key) {
                await Deno.writeTextFile(join(cacheDir, `${key}.json`), JSON.stringify(item))
            }
        }
    }
    if (missing.python.length) {
        const chunkSize = Math.ceil(missing.python.length / workers)
        const chunks = []
        for (let index = 0; index < missing.python.length; index += chunkSize) {
            chunks.push(missing.python.slice(index, index + chunkSize))
        }
        await Promise.all(chunks.map(async (chunk) => store(await runPythonExtractor(root, chunk))))
    }
    if (missing.rust.length) {
        const { extractRust } = await import("../extract/rust.js")
        const extracted = []
        for (const path of missing.rust) {
            try {
                extracted.push(await extractRust(await Deno.readTextFile(join(root, path)), path))
            } catch (error) {
                extracted.push({ path, language: "rust", lines: 0, summary: "", error: String(error), imports: [], symbols: [], consts: [], env: [], files: [], hardcoded: [] })
            }
        }
        await store(extracted)
    }

    const manifests = allFiles.filter((path) => MANIFEST_NAMES.test(path))
    // manifests and assets only change when one of them did
    const touchedManifest = !incremental || [...changedPaths].some((path) => MANIFEST_NAMES.test(path))
    const touchedAsset = !incremental || [...changedPaths].some((path) => ASSET_EXTENSIONS.test(path))
    const { dependencies } = touchedManifest ? await collectDependencies(root) : { dependencies: previous.dependencies }
    const assets = touchedAsset ? await collectAssets(root, allFiles.filter((path) => ASSET_EXTENSIONS.test(path))) : previous.assets
    const files = sourcePaths.map((path) => results.get(path)).filter(Boolean)
    const model = buildModel({ files, manifests, dependencies, changed, assets })

    // calls, resolved once for the whole repo
    const filesByPath = new Map(files.map((file) => [file.path, file]))
    const globalByName = new Map()
    for (const file of files) {
        for (const symbol of file.symbols ?? []) {
            if (symbol.kind === "function" || symbol.kind === "method") {
                if (!globalByName.has(symbol.name)) {
                    globalByName.set(symbol.name, [])
                }
                globalByName.get(symbol.name).push(`${file.path}::${symbol.qualname}`)
            }
        }
    }
    const calls = new Map()
    for (const file of files) {
        for (const [qualname, list] of resolveCalls(file, filesByPath, model, globalByName)) {
            calls.set(`${file.path}::${qualname}`, list)
        }
    }
    log(`analyzed in ${((performance.now() - started) / 1000).toFixed(1)} s`)
    return { model, filesByPath, calls, results, dependencies, assets }
}

/** Images, meshes, URDF robots (with the meshes they reference) and USD stages. */
async function collectAssets(root, paths) {
    const assets = []
    for (const path of paths) {
        let bytes = 0
        try {
            bytes = (await Deno.stat(join(root, path))).size
        } catch {
            continue
        }
        const extension = path.split(".").pop().toLowerCase()
        const kind = ["urdf", "xacro"].includes(extension) ? "urdf" : ["usd", "usda", "usdc", "usdz"].includes(extension) ? "usd" : ["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(extension) ? "image" : ["ply", "pcd"].includes(extension) ? "pointcloud" : extension === "mtl" ? "material" : "mesh"
        const asset = { path, kind, bytes, folder: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "." }
        // git-lfs pointers are not real assets
        if (bytes < 200 && kind !== "image") {
            const head = await Deno.readTextFile(join(root, path)).catch(() => "")
            if (head.startsWith("version https://git-lfs")) {
                asset.lfsPointer = true
            }
        }
        if (kind === "urdf" && bytes < 5e6) {
            const text = await Deno.readTextFile(join(root, path)).catch(() => "")
            asset.robot = text.match(/<robot[^>]*name="([^"]+)"/)?.[1] ?? null
            asset.links = (text.match(/<link\b/g) ?? []).length
            asset.joints = (text.match(/<joint\b/g) ?? []).length
            asset.meshes = [...new Set([...text.matchAll(/filename="([^"]+)"/g)].map((match) => match[1]))].slice(0, 200)
        }
        assets.push(asset)
    }
    return assets
}
