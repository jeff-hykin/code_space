// External dependencies ("planets"): declared in pyproject.toml / Cargo.toml / flake.nix, sized from what is installed.
import { parse as parseToml } from "jsr:@std/toml@1.0.11"
import { walk } from "jsr:@std/fs@1.0.19/walk"
import { join, dirname, relative } from "jsr:@std/path@1.1.2"

/**
 * @typedef {{ name: string, ecosystem: "python"|"rust"|"nix", declaredIn: string[], importNames: string[], bytes: number|null, files: number|null, version: string|null, optional: boolean }} Dependency
 */

const normalize = (name) => name.toLowerCase().replace(/[-_.]+/g, "_")

/** @param {string} spec e.g. "numpy>=1.2; python_version<'3.12'" */
const pythonRequirementName = (spec) => spec.trim().match(/^[A-Za-z0-9_.-]+/)?.[0] ?? null

async function readText(path) {
    try {
        return await Deno.readTextFile(path)
    } catch {
        return null
    }
}

/** Every manifest under root, skipping vendored and build trees. */
export async function findManifests(root) {
    const found = []
    for await (const entry of walk(root, { maxDepth: 6, includeDirs: false, skip: [/node_modules/, /\/\.venv/, /\/target\//, /\/\.git\//, /\/result/, /__pycache__/] })) {
        if (["pyproject.toml", "Cargo.toml", "flake.nix", "default.nix"].includes(entry.name)) {
            found.push(relative(root, entry.path))
        }
    }
    return found
}

/** Python site-packages: import name -> {dist, bytes, files, version} using each dist-info RECORD. */
async function pythonInstalled(root) {
    const byImport = new Map()
    const byDist = new Map()
    const candidates = [join(root, ".venv/lib")]
    for (const libDir of candidates) {
        let pythonDirs = []
        try {
            pythonDirs = [...Deno.readDirSync(libDir)].filter((entry) => entry.name.startsWith("python")).map((entry) => join(libDir, entry.name, "site-packages"))
        } catch {
            continue
        }
        for (const sitePackages of pythonDirs) {
            let entries = []
            try {
                entries = [...Deno.readDirSync(sitePackages)]
            } catch {
                continue
            }
            for (const entry of entries) {
                if (!entry.name.endsWith(".dist-info")) {
                    continue
                }
                const [distName, version] = entry.name.replace(/\.dist-info$/, "").split("-")
                const record = await readText(join(sitePackages, entry.name, "RECORD"))
                if (!record) {
                    continue
                }
                let bytes = 0
                let files = 0
                const tops = new Set()
                for (const line of record.split("\n")) {
                    const [path, , size] = line.split(",")
                    if (!path) {
                        continue
                    }
                    files += 1
                    bytes += Number(size) || 0
                    const top = path.split("/")[0]
                    if (!top.endsWith(".dist-info") && !top.startsWith("..") && top !== "__pycache__") {
                        tops.add(top.replace(/\.py$/, "").replace(/\.cpython.*$/, "").replace(/\.abi3.*$/, ""))
                    }
                }
                const info = { dist: distName, bytes, files, version, importNames: [...tops] }
                byDist.set(normalize(distName), info)
                for (const top of tops) {
                    byImport.set(top, info)
                }
            }
        }
    }
    return { byImport, byDist }
}

/** ~/.cargo/registry/src/<index>/<name>-<version>: directory size of the newest version. */
async function rustCrateSize(name) {
    const registry = join(Deno.env.get("HOME") ?? "", ".cargo/registry/src")
    let best = null
    try {
        for (const index of Deno.readDirSync(registry)) {
            for (const crate of Deno.readDirSync(join(registry, index.name))) {
                const match = crate.name.match(/^(.*)-(\d+\.\d+\.\d+.*)$/)
                if (match && match[1] === name) {
                    best = { path: join(registry, index.name, crate.name), version: match[2] }
                }
            }
        }
    } catch {
        return null
    }
    if (!best) {
        return null
    }
    let bytes = 0
    let files = 0
    for await (const entry of walk(best.path, { includeDirs: false })) {
        files += 1
        try {
            bytes += (await Deno.stat(entry.path)).size
        } catch {
            // broken symlink
        }
    }
    return { bytes, files, version: best.version }
}

/**
 * @param {string} root repo root
 * @returns {Promise<Dependency[]>}
 */
export async function collectDependencies(root) {
    /** @type {Map<string, Dependency>} */
    const deps = new Map()
    const add = (ecosystem, name, manifest, optional = false) => {
        const key = `${ecosystem}:${normalize(name)}`
        const existing = deps.get(key)
        if (existing) {
            if (!existing.declaredIn.includes(manifest)) {
                existing.declaredIn.push(manifest)
            }
            existing.optional = existing.optional && optional
            return
        }
        deps.set(key, { name, ecosystem, declaredIn: [manifest], importNames: [], bytes: null, files: null, version: null, optional })
    }
    for (const manifest of await findManifests(root)) {
        const text = await readText(join(root, manifest))
        if (!text) {
            continue
        }
        if (manifest.endsWith("pyproject.toml")) {
            let data
            try {
                data = parseToml(text)
            } catch {
                continue
            }
            for (const spec of data?.project?.dependencies ?? []) {
                const name = pythonRequirementName(spec)
                name && add("python", name, manifest)
            }
            for (const [, specs] of Object.entries(data?.project?.["optional-dependencies"] ?? {})) {
                for (const spec of specs) {
                    const name = pythonRequirementName(spec)
                    name && add("python", name, manifest, true)
                }
            }
        } else if (manifest.endsWith("Cargo.toml")) {
            let data
            try {
                data = parseToml(text)
            } catch {
                continue
            }
            const tables = [data?.dependencies, data?.["build-dependencies"], data?.workspace?.dependencies]
            for (const table of tables) {
                for (const [name, spec] of Object.entries(table ?? {})) {
                    // path dependencies are part of this repo, not planets
                    if (typeof spec === "object" && spec?.path) {
                        continue
                    }
                    add("rust", typeof spec === "object" && spec?.package ? spec.package : name, manifest, typeof spec === "object" && !!spec?.optional)
                }
            }
            for (const [name, spec] of Object.entries(data?.["dev-dependencies"] ?? {})) {
                if (!(typeof spec === "object" && spec?.path)) {
                    add("rust", name, manifest, true)
                }
            }
        } else {
            // nix: packages referenced as pkgs.<name> (or python3Packages.<name>)
            for (const match of text.matchAll(/\b(?:pkgs|pythonPackages|python3Packages|ps)\.([A-Za-z][\w-]+)/g)) {
                const name = match[1]
                if (!["lib", "stdenv", "callPackage", "mkShell", "fetchurl", "fetchFromGitHub", "writeShellScriptBin", "system", "buildEnv", "symlinkJoin", "writeText", "runCommand"].includes(name)) {
                    add("nix", name, manifest)
                }
            }
        }
    }
    const installed = await pythonInstalled(root)
    for (const dep of deps.values()) {
        if (dep.ecosystem === "python") {
            const info = installed.byDist.get(normalize(dep.name))
            if (info) {
                dep.bytes = info.bytes
                dep.files = info.files
                dep.version = info.version
                dep.importNames = info.importNames
            } else {
                dep.importNames = [normalize(dep.name)]
            }
        } else if (dep.ecosystem === "rust") {
            dep.importNames = [dep.name.replace(/-/g, "_")]
            const size = await rustCrateSize(dep.name)
            if (size) {
                Object.assign(dep, size)
            }
        } else {
            dep.importNames = []
        }
    }
    return { dependencies: [...deps.values()], installedPython: installed.byImport }
}

if (import.meta.main) {
    const { dependencies } = await collectDependencies(Deno.args[0] ?? ".")
    console.log(JSON.stringify(dependencies.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0)), null, 1))
}
