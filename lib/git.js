// Targets: a PR number/URL, a branch, a file, `file::function`, or a folder. PRs and branches are read from git objects,
// never by touching the user's checkout.
import $ from "jsr:@david/dax@0.42.0"
import { join, dirname, resolve, relative } from "jsr:@std/path@1.1.2"
import { ensureDir, exists } from "jsr:@std/fs@1.0.19"

export const SOURCE_EXTENSIONS = /\.(py|pyi|rs)$/
export const MANIFEST_NAMES = /(^|\/)(pyproject\.toml|Cargo\.toml|flake\.nix|default\.nix|package\.json)$/
export const ASSET_EXTENSIONS = /\.(urdf|xacro|usd|usda|usdc|usdz|png|jpe?g|gif|webp|svg|stl|obj|dae|glb|gltf|ply|pcd|mtl)$/i
const MAX_ASSET_BYTES = 25e6

export const cacheRoot = () => join(Deno.env.get("XDG_CACHE_HOME") ?? join(Deno.env.get("HOME") ?? "/tmp", ".cache"), "code_space")

export async function gitRoot(path) {
    const result = await $`git -C ${path} rev-parse --show-toplevel`.quiet().noThrow()
    return result.code === 0 ? result.stdout.trim() : null
}

/** Files to analyze in a working tree: tracked + untracked-not-ignored, filtered to source/manifest/asset. */
export async function listWorkingFiles(root) {
    const result = await $`git -C ${root} ls-files --cached --others --exclude-standard`.quiet().noThrow()
    const all = result.code === 0 ? result.stdout.split("\n").filter(Boolean) : []
    const kept = []
    for (const path of all) {
        if (SOURCE_EXTENSIONS.test(path) || MANIFEST_NAMES.test(path) || ASSET_EXTENSIONS.test(path)) {
            kept.push(path)
        }
    }
    return kept
}

/**
 * Write the source/manifest/asset blobs of a commit into a folder (once per commit).
 * @returns {Promise<string>} folder
 */
export async function materializeCommit(repo, oid) {
    const folder = join(cacheRoot(), "trees", oid)
    if (await exists(join(folder, ".code_space_complete"))) {
        return folder
    }
    await ensureDir(folder)
    const listing = await $`git -C ${repo} ls-tree -r -l ${oid}`.quiet().text()
    const wanted = []
    for (const line of listing.split("\n")) {
        const match = line.match(/^\d+ blob ([0-9a-f]+)\s+(\d+|-)\t(.*)$/)
        if (!match) {
            continue
        }
        const [, blob, size, path] = match
        const isAsset = ASSET_EXTENSIONS.test(path)
        if (!(SOURCE_EXTENSIONS.test(path) || MANIFEST_NAMES.test(path) || isAsset)) {
            continue
        }
        if (isAsset && Number(size) > MAX_ASSET_BYTES) {
            continue
        }
        wanted.push({ blob, path })
    }
    // one `git cat-file --batch` for every blob
    const child = new Deno.Command("git", { args: ["-C", repo, "cat-file", "--batch"], stdin: "piped", stdout: "piped" }).spawn()
    const writer = child.stdin.getWriter()
    const writing = (async () => {
        for (const item of wanted) {
            await writer.write(new TextEncoder().encode(`${item.blob}\n`))
        }
        await writer.close()
    })()
    const reader = child.stdout.getReader()
    let buffer = new Uint8Array(0)
    const pull = async (count) => {
        while (buffer.length < count) {
            const { value, done } = await reader.read()
            if (done) {
                throw new Error("git cat-file ended early")
            }
            const merged = new Uint8Array(buffer.length + value.length)
            merged.set(buffer)
            merged.set(value, buffer.length)
            buffer = merged
        }
        const out = buffer.slice(0, count)
        buffer = buffer.slice(count)
        return out
    }
    const pullLine = async () => {
        while (true) {
            const newline = buffer.indexOf(10)
            if (newline >= 0) {
                const line = new TextDecoder().decode(buffer.slice(0, newline))
                buffer = buffer.slice(newline + 1)
                return line
            }
            const { value, done } = await reader.read()
            if (done) {
                throw new Error("git cat-file ended early")
            }
            const merged = new Uint8Array(buffer.length + value.length)
            merged.set(buffer)
            merged.set(value, buffer.length)
            buffer = merged
        }
    }
    for (const item of wanted) {
        const header = await pullLine()
        const size = Number(header.split(" ")[2])
        const content = await pull(size)
        await pull(1)
        const target = join(folder, item.path)
        await ensureDir(dirname(target))
        await Deno.writeFile(target, content)
    }
    await writing
    await child.status
    await Deno.writeTextFile(join(folder, ".code_space_complete"), oid)
    return folder
}

/** Changed files between two commits with the new-side line ranges of each hunk. */
export async function changedFiles(repo, base, head) {
    const changed = new Map()
    const nameStatus = await $`git -C ${repo} diff --name-status -M ${base} ${head}`.quiet().text()
    for (const line of nameStatus.split("\n").filter(Boolean)) {
        const [status, first, second] = line.split("\t")
        const path = second ?? first
        changed.set(path, { status: status.startsWith("A") ? "added" : status.startsWith("D") ? "deleted" : status.startsWith("R") ? "renamed" : "modified", oldPath: second ? first : null, lines: [], deletedAt: [], additions: 0, deletions: 0 })
        if (status.startsWith("D")) {
            changed.get(path).path = first
        }
    }
    const diff = await $`git -C ${repo} diff -U0 -M ${base} ${head}`.quiet().text()
    let current = null
    for (const line of diff.split("\n")) {
        if (line.startsWith("+++ ")) {
            const path = line.slice(4).replace(/^b\//, "")
            current = changed.get(path) ?? null
        } else if (line.startsWith("--- ") && line.endsWith("/dev/null") === false) {
            const oldPath = line.slice(4).replace(/^a\//, "")
            current = changed.get(oldPath) ?? current
        } else if (line.startsWith("@@") && current) {
            const match = line.match(/@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/)
            if (match) {
                const newStart = Number(match[3])
                const newCount = match[4] === undefined ? 1 : Number(match[4])
                if (newCount > 0) {
                    current.lines.push([newStart, newStart + newCount - 1])
                } else {
                    current.deletedAt.push(newStart)
                }
            }
        } else if (current && line.startsWith("+") && !line.startsWith("+++")) {
            current.additions += 1
        } else if (current && line.startsWith("-") && !line.startsWith("---")) {
            current.deletions += 1
        }
    }
    return changed
}

/** The unified diff of one file (for the diff dialog). */
export async function fileDiff(repo, base, head, path) {
    return await $`git -C ${repo} diff -M ${base} ${head} -- ${path}`.quiet().noThrow().text()
}

/**
 * @param {string} target
 * @param {{ repo?: string }} options
 * @returns {Promise<{ kind: string, repo: string, root: string, title: string, focus: any, base?: string, head?: string, pr?: any }>}
 */
export async function resolveTarget(target, { repo } = {}) {
    const cwd = Deno.cwd()
    const prMatch = target.match(/^#?(\d+)$/) ?? target.match(/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/)
    if (prMatch) {
        const repoRoot = await gitRoot(repo ?? cwd)
        if (!repoRoot) {
            throw new Error("PR targets need --repo (a checkout of the PR's repository)")
        }
        const number = prMatch[1]
        const urlRepo = target.match(/github\.com\/([^/]+\/[^/]+)\/pull\//)?.[1]
        if (urlRepo) {
            const checkout = (await $`gh repo view --json nameWithOwner -q .nameWithOwner`.cwd(repoRoot).quiet().text()).trim()
            if (checkout.toLowerCase() !== urlRepo.toLowerCase()) {
                throw new Error(`That PR is in ${urlRepo}, but this server reads ${checkout}`)
            }
        }
        const info = JSON.parse(await $`gh pr view ${number} --json number,title,body,headRefName,baseRefName,headRefOid,url,author,additions,deletions,state`.cwd(repoRoot).quiet().text())
        await $`git -C ${repoRoot} fetch --quiet origin pull/${number}/head ${info.baseRefName}`.quiet().noThrow()
        const head = info.headRefOid
        const baseRef = (await $`git -C ${repoRoot} rev-parse origin/${info.baseRefName}`.quiet().noThrow().text()).trim()
        const base = (await $`git -C ${repoRoot} merge-base ${baseRef} ${head}`.quiet().text()).trim()
        const root = await materializeCommit(repoRoot, head)
        return { kind: "pr", repo: repoRoot, root, base, head, title: info.headRefName, pr: info, focus: null }
    }
    // file::function
    const [pathPart, functionName] = target.split("::")
    const absolute = resolve(cwd, pathPart)
    if (await exists(absolute)) {
        const stat = await Deno.stat(absolute)
        const root = (await gitRoot(stat.isDirectory ? absolute : dirname(absolute))) ?? (stat.isDirectory ? absolute : dirname(absolute))
        const rel = relative(root, absolute) || "."
        if (stat.isDirectory) {
            return { kind: "folder", repo: root, root, title: `${root.split("/").at(-1)}/${rel === "." ? "" : rel}`, focus: { folder: rel } }
        }
        return { kind: functionName ? "function" : "file", repo: root, root, title: functionName ? `${rel}::${functionName}` : rel, focus: { file: rel, function: functionName ?? null } }
    }
    // a branch name in --repo
    const repoRoot = await gitRoot(repo ?? cwd)
    if (repoRoot) {
        await $`git -C ${repoRoot} fetch --quiet origin ${target}`.quiet().noThrow()
        let head = (await $`git -C ${repoRoot} rev-parse --verify --quiet origin/${target}`.quiet().noThrow().text()).trim()
        if (!head) {
            head = (await $`git -C ${repoRoot} rev-parse --verify --quiet ${target}`.quiet().noThrow().text()).trim()
        }
        if (head) {
            const mainRef = (await $`git -C ${repoRoot} rev-parse --verify --quiet origin/main`.quiet().noThrow().text()).trim() || (await $`git -C ${repoRoot} rev-parse --verify --quiet origin/master`.quiet().noThrow().text()).trim()
            const base = (await $`git -C ${repoRoot} merge-base ${mainRef} ${head}`.quiet().text()).trim()
            const root = await materializeCommit(repoRoot, head)
            return { kind: "branch", repo: repoRoot, root, base, head, title: target, focus: null }
        }
    }
    throw new Error(`Not a PR, file, folder or branch: ${target}`)
}
