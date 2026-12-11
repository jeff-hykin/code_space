// Small shared helpers: DOM, colors, formatting, API.

export const $ = (selector, root = document) => root.querySelector(selector)

/** @param {string} tag @param {Record<string, any>} props @param {...any} children */
export function h(tag, props = {}, ...children) {
    const element = document.createElement(tag)
    for (const [key, value] of Object.entries(props ?? {})) {
        if (value === undefined || value === null || value === false) {
            continue
        }
        if (key.startsWith("on")) {
            element.addEventListener(key.slice(2).toLowerCase(), value)
        } else if (key === "class") {
            element.className = value
        } else if (key === "html") {
            element.innerHTML = value
        } else if (key === "style" && typeof value === "object") {
            Object.assign(element.style, value)
        } else {
            element.setAttribute(key, value === true ? "" : value)
        }
    }
    for (const child of children.flat(Infinity)) {
        if (child === null || child === undefined || child === false) {
            continue
        }
        element.append(child instanceof Node ? child : document.createTextNode(String(child)))
    }
    return element
}

export async function api(path, options, attempts = 3) {
    for (let attempt = 1; ; attempt++) {
        try {
            const response = await fetch(path, options)
            return await response.json()
        } catch (error) {
            // transient network errors (e.g. the network changed): retry a couple of times
            if (attempt >= attempts) {
                throw error
            }
            await new Promise((resolve) => setTimeout(resolve, 500 * attempt))
        }
    }
}

export function hashString(text) {
    let hash = 0
    for (const char of text) {
        hash = (Math.imul(hash, 31) + char.codePointAt(0)) >>> 0
    }
    return hash
}

/** A stable hue per folder group (first two path segments). */
export function folderColor(path, dark = true, saturation = 0.42) {
    const key = path.split("/").slice(0, 2).join("/")
    const hue = (hashString(key) % 360) / 360
    return hsl(hue, saturation, dark ? 0.55 : 0.5)
}

export function hsl(h, s, l) {
    const a = s * Math.min(l, 1 - l)
    const f = (n) => {
        const k = (n + h * 12) % 12
        return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))
    }
    const to = (value) => Math.round(value * 255).toString(16).padStart(2, "0")
    return `#${to(f(0))}${to(f(8))}${to(f(4))}`
}

/** Blue → amber → red for 0..1. */
export function heat(value) {
    const t = Math.max(0, Math.min(1, value))
    if (t < 0.5) {
        return hsl(0.58 - t * 0.9, 0.65, 0.55)
    }
    return hsl(0.13 - (t - 0.5) * 0.26, 0.8, 0.55)
}

export const fmtBytes = (bytes) => (bytes === null || bytes === undefined ? "size unknown" : bytes > 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes > 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.round(bytes / 1e3)} KB`)
export const fmtLines = (lines) => (lines >= 1e6 ? `${(lines / 1e6).toFixed(1)}M lines` : lines >= 1e3 ? `${Math.round(lines / 1e3)}k lines` : `${lines} lines`)
export const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`
export const baseName = (path) => path.split("/").pop()
export const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char])

/** Topic colors: known dimos topics keep the same color everywhere (borrowed from code-space's palette). */
const TOPIC_FAMILIES = [
    ["odom odometry joint_state imu pose", "#257de0", "#69adff"],
    ["cmd_vel twist", "#f47230", "#ff9860"],
    ["world_observations", "#00a888", "#36d7b1"],
    ["color_image camera_info image depth_image", "#dc6199", "#f694c0"],
    ["lidar pointcloud global_map map costmap", "#008a17", "#50ce68"],
    ["tf tf_static", "#6a4ce2", "#ad99ff"],
    ["path goal_request goal", "#d49400", "#f2bd46"],
]
const TOPIC_PALETTE = ["#008aa6", "#b36329", "#a548bd", "#6e8426", "#52cbdc", "#e8ad76", "#dc97ec", "#bbd77b", "#ec4647", "#7a8cff"]
export function topicColor(topic, dark = true) {
    const name = topic.replace(/^\/+/, "").split("/").pop()
    for (const [names, light, darkColor] of TOPIC_FAMILIES) {
        if (names.split(" ").some((candidate) => name === candidate || name.includes(candidate))) {
            return dark ? darkColor : light
        }
    }
    return TOPIC_PALETTE[hashString(name) % TOPIC_PALETTE.length]
}

/** Does any changed line range touch [start, end]? */
export const touches = (ranges, start, end) => (ranges ?? []).some(([a, b]) => a <= end && b >= start)

/** replaceChildren, skipping null/false (conditional sections) instead of printing "null". */
export function fill(element, ...children) {
    element.replaceChildren(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false))
    return element
}
