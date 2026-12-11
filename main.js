#!/usr/bin/env -S deno run -A
// code_space: open a PR, branch, folder, file or function as an explorable 3D map.
import { Command } from "jsr:@cliffy/command@1.0.0-rc.7"
import { join } from "jsr:@std/path@1.1.2"
import { exists } from "jsr:@std/fs@1.0.19"
import { resolveTarget } from "./lib/git.js"
import { analyze } from "./lib/analyze.js"
import { serve } from "./lib/server.js"
import { upstreamSizes } from "./extract/upstream.js"

/** Upstream code size onto the package planets (keyed by ecosystem + dist name, falling back to the import name). */
function applyUpstream(model, sizes) {
    for (const external of model.externals) {
        const entry = sizes.get(`${external.ecosystem}:${external.name}`) ?? sizes.get(`${external.ecosystem}:${external.importName}`)
        if (entry) {
            Object.assign(external, { loc: entry.loc, upstream: entry.repos, languages: entry.languages })
        }
    }
}

async function pythonFor(repo, root) {
    for (const candidate of [join(root, ".venv/bin/python"), join(repo, ".venv/bin/python")]) {
        if (await exists(candidate)) {
            return candidate
        }
    }
    return "python3"
}

/**
 * One heavy scan at startup, then incremental: changed files are re-extracted (others reused) and open pages refresh.
 * No timers: events that arrive during a rebuild are batched into the next one.
 */
async function watchForChanges(resolved, state, firstAnalysis) {
    const { SOURCE_EXTENSIONS, MANIFEST_NAMES, ASSET_EXTENSIONS } = await import("./lib/git.js")
    const pending = new Set()
    let busy = false
    let latest = firstAnalysis
    const rebuild = async () => {
        if (busy || pending.size === 0) {
            return
        }
        busy = true
        const changedPaths = new Set(pending)
        pending.clear()
        try {
            latest = await analyze(resolved.root, { previous: latest, changedPaths, log: (message) => console.log(`  [watch] ${message}`) })
            if (state.upstream) {
                applyUpstream(latest.model, state.upstream)
            }
            await state.update(latest, changedPaths)
            console.log(`  [watch] updated for ${[...changedPaths].slice(0, 3).join(", ")}${changedPaths.size > 3 ? ` +${changedPaths.size - 3}` : ""}`)
        } catch (error) {
            console.error(`  [watch] ${error}`)
        }
        busy = false
        rebuild()
    }
    const watcher = Deno.watchFs(resolved.root, { recursive: true })
    for await (const event of watcher) {
        if (state.target !== resolved) {
            // a pasted PR link replaced this target
            watcher.close()
            return
        }
        for (const full of event.paths) {
            const rel = full.slice(resolved.root.length + 1)
            if (/(^|\/)(\.git|\.venv|node_modules|target|__pycache__)\//.test(rel)) {
                continue
            }
            if (SOURCE_EXTENSIONS.test(rel) || MANIFEST_NAMES.test(rel) || ASSET_EXTENSIONS.test(rel)) {
                pending.add(rel)
            }
        }
        rebuild()
    }
}

await new Command()
    .name("code_space")
    .description("Explore Python/Rust code as a 3D map: a PR (number or URL), a branch, a folder, a file, or file::function.")
    .arguments("[target:string]")
    .option("-r, --repo <path:string>", "Repository for PR numbers and branch names (default: the current folder).")
    .option("-p, --port <port:number>", "Port to serve on.", { default: 8777 })
    .option("--host <host:string>", "Address to listen on, e.g. this Mac's Tailscale IP to open it from a phone.", { default: "127.0.0.1" })
    .option("--no-open", "Don't open a browser.")
    .option("--no-watch", "Don't re-analyze when files change (working trees are watched by default).")
    .option("--python <path:string>", "Python used for simulate and blueprint views (default: the repo's .venv).")
    .example("A dimos PR", "code_space 5766 --repo ~/repos/dimos")
    .example("One function", "code_space dimos/mapping/occupancy/inflation.py::simple_inflate")
    .action(async (options, target = ".") => {
        /** Resolve and analyze one target; the server calls this again when a PR link is pasted in the page. */
        const load = async (target) => {
            const resolved = await resolveTarget(target, { repo: options.repo })
            console.log(`code_space: ${resolved.kind} ${resolved.title}`)
            let changed = new Map()
            if (resolved.base) {
                const { changedFiles } = await import("./lib/git.js")
                changed = await changedFiles(resolved.repo, resolved.base, resolved.head)
                console.log(`  ${changed.size} changed files`)
            }
            const analysis = await analyze(resolved.root, { fromGit: !resolved.base, changed, log: (message) => console.log(`  ${message}`) })
            const python = options.python ?? (await pythonFor(resolved.repo, resolved.root))
            if (state.upstream) {
                applyUpstream(analysis.model, state.upstream)
            }
            return { root: resolved.root, repo: resolved.repo, target: resolved, analysis, python, visualsPrefix: resolved.repo.split("/").at(-1) }
        }
        const state = { port: options.port, host: options.host, load }
        Object.assign(state, await load(target))
        const { target: resolved, analysis } = state
        await serve(state)
        if (!resolved.base && options.watch) {
            watchForChanges(resolved, state, analysis)
        }
        // planets get their real size (lines in the upstream repo) in the background; pages redraw when it lands
        const candidates = analysis.model.externals.filter((external) => !external.stdlib && external.importers > 0).map((external) => ({ name: external.name, ecosystem: external.ecosystem }))
        upstreamSizes(candidates, { log: (message) => console.log(`  ${message}`) }).then(async (sizes) => {
            state.upstream = sizes
            applyUpstream(state.analysis.model, sizes)
            await state.update(state.analysis, new Set())
            console.log(`  upstream sizes for ${sizes.size} packages`)
        }).catch((error) => console.error(`  upstream sizes failed: ${error}`))
        const url = `http://${options.host}:${options.port}/`
        console.log(`  open ${url}`)
        if (options.open) {
            new Deno.Command("open", { args: [url] }).spawn()
        }
    })
    .parse(Deno.args)
