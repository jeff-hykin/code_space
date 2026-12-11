#!/usr/bin/env -S deno run -A
// code_space: open a PR, branch, folder, file or function as an explorable 3D map.
import { Command } from "jsr:@cliffy/command@1.0.0-rc.7"
import { join } from "jsr:@std/path@1.1.2"
import { exists } from "jsr:@std/fs@1.0.19"
import { resolveTarget } from "./lib/git.js"
import { analyze } from "./lib/analyze.js"
import { serve } from "./lib/server.js"

async function pythonFor(repo, root) {
    for (const candidate of [join(root, ".venv/bin/python"), join(repo, ".venv/bin/python")]) {
        if (await exists(candidate)) {
            return candidate
        }
    }
    return "python3"
}

await new Command()
    .name("code_space")
    .description("Explore Python/Rust code as a 3D map: a PR (number or URL), a branch, a folder, a file, or file::function.")
    .arguments("[target:string]")
    .option("-r, --repo <path:string>", "Repository for PR numbers and branch names (default: the current folder).")
    .option("-p, --port <port:number>", "Port to serve on.", { default: 8777 })
    .option("--no-open", "Don't open a browser.")
    .option("--python <path:string>", "Python used for simulate and blueprint views (default: the repo's .venv).")
    .example("A dimos PR", "code_space 5766 --repo ~/repos/dimos")
    .example("One function", "code_space dimos/mapping/occupancy/inflation.py::simple_inflate")
    .action(async (options, target = ".") => {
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
        const visualsPrefix = resolved.repo.split("/").at(-1)
        await serve({ root: resolved.root, repo: resolved.repo, target: resolved, analysis, python, port: options.port, visualsPrefix })
        const url = `http://127.0.0.1:${options.port}/`
        console.log(`  open ${url}`)
        if (options.open) {
            new Deno.Command("open", { args: [url] }).spawn()
        }
    })
    .parse(Deno.args)
