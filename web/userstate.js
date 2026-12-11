// What the user builds on top of the code: slices (pinned subsets), bookmarks (a place + camera) and named groups.
// Saved to the repo's .code_space/state.json through /api/state.
import { api, h, fill, hsl, hashString } from "./util.js"

export const userState = { slices: { main: [] }, activeSlice: "main", bookmarks: [], groups: [] }
const listeners = new Set()

export async function loadUserState() {
    try {
        Object.assign(userState, await api("/api/state"))
    } catch {
        // an older server without saved state: start empty
    }
    userState.slices ??= { main: [] }
    userState.activeSlice ??= Object.keys(userState.slices)[0] ?? "main"
    userState.slices[userState.activeSlice] ??= []
}

export async function saveUserState() {
    await api("/api/state", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(userState) })
    listeners.forEach((listener) => listener())
}

export const onUserStateChange = (listener) => listeners.add(listener)

export const slice = () => userState.slices[userState.activeSlice] ?? []
export const isPinned = (id) => slice().includes(id)

export async function pin(ids) {
    const current = slice()
    for (const id of [ids].flat()) {
        if (!current.includes(id)) {
            current.push(id)
        }
    }
    userState.slices[userState.activeSlice] = current
    await saveUserState()
}

export async function unpin(id) {
    userState.slices[userState.activeSlice] = slice().filter((other) => other !== id)
    await saveUserState()
}

export const groupsOf = (id) => userState.groups.filter((group) => group.members.includes(id))
export const groupColor = (group) => group.color ?? hsl((hashString(group.name) % 360) / 360, 0.6, 0.6)

export async function addToGroup(name, ids) {
    let group = userState.groups.find((candidate) => candidate.name === name)
    if (!group) {
        group = { name, members: [] }
        userState.groups.push(group)
    }
    for (const id of [ids].flat()) {
        if (!group.members.includes(id)) {
            group.members.push(id)
        }
    }
    await saveUserState()
}

export async function removeFromGroup(name, id) {
    const group = userState.groups.find((candidate) => candidate.name === name)
    if (group) {
        group.members = group.members.filter((member) => member !== id)
        userState.groups = userState.groups.filter((candidate) => candidate.members.length)
        await saveUserState()
    }
}

export async function addBookmark(bookmark) {
    userState.bookmarks.push({ ...bookmark, at: new Date().toISOString() })
    await saveUserState()
}

/** Pin / group / bookmark buttons shown at the top of the inspector for anything selectable. */
export function actionBar({ id, label, onBookmark, onComment }) {
    const groupInput = h("input", { placeholder: "group name", list: "group-names", style: { width: "120px", background: "var(--bg)", border: "1px solid var(--line)", borderRadius: "6px", padding: "3px 7px" } })
    const groupForm = h("form", { hidden: true, style: { display: "flex", gap: "4px", marginTop: "6px" }, onsubmit: async (event) => {
        event.preventDefault()
        if (groupInput.value.trim()) {
            await addToGroup(groupInput.value.trim(), id)
            groupForm.hidden = true
            draw()
        }
    } }, groupInput, h("button", { type: "submit" }, "Add"), h("datalist", { id: "group-names" }, userState.groups.map((group) => h("option", { value: group.name }))))
    const bar = h("div", { class: "action-bar" })
    const draw = () => {
        const pinned = isPinned(id)
        fill(bar,
            h("div", { style: { display: "flex", gap: "4px", flexWrap: "wrap" } },
                h("button", { class: pinned ? "active" : "", title: pinned ? "Remove from the slice" : `Add to slice "${userState.activeSlice}"`, onclick: async () => { pinned ? await unpin(id) : await pin(id); draw() } }, pinned ? "📌 Pinned" : "📌 Pin"),
                h("button", { title: "Save this view and camera", onclick: onBookmark }, "★ Bookmark"),
                h("button", { title: "Put this in a named group", onclick: () => { groupForm.hidden = !groupForm.hidden; groupInput.focus() } }, "▣ Group"),
                h("button", { title: "Comment on this", onclick: onComment }, "💬"),
            ),
            groupsOf(id).length ? h("div", { style: { display: "flex", gap: "4px", flexWrap: "wrap", marginTop: "6px" } }, groupsOf(id).map((group) => h("span", { class: "kind", style: { color: groupColor(group) }, title: "click to remove", onclick: async () => { await removeFromGroup(group.name, id); draw() } }, `▣ ${group.name} ×`))) : null,
            groupForm,
        )
    }
    draw()
    return bar
}
