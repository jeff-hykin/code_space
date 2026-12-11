// How big a dependency really is: lines of code in its upstream GitHub repo (from GitHub's language byte counts),
// found through PyPI / crates.io metadata. Cached forever in ~/.cache/code_space/upstream.json.
import $ from "jsr:@david/dax@0.42.0"
import { join } from "jsr:@std/path@1.1.2"
import { ensureDir } from "jsr:@std/fs@1.0.19"
import { cacheRoot } from "../lib/git.js"

// packaging repos that only wrap the real project: count the project itself
const SOURCE_OVERRIDES = {
    "opencv-python": ["opencv/opencv", "opencv/opencv_contrib"],
    "opencv-contrib-python": ["opencv/opencv", "opencv/opencv_contrib"],
    "opencv-python-headless": ["opencv/opencv"],
    "opencv-contrib-python-headless": ["opencv/opencv", "opencv/opencv_contrib"],
    torch: ["pytorch/pytorch"],
    torchvision: ["pytorch/vision"],
    open3d: ["isl-org/Open3D"],
    "eclipse-zenoh": ["eclipse-zenoh/zenoh-python", "eclipse-zenoh/zenoh"],
    mujoco: ["google-deepmind/mujoco"],
    numpy: ["numpy/numpy"],
    scipy: ["scipy/scipy"],
    av: ["PyAV-Org/PyAV", "FFmpeg/FFmpeg"],
    "pin": ["stack-of-tasks/pinocchio"],
    pinocchio: ["stack-of-tasks/pinocchio"],
    "rerun-sdk": ["rerun-io/rerun"],
    transformers: ["huggingface/transformers"],
}
// average bytes per source line across languages; good enough for "roughly how much code"
const BYTES_PER_LINE = 34

const cachePath = () => join(cacheRoot(), "upstream.json")

async function loadCache() {
    try {
        return JSON.parse(await Deno.readTextFile(cachePath()))
    } catch {
        return {}
    }
}

const githubRepoIn = (text) => {
    const match = String(text ?? "").match(/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?]|$)/i)
    return match ? `${match[1]}/${match[2]}` : null
}

async function findRepos(dep) {
    if (SOURCE_OVERRIDES[dep.name]) {
        return SOURCE_OVERRIDES[dep.name]
    }
    try {
        if (dep.ecosystem === "rust") {
            const response = await fetch(`https://crates.io/api/v1/crates/${dep.name}`, { headers: { "user-agent": "code_space (github.com/jeff-hykin/code_space)" } })
            const data = await response.json()
            const repo = githubRepoIn(data?.crate?.repository) ?? githubRepoIn(data?.crate?.homepage)
            return repo ? [repo] : []
        }
        const response = await fetch(`https://pypi.org/pypi/${encodeURIComponent(dep.name)}/json`)
        if (!response.ok) {
            return []
        }
        const info = (await response.json())?.info ?? {}
        const urls = Object.entries(info.project_urls ?? {})
        // prefer links named source/repository/code, then any GitHub link
        const ranked = [...urls.filter(([key]) => /source|repo|code|github/i.test(key)), ...urls, ["home", info.home_page]]
        for (const [, url] of ranked) {
            const repo = githubRepoIn(url)
            if (repo) {
                return [repo]
            }
        }
    } catch {
        // offline or the registry said no: fall back to installed size
    }
    return []
}

async function repoBytes(repo) {
    const result = await $`gh api repos/${repo}/languages`.quiet().noThrow()
    if (result.code !== 0) {
        return null
    }
    try {
        const languages = JSON.parse(result.stdout)
        const total = Object.values(languages).reduce((sum, bytes) => sum + bytes, 0)
        const top = Object.entries(languages).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name]) => name)
        return { bytes: total, top }
    } catch {
        return null
    }
}

/**
 * @param {{ name: string, ecosystem: string }[]} deps non-stdlib dependencies
 * @returns {Promise<Map<string, { repos: string[], bytes: number, loc: number, languages: string[] }>>}
 */
export async function upstreamSizes(deps, { log = () => {}, concurrency = 6 } = {}) {
    const cache = await loadCache()
    const result = new Map()
    const todo = []
    for (const dep of deps) {
        const key = `${dep.ecosystem}:${dep.name}`
        if (cache[key]) {
            if (cache[key].loc) {
                result.set(key, cache[key])
            }
        } else {
            todo.push(dep)
        }
    }
    if (todo.length) {
        log(`looking up upstream code size for ${todo.length} packages`)
    }
    let index = 0
    const worker = async () => {
        while (index < todo.length) {
            const dep = todo[index++]
            const key = `${dep.ecosystem}:${dep.name}`
            const repos = await findRepos(dep)
            let bytes = 0
            const languages = new Set()
            for (const repo of repos) {
                const size = await repoBytes(repo)
                if (size) {
                    bytes += size.bytes
                    size.top.forEach((language) => languages.add(language))
                }
            }
            const entry = { repos, bytes, loc: Math.round(bytes / BYTES_PER_LINE), languages: [...languages].slice(0, 3), at: new Date().toISOString() }
            cache[key] = entry
            if (entry.loc) {
                result.set(key, entry)
            }
        }
    }
    await Promise.all(Array.from({ length: concurrency }, worker))
    if (todo.length) {
        await ensureDir(cacheRoot())
        await Deno.writeTextFile(cachePath(), JSON.stringify(cache, null, 1))
    }
    return result
}

if (import.meta.main) {
    const sizes = await upstreamSizes(Deno.args.map((name) => ({ name, ecosystem: name.includes(":") ? name.split(":")[0] : "python" })).map((dep) => ({ ...dep, name: dep.name.split(":").pop() })), { log: console.log })
    for (const [key, entry] of sizes) {
        console.log(key, entry.repos.join("+"), `${(entry.loc / 1e6).toFixed(2)}M lines`, entry.languages.join(", "))
    }
}
