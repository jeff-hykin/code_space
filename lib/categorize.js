// What kind of thing a file is, for picking its shape: constants, util functions, simple classes, complex classes,
// tests, blueprints/config, or other.
import { TEST_PATTERN } from "./model.js"

const SIMPLE_BASES = /(^|\.)(BaseModel|NamedTuple|TypedDict|Enum|IntEnum|StrEnum|Flag|Struct|Protocol|LCMMessage|Msg|Message|Timestamped)$/
const SIMPLE_DECORATORS = /^(dataclass|dataclasses\.dataclass|attr\.s|attrs|define|frozen)/

/** What kind of thing a file gives its importers: constants, util functions, simple classes, complex classes or other. */
export function categorizeSymbols(file, names) {
    const symbols = file?.symbols ?? []
    const consts = new Set((file?.consts ?? []).map((constant) => constant.name))
    const pick = names.length ? names.map((name) => name.split(" as ")[0].split("::").pop()) : null
    const relevant = pick ? pick : [...symbols.filter((symbol) => !symbol.parent).map((symbol) => symbol.name), ...consts]
    const counts = { constants: 0, utils: 0, simple: 0, complex: 0, other: 0 }
    const isMessageFile = /(^|\/)(msgs|lcm_msgs|messages|types)\//.test(file?.path ?? "")
    for (const name of relevant) {
        if (consts.has(name) || /^[A-Z][A-Z0-9_]+$/.test(name)) {
            counts.constants += 1
            continue
        }
        const symbol = symbols.find((candidate) => candidate.name === name && !candidate.parent)
        if (!symbol) {
            counts.other += 1
        } else if (symbol.kind === "function") {
            counts.utils += 1
        } else if (["class", "struct", "enum", "trait"].includes(symbol.kind)) {
            const methods = symbols.filter((candidate) => candidate.parent === symbol.qualname && candidate.kind === "method")
            const logic = methods.reduce((sum, method) => sum + (method.complexity ?? 1), 0)
            const simple = symbol.kind === "enum" || symbol.kind === "struct" || isMessageFile
                || (symbol.decorators ?? []).some((decorator) => SIMPLE_DECORATORS.test(decorator))
                || (symbol.bases ?? []).some((base) => SIMPLE_BASES.test(base))
                || (methods.length <= 3 && logic <= 6)
            counts[simple ? "simple" : "complex"] += 1
        } else {
            counts.other += 1
        }
    }
    // the file's role is its most "serious" export
    for (const category of ["complex", "simple", "utils", "constants"]) {
        if (counts[category]) {
            return { category, counts }
        }
    }
    return { category: "other", counts }
}


/** A whole file's role (no specific imported names): tests and blueprints first, then its exports. */
export function categorizeFile(file) {
    if (!file) {
        return "other"
    }
    if (TEST_PATTERN.test(file.path)) {
        return "test"
    }
    if (/(^|\/)(blueprints?|config|settings)(\/|\.py$|_)/.test(file.path)) {
        return "config"
    }
    return categorizeSymbols(file, []).category
}
