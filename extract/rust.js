#!/usr/bin/env -S deno run -A
// Rust source extractor: one .rs file -> the per-file object described in SCHEMA.md
import { Language, Parser } from "npm:web-tree-sitter@0.25.10"

const GRAMMAR_VERSION = "0.24.0"
const GRAMMAR_URL = `https://cdn.jsdelivr.net/npm/tree-sitter-rust@${GRAMMAR_VERSION}/tree-sitter-rust.wasm`

/** @typedef {import("npm:web-tree-sitter@0.25.10").Node} Node */
/** @typedef {{ kind: string, line: number, endLine: number, label: string, children: Block[] }} Block */
/** @typedef {{ name: string, line: number }} Call */
/** @typedef {{ name: string, type: string|null, default: null }} Param */
/**
 * @typedef {{
 *     name: string, qualname: string, kind: string, parent: string|null, line: number, endLine: number,
 *     summary: string, params: Param[], returns: string|null, decorators: string[], bases: string[],
 *     isAsync: boolean, blocks: Block[], calls: Call[], complexity: number
 * }} Sym
 */
/** @typedef {{ module: string, names: string[], level: number, line: number, typeOnly: boolean }} Import */
/** @typedef {{ name: string, value: string, line: number, scope: string, usedBy: string[] }} Const */
/** @typedef {{ name: string, line: number, scope: string, how: string, default: string|null }} Env */
/** @typedef {{ path: string, line: number, scope: string, mode: string }} FileRef */
/** @typedef {{ kind: string, value: string, line: number, scope: string }} Hardcoded */

/** @type {Promise<Parser>|null} */
let parserPromise = null

// Grammar wasm, fetched once then read from ~/.cache/code_space
async function loadGrammarBytes() {
    const cacheRoot = Deno.env.get("XDG_CACHE_HOME") || `${Deno.env.get("HOME")}/.cache`
    const cacheDir = `${cacheRoot}/code_space`
    const cachePath = `${cacheDir}/tree-sitter-rust-${GRAMMAR_VERSION}.wasm`
    try {
        return await Deno.readFile(cachePath)
    } catch {
        // not cached yet
    }
    const response = await fetch(GRAMMAR_URL)
    if (!response.ok) {
        throw new Error(`fetching ${GRAMMAR_URL}: HTTP ${response.status}`)
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    await Deno.mkdir(cacheDir, { recursive: true })
    const tmpPath = `${cachePath}.${Deno.pid}.tmp`
    await Deno.writeFile(tmpPath, bytes)
    await Deno.rename(tmpPath, cachePath)
    return bytes
}

/** @returns {Promise<Parser>} */
function getParser() {
    if (!parserPromise) {
        parserPromise = (async () => {
            await Parser.init()
            const language = await Language.load(await loadGrammarBytes())
            const parser = new Parser()
            parser.setLanguage(language)
            return parser
        })()
    }
    return parserPromise
}

const BLOCK_KINDS = {
    for_expression: "for",
    while_expression: "while",
    loop_expression: "loop",
    if_expression: "if",
    match_expression: "match",
    closure_expression: "closure",
}
const ITEM_KINDS = new Set([
    "function_item", "function_signature_item", "impl_item", "struct_item", "enum_item", "union_item", "trait_item",
    "mod_item", "const_item", "static_item", "use_declaration", "extern_crate_declaration",
])
const FILE_FUNCS = {
    "fs::read_to_string": "read",
    "fs::read": "read",
    "fs::read_dir": "read",
    "File::open": "read",
    "fs::write": "write",
    "File::create": "write",
    "fs::create_dir_all": "write",
    "fs::remove_file": "write",
}
const FILE_MACROS = new Set(["include_str", "include_bytes", "include"])
const ENV_FUNCS = new Set(["env::var", "env::var_os"])
const ENV_MACROS = new Set(["env", "option_env"])
const SKIP_NUMBERS = new Set([0, 1, 2, -1])
const NUMBER_SUFFIX = /(i8|i16|i32|i64|i128|isize|u8|u16|u32|u64|u128|usize|f32|f64)$/
const URL_RE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i
const ABS_PATH_RE = /^(\/|~\/)[\w.@+-]+(\/[\w.@+-]*)*$/
const IPV4_RE = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.])/

/** @param {string} text @param {number} [max] */
function compact(text, max = 80) {
    const flat = text.replace(/\s+/g, " ").trim()
    return flat.length > max ? flat.slice(0, max) : flat
}

/** @param {Node} node */
const lineOf = (node) => node.startPosition.row + 1
/** @param {Node} node */
const endLineOf = (node) => node.endPosition.row + 1

// String literal contents without quotes (escapes left as written)
/** @param {Node} node */
function stringValue(node) {
    return node.namedChildren.filter((c) => c.type === "string_content" || c.type === "escape_sequence").map((c) => c.text).join("")
}

/** @param {Node|null} node */
const isString = (node) => !!node && (node.type === "string_literal" || node.type === "raw_string_literal")

// Type name without generic args: `Foo<T>` -> "Foo"
/** @param {Node|null} node */
function baseTypeName(node) {
    if (!node) {
        return ""
    }
    if (node.type === "generic_type") {
        return baseTypeName(node.childForFieldName("type"))
    }
    return compact(node.text, 200)
}

/** @param {number} n */
function numberIsTrivial(n) {
    return SKIP_NUMBERS.has(n)
}

/** @param {string} text */
function parseNumber(text) {
    let t = text.replace(/_/g, "")
    if (!/^0[xob]/i.test(t)) {
        t = t.replace(NUMBER_SUFFIX, "")
    } else {
        t = t.replace(/(i8|i16|i32|i64|i128|isize|u8|u16|u32|u64|u128|usize)$/, "")
    }
    if (/^0x/i.test(t)) {
        return parseInt(t.slice(2), 16)
    }
    if (/^0o/i.test(t)) {
        return parseInt(t.slice(2), 8)
    }
    if (/^0b/i.test(t)) {
        return parseInt(t.slice(2), 2)
    }
    return Number(t)
}

// Doc comment text of a comment node, or null if it is a plain comment
/** @param {Node} node @param {"outer"|"inner"} which */
function docText(node, which) {
    if (node.type !== "line_comment" && node.type !== "block_comment") {
        return null
    }
    const marker = which === "outer" ? "outer_doc_comment_marker" : "inner_doc_comment_marker"
    if (!node.namedChildren.some((c) => c.type === marker)) {
        return null
    }
    const doc = node.childForFieldName("doc") || node.namedChildren.find((c) => c.type === "doc_comment")
    return doc ? doc.text : ""
}

/** @param {string[]} docs */
function firstDocLine(docs) {
    for (const doc of docs) {
        for (const line of doc.split("\n")) {
            const trimmed = line.replace(/^\s*\*?\s?/, "").trim()
            if (trimmed) {
                return trimmed
            }
        }
    }
    return ""
}

// Attributes and `///` docs directly above an item
/** @param {Node} node */
function leadingInfo(node) {
    /** @type {string[]} */
    const decorators = []
    /** @type {string[]} */
    const docs = []
    let prev = node.previousSibling
    while (prev) {
        if (prev.type === "attribute_item") {
            const attr = prev.namedChildren.find((c) => c.type === "attribute")
            decorators.unshift(compact(attr ? attr.text : prev.text.replace(/^#\[|\]$/g, ""), 200))
        } else if (prev.type === "line_comment" || prev.type === "block_comment") {
            const doc = docText(prev, "outer")
            if (doc !== null) {
                docs.unshift(doc)
            }
        } else {
            break
        }
        prev = prev.previousSibling
    }
    return { decorators, summary: firstDocLine(docs) }
}

// `use` tree -> list of paths relative to `prefix`
/** @param {Node} node @returns {string[]} */
function useLeaves(node, prefix = "") {
    const join = (/** @type {string} */ a, /** @type {string} */ b) => (a ? `${a}::${b}` : b)
    switch (node.type) {
        case "use_list":
            return node.namedChildren.filter((c) => !c.type.endsWith("comment")).flatMap((c) => useLeaves(c, prefix))
        case "scoped_use_list": {
            const path = node.childForFieldName("path")
            const list = node.childForFieldName("list")
            const inner = path ? join(prefix, path.text) : prefix
            return list ? useLeaves(list, inner) : []
        }
        case "use_as_clause": {
            const path = node.childForFieldName("path")
            const alias = node.childForFieldName("alias")
            return [`${join(prefix, path ? path.text : "")} as ${alias ? alias.text : ""}`]
        }
        default:
            return [join(prefix, compact(node.text, 200).replace(/\s/g, ""))]
    }
}

/** @param {Node} node @returns {{ module: string, names: string[] }} */
function splitUse(node) {
    const lastSep = (/** @type {string} */ text) => text.lastIndexOf("::")
    switch (node.type) {
        case "scoped_use_list": {
            const path = node.childForFieldName("path")
            const list = node.childForFieldName("list")
            return { module: path ? path.text : "", names: list ? useLeaves(list) : [] }
        }
        case "use_list":
            return { module: "", names: useLeaves(node) }
        case "use_wildcard": {
            const text = node.text.replace(/\s/g, "")
            return { module: text.replace(/::\*$/, "").replace(/^\*$/, ""), names: ["*"] }
        }
        case "use_as_clause": {
            const path = node.childForFieldName("path")
            const alias = node.childForFieldName("alias")
            const text = path ? path.text.replace(/\s/g, "") : ""
            const cut = lastSep(text)
            const aliasText = alias ? alias.text : ""
            if (cut < 0) {
                return { module: text, names: [`self as ${aliasText}`] }
            }
            return { module: text.slice(0, cut), names: [`${text.slice(cut + 2)} as ${aliasText}`] }
        }
        default: {
            const text = node.text.replace(/\s/g, "")
            const cut = lastSep(text)
            if (cut < 0) {
                return { module: text, names: [] }
            }
            return { module: text.slice(0, cut), names: [text.slice(cut + 2)] }
        }
    }
}

// Callee text as written, without args: "self.publish", "Vec::new", "foo().bar"
/** @param {Node|null} node @returns {string} */
function calleeName(node) {
    if (!node) {
        return ""
    }
    switch (node.type) {
        case "identifier":
        case "self":
        case "super":
        case "crate":
        case "field_identifier":
            return node.text
        case "scoped_identifier": {
            const path = node.childForFieldName("path")
            const name = node.childForFieldName("name")
            const pathText = path ? calleeName(path) : ""
            return pathText ? `${pathText}::${name ? name.text : ""}` : (name ? name.text : node.text)
        }
        case "generic_type":
        case "generic_type_with_turbofish":
            return calleeName(node.childForFieldName("type"))
        case "generic_function":
            return calleeName(node.childForFieldName("function"))
        case "field_expression":
            return `${calleeName(node.childForFieldName("value"))}.${node.childForFieldName("field")?.text ?? ""}`
        case "call_expression":
            return `${calleeName(node.childForFieldName("function"))}()`
        case "macro_invocation":
            return `${calleeName(node.childForFieldName("macro"))}!()`
        case "try_expression":
            return `${calleeName(node.namedChildren[0] ?? null)}?`
        case "await_expression":
            return `${calleeName(node.namedChildren[0] ?? null)}.await`
        default:
            return compact(node.text, 80)
    }
}

// `.unwrap_or("x")` / `.unwrap_or_else(|_| "x".into())` / `.unwrap_or_default()` after an env lookup
/** @param {Node} node */
function envDefault(node) {
    let current = node
    for (;;) {
        const field = current.parent
        if (!field || field.type !== "field_expression" || field.childForFieldName("value")?.id !== current.id) {
            return null
        }
        const call = field.parent
        if (!call || call.type !== "call_expression") {
            return null
        }
        const method = field.childForFieldName("field")?.text
        const args = call.childForFieldName("arguments")
        if (method === "ok") {
            current = call
            continue
        }
        if (method === "unwrap_or_default") {
            return ""
        }
        if (method === "unwrap_or" || method === "unwrap_or_else") {
            const arg = args?.namedChildren.find((c) => !c.type.endsWith("comment")) ?? null
            return literalOf(method === "unwrap_or_else" && arg?.type === "closure_expression" ? arg.childForFieldName("body") : arg)
        }
        return null
    }
}

// Literal string behind `"x"`, `"x".into()`, `"x".to_string()`, `String::from("x")`, `{ "x" }`
/** @param {Node|null} node @returns {string|null} */
function literalOf(node) {
    if (!node) {
        return null
    }
    if (isString(node)) {
        return stringValue(node)
    }
    if (["integer_literal", "float_literal", "boolean_literal"].includes(node.type)) {
        return node.text
    }
    if (node.type === "block" && node.namedChildren.length === 1) {
        return literalOf(node.namedChildren[0])
    }
    if (node.type === "call_expression") {
        const fn = node.childForFieldName("function")
        if (fn?.type === "field_expression") {
            return literalOf(fn.childForFieldName("value"))
        }
        const args = node.childForFieldName("arguments")
        if (args?.namedChildren.length === 1) {
            return literalOf(args.namedChildren[0])
        }
    }
    return null
}

// First string literal in a macro's token tree
/** @param {Node|undefined} tokenTree */
function macroStringArg(tokenTree) {
    const lit = tokenTree?.namedChildren.find((c) => isString(c))
    return lit ? stringValue(lit) : null
}

/**
 * Extract one Rust file
 * @param {string} source
 * @param {string} path
 */
export async function extractRust(source, path) {
    const parser = await getParser()
    const tree = parser.parse(source)
    if (!tree) {
        throw new Error(`could not parse ${path}`)
    }
    const root = tree.rootNode

    /** @type {Import[]} */
    const imports = []
    /** @type {Sym[]} */
    const symbols = []
    /** @type {Const[]} */
    const consts = []
    /** @type {Env[]} */
    const env = []
    /** @type {FileRef[]} */
    const files = []
    /** @type {Hardcoded[]} */
    const hardcoded = []
    /** @type {Map<string, Set<string>>} identifiers each function body references */
    const identsByFn = new Map()
    /** @type {Map<string, number>} */
    const qualnameCounts = new Map()
    // bare `var`/`var_os` count as env lookups when imported from std::env
    const envAliases = new Set()

    /** @param {string} qualname */
    function uniqueQualname(qualname) {
        const count = (qualnameCounts.get(qualname) ?? 0) + 1
        qualnameCounts.set(qualname, count)
        return count === 1 ? qualname : `${qualname}#${count}`
    }

    /** @param {string} prefix @param {string} name */
    const qualify = (prefix, name) => (prefix ? `${prefix}.${name}` : name)

    /**
     * @param {Node} node @param {string} name @param {string} qualname @param {string} kind @param {string|null} parent
     * @returns {Sym}
     */
    function newSymbol(node, name, qualname, kind, parent) {
        const { decorators, summary } = leadingInfo(node)
        const sym = {
            name, qualname: uniqueQualname(qualname), kind, parent, line: lineOf(node), endLine: endLineOf(node),
            summary, params: [], returns: null, decorators, bases: [], isAsync: false, blocks: [], calls: [],
            complexity: 1,
        }
        symbols.push(sym)
        return sym
    }

    /** @typedef {{ prefix: string, parent: string|null, owner: string|null, trait: string|null, scope: string }} Ctx */

    /** @param {Node} node @param {Ctx} ctx */
    function visitItems(node, ctx) {
        for (const child of node.namedChildren) {
            visitItem(child, ctx)
        }
    }

    /** @param {Node} node @param {Ctx} ctx */
    function visitItem(node, ctx) {
        switch (node.type) {
            case "use_declaration": {
                const arg = node.childForFieldName("argument")
                if (!arg) {
                    return
                }
                const { module, names } = splitUse(arg)
                if (/^(::)?(std::)?env$/.test(module) || module === "std::env") {
                    for (const name of names) {
                        const local = name.includes(" as ") ? name.split(" as ")[1] : name
                        if (/^var(_os)?( as |$)/.test(name)) {
                            envAliases.add(local)
                        }
                    }
                }
                imports.push({ module, names, level: 0, line: lineOf(node), typeOnly: false })
                return
            }
            case "extern_crate_declaration": {
                const name = node.childForFieldName("name")
                const alias = node.childForFieldName("alias")
                imports.push({
                    module: name ? name.text : "", names: alias ? [`self as ${alias.text}`] : [], level: 0,
                    line: lineOf(node), typeOnly: false,
                })
                return
            }
            case "mod_item": {
                const name = node.childForFieldName("name")?.text ?? ""
                const sym = newSymbol(node, name, qualify(ctx.prefix, name), "mod", ctx.parent)
                const body = node.childForFieldName("body")
                if (body) {
                    visitItems(body, { prefix: sym.qualname, parent: sym.qualname, owner: null, trait: null, scope: sym.qualname })
                } else {
                    imports.push({ module: `self::${name}`, names: [], level: 0, line: lineOf(node), typeOnly: false })
                }
                return
            }
            case "function_item":
            case "function_signature_item":
                visitFunction(node, ctx)
                return
            case "struct_item":
            case "enum_item":
            case "union_item":
            case "trait_item": {
                const name = node.childForFieldName("name")?.text ?? ""
                const kind = node.type === "enum_item" ? "enum" : node.type === "trait_item" ? "trait" : "struct"
                const sym = newSymbol(node, name, qualify(ctx.prefix, name), kind, ctx.parent)
                if (node.type === "trait_item") {
                    const bounds = node.childForFieldName("bounds")
                    if (bounds) {
                        sym.bases = bounds.namedChildren.map((b) => baseTypeName(b)).filter((b) => b && !b.startsWith("'"))
                    }
                    const body = node.childForFieldName("body")
                    if (body) {
                        visitItems(body, { prefix: sym.qualname, parent: sym.qualname, owner: sym.qualname, trait: null, scope: sym.qualname })
                    }
                }
                return
            }
            case "impl_item": {
                const typeName = baseTypeName(node.childForFieldName("type"))
                const traitNode = node.childForFieldName("trait")
                const owner = qualify(ctx.prefix, typeName)
                const traitName = traitNode ? baseTypeName(traitNode) : null
                const label = traitNode ? `impl ${compact(traitNode.text, 120)} for ${owner}` : `impl ${owner}`
                const sym = newSymbol(node, typeName, label, "impl", ctx.parent)
                if (traitName) {
                    sym.bases = [traitName]
                }
                const body = node.childForFieldName("body")
                if (body) {
                    visitItems(body, { prefix: ctx.prefix, parent: owner, owner, trait: traitName, scope: owner })
                }
                return
            }
            case "const_item":
            case "static_item": {
                const name = node.childForFieldName("name")?.text ?? ""
                const value = node.childForFieldName("value")
                consts.push({ name, value: value ? compact(value.text) : "", line: lineOf(node), scope: ctx.scope, usedBy: [] })
                // env!/include_str! in a const value still count, but not its numbers
                if (value) {
                    scanBody(value, null, ctx.scope, [], true)
                }
                return
            }
            default:
                return
        }
    }

    /** @param {Node} node @param {Ctx} ctx */
    function visitFunction(node, ctx) {
        const name = node.childForFieldName("name")?.text ?? ""
        const kind = ctx.owner ? "method" : "function"
        const qualname = qualify(ctx.owner ?? ctx.prefix, name)
        const sym = newSymbol(node, name, qualname, kind, ctx.owner ?? ctx.parent)
        if (ctx.trait) {
            sym.bases = [ctx.trait]
        }
        const modifiers = node.namedChildren.find((c) => c.type === "function_modifiers")
        sym.isAsync = !!modifiers && modifiers.children.some((c) => c.type === "async")
        const returns = node.childForFieldName("return_type")
        sym.returns = returns ? compact(returns.text, 200) : null
        const params = node.childForFieldName("parameters")
        for (const param of params?.namedChildren ?? []) {
            if (param.type === "self_parameter") {
                const isRef = param.children.some((c) => c.type === "&")
                const isMut = param.namedChildren.some((c) => c.type === "mutable_specifier")
                sym.params.push({ name: "self", type: isRef ? `&${isMut ? "mut " : ""}Self` : "Self", default: null })
            } else if (param.type === "parameter") {
                const pattern = param.childForFieldName("pattern")
                const type = param.childForFieldName("type")
                sym.params.push({ name: pattern ? compact(pattern.text, 120) : "", type: type ? compact(type.text, 200) : null, default: null })
            } else if (param.type === "variadic_parameter") {
                sym.params.push({ name: "...", type: null, default: null })
            }
        }
        const body = node.childForFieldName("body")
        if (body) {
            scanBody(body, sym, sym.qualname, sym.blocks, false)
        }
    }

    /**
     * Walk a function body (or a const value when inConst) for blocks, calls, env, files, hardcoded values
     * @param {Node} start @param {Sym|null} sym @param {string} scope @param {Block[]} rootBlocks @param {boolean} inConst
     */
    function scanBody(start, sym, scope, rootBlocks, inConst) {
        const idents = sym ? (identsByFn.get(sym.qualname) ?? new Set()) : new Set()
        if (sym) {
            identsByFn.set(sym.qualname, idents)
        }
        const itemCtx = { prefix: sym ? sym.qualname : scope, parent: sym ? sym.qualname : null, owner: null, trait: null, scope }

        /** @param {string} name @param {Node} node */
        const addCall = (name, node) => {
            if (sym) {
                sym.calls.push({ name, line: lineOf(node) })
            }
        }

        /** @param {string} text @param {Node} node */
        const checkNumber = (text, node) => {
            if (inConst || !sym) {
                return
            }
            const value = parseNumber(text)
            if (Number.isNaN(value) || numberIsTrivial(value)) {
                return
            }
            hardcoded.push({ kind: "number", value: text, line: lineOf(node), scope })
        }

        /** @param {string} value @param {Node} node */
        const checkString = (value, node) => {
            if (inConst || !sym) {
                return
            }
            const line = lineOf(node)
            if (URL_RE.test(value)) {
                hardcoded.push({ kind: "url", value, line, scope })
            } else if (ABS_PATH_RE.test(value) && value.length > 1) {
                hardcoded.push({ kind: "path", value, line, scope })
            }
            const ip = value.match(IPV4_RE)
            if (ip && ip.slice(1, 5).every((part) => Number(part) <= 255)) {
                hardcoded.push({ kind: "ip", value: ip[0], line, scope })
            }
        }

        // env!/option_env!/include_str!; `node` is the macro_invocation, or null inside another macro's tokens
        /** @param {Node|null} node @param {Node|undefined} tokenTree @param {string} macroName */
        const checkMacro = (node, tokenTree, macroName) => {
            const short = macroName.replace(/^(::)?(std|core)::/, "")
            const where = node ?? tokenTree
            if (!where) {
                return
            }
            if (ENV_MACROS.has(short)) {
                const name = macroStringArg(tokenTree)
                if (name !== null) {
                    env.push({ name, line: lineOf(where), scope, how: `${short}!`, default: node ? envDefault(node) : null })
                }
            } else if (FILE_MACROS.has(short)) {
                const filePath = macroStringArg(tokenTree)
                if (filePath !== null) {
                    files.push({ path: filePath, line: lineOf(where), scope, mode: "read" })
                }
            }
        }

        /** @param {Node} node */
        const checkCall = (node) => {
            const fn = node.childForFieldName("function")
            if (!fn) {
                return
            }
            const name = calleeName(fn)
            const args = node.childForFieldName("arguments")
            const first = args?.namedChildren.find((c) => !c.type.endsWith("comment")) ?? null
            const short = name.replace(/^(::)?std::/, "")
            if (ENV_FUNCS.has(short) || (fn.type === "identifier" && envAliases.has(name))) {
                const envName = literalOf(first)
                if (envName !== null) {
                    env.push({ name: envName, line: lineOf(node), scope, how: name, default: envDefault(node) })
                }
                return
            }
            const mode = FILE_FUNCS[/** @type {keyof typeof FILE_FUNCS} */ (short.replace(/^.*?(fs::|File::)/, "$1"))]
            if (mode && /(^|::)(fs|File)::/.test(name)) {
                const filePath = first && first.type === "call_expression" && /Path(Buf)?::(new|from)$/.test(calleeName(first.childForFieldName("function")))
                    ? literalOf(first.childForFieldName("arguments")?.namedChildren[0] ?? null)
                    : (isString(first) ? stringValue(/** @type {Node} */ (first)) : null)
                if (filePath !== null) {
                    files.push({ path: filePath, line: lineOf(node), scope, mode })
                }
            }
        }

        // Macro token trees are not parsed; find `name(`, `a::b(`, `x.y(`, `m!(` patterns and literals
        /** @param {Node} tokenTree */
        const scanTokens = (tokenTree) => {
            const kids = tokenTree.children
            for (let i = 0; i < kids.length; i++) {
                const kid = kids[i]
                if (kid.type === "token_tree") {
                    const prev = kids[i - 1]
                    if (prev && prev.type === "!" && kids[i - 2]?.type === "identifier") {
                        const macroName = kids[i - 2].text
                        addCall(`${macroName}!`, kid)
                        checkMacro(null, kid, macroName)
                    } else if (prev && (prev.type === "identifier" || prev.type === "self") && kid.text.startsWith("(")) {
                        const parts = [prev.text]
                        let j = i - 2
                        while (j >= 1 && (kids[j].type === "::" || kids[j].type === ".") && ["identifier", "self", "crate", "super"].includes(kids[j - 1].type)) {
                            parts.unshift(kids[j - 1].text, kids[j].type)
                            j -= 2
                        }
                        addCall(parts.join(""), kid)
                    }
                    scanTokens(kid)
                } else if (kid.type === "identifier") {
                    idents.add(kid.text)
                } else if (kid.type === "integer_literal" || kid.type === "float_literal") {
                    const negative = kids[i - 1]?.type === "-" && !["identifier", "integer_literal", "float_literal", "token_tree"].includes(kids[i - 2]?.type ?? "")
                    checkNumber(negative ? `-${kid.text}` : kid.text, kid)
                } else if (isString(kid)) {
                    checkString(stringValue(kid), kid)
                }
            }
        }

        /** @param {Node} node @param {Block[]} blocks */
        const visit = (node, blocks) => {
            if (node.type === "attribute_item" || node.type === "inner_attribute_item") {
                return
            }
            if (ITEM_KINDS.has(node.type) && node.id !== start.id) {
                visitItem(node, itemCtx)
                return
            }
            const blockKind = BLOCK_KINDS[/** @type {keyof typeof BLOCK_KINDS} */ (node.type)]
            if (blockKind && sym) {
                const block = { kind: blockKind, line: lineOf(node), endLine: endLineOf(node), label: blockLabel(node, blockKind), children: [] }
                blocks.push(block)
                sym.complexity += 1
                for (const child of node.namedChildren) {
                    visit(child, block.children)
                }
                return
            }
            switch (node.type) {
                case "call_expression":
                    addCall(calleeName(node.childForFieldName("function")), node)
                    checkCall(node)
                    break
                case "macro_invocation": {
                    const macroName = calleeName(node.childForFieldName("macro"))
                    addCall(`${macroName}!`, node)
                    checkMacro(node, node.namedChildren.find((c) => c.type === "token_tree"), macroName)
                    for (const child of node.namedChildren) {
                        if (child.type === "token_tree") {
                            scanTokens(child)
                        }
                    }
                    return
                }
                case "field_expression": {
                    // tuple index `x.0` is not a magic number
                    const field = node.childForFieldName("field")
                    if (field?.type === "integer_literal") {
                        const value = node.childForFieldName("value")
                        if (value) {
                            visit(value, blocks)
                        }
                        return
                    }
                    break
                }
                case "integer_literal":
                case "float_literal": {
                    const parent = node.parent
                    const negative = parent?.type === "unary_expression" && parent.children[0]?.type === "-"
                    checkNumber(negative ? `-${node.text}` : node.text, node)
                    return
                }
                case "string_literal":
                case "raw_string_literal":
                    checkString(stringValue(node), node)
                    return
                case "identifier":
                    idents.add(node.text)
                    return
            }
            for (const child of node.namedChildren) {
                visit(child, blocks)
            }
        }
        visit(start, rootBlocks)
    }

    visitItems(root, { prefix: "", parent: null, owner: null, trait: null, scope: "" })

    // consts: which functions mention the name
    for (const constant of consts) {
        for (const [qualname, idents] of identsByFn) {
            if (idents.has(constant.name)) {
                constant.usedBy.push(qualname)
            }
        }
    }

    /** @type {string[]} */
    const fileDocs = []
    for (const child of root.children) {
        const doc = docText(child, "inner")
        if (doc !== null) {
            fileDocs.push(doc)
        } else if (child.type !== "line_comment" && child.type !== "block_comment" && child.type !== "inner_attribute_item") {
            break
        }
    }

    const lineCount = source === "" ? 0 : source.split("\n").length - (source.endsWith("\n") ? 1 : 0)
    tree.delete()
    return {
        path,
        language: "rust",
        lines: lineCount,
        summary: firstDocLine(fileDocs),
        imports,
        symbols,
        consts,
        env,
        files,
        hardcoded,
    }
}

/** @param {Node} node @param {string} kind */
function blockLabel(node, kind) {
    const field = (/** @type {string} */ name) => node.childForFieldName(name)
    switch (kind) {
        case "for":
            return compact(`for ${field("pattern")?.text ?? ""} in ${field("value")?.text ?? ""}`, 60)
        case "while":
            return compact(`while ${field("condition")?.text ?? ""}`, 60)
        case "loop":
            return "loop"
        case "if":
            return compact(`if ${field("condition")?.text ?? ""}`, 60)
        case "match":
            return compact(`match ${field("value")?.text ?? ""}`, 60)
        case "closure":
            return compact(field("parameters")?.text ?? "||", 60)
        default:
            return kind
    }
}

if (import.meta.main) {
    const results = []
    for (const filePath of Deno.args) {
        results.push(await extractRust(await Deno.readTextFile(filePath), filePath))
    }
    console.log(JSON.stringify(results, null, 2))
}
