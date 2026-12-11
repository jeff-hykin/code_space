// Screenshot a running code_space: deno run -A tools/shots.js <base-url> <out-dir> <shots.json>
// shots.json: [{ "name": "x", "hash": "#/universe", "wait": 4000, "steps": [{ "eval": "js" } | { "click": "css" } | { "wait": ms }] }]
import { chromium } from "npm:playwright@1.57.0"

const [base, outDir, shotsFile] = Deno.args
const shots = JSON.parse(await Deno.readTextFile(shotsFile))
const executablePath = Deno.env.get("CODE_SPACE_CHROME") ?? [...Deno.readDirSync(`${Deno.env.get("HOME")}/Library/Caches/ms-playwright`)].filter((entry) => entry.name.startsWith("chromium_headless_shell")).map((entry) => entry.name).sort().map((name) => `${Deno.env.get("HOME")}/Library/Caches/ms-playwright/${name}/chrome-headless-shell-mac-arm64/chrome-headless-shell`).pop()
const browser = await chromium.launch({ executablePath, args: (Deno.env.get("CODE_SPACE_GL") ?? "--use-angle=metal --enable-gpu --ignore-gpu-blocklist").split(" ") })
const mobile = Deno.env.get("CODE_SPACE_MOBILE") === "1"
const page = mobile
    ? await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true })).newPage()
    : await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 })
const errors = []
page.on("console", (message) => message.type() === "error" && !message.text().startsWith("Failed to load resource") && errors.push(message.text()))
page.on("pageerror", (error) => errors.push(error.message))
page.on("response", (response) => response.status() >= 400 && errors.push(`${response.status()} ${response.url().replace(/^https?:\/\/[^/]+/, "")}`))
let loaded = false
for (const shot of shots) {
    const url = `${base}${shot.hash ?? ""}`
    if (!loaded || shot.reload) {
        await page.goto(url, { timeout: 120000 })
        await page.waitForSelector("body[data-ready]", { timeout: 300000 })
        loaded = true
    } else {
        await page.evaluate((hash) => { location.hash = hash }, shot.hash ?? "")
    }
    await page.waitForTimeout(800)
    await page.waitForFunction(() => document.querySelector("#loading")?.hidden, null, { timeout: 300000 }).catch(() => {})
    for (const step of shot.steps ?? []) {
        if (step.eval) {
            await page.evaluate(step.eval)
        } else if (step.click) {
            await page.click(step.click)
        } else if (step.tap) {
            // tap the middle of the 3D stage (offset by a fraction of its size)
            const box = await (await page.$("#stage canvas")).boundingBox()
            await page.touchscreen.tap(box.x + box.width * (step.tap[0] ?? 0.5), box.y + box.height * (step.tap[1] ?? 0.5))
        } else if (step.wait) {
            await page.waitForTimeout(step.wait)
        } else if (step.waitFor) {
            await page.waitForFunction(step.waitFor, null, { timeout: 300000 }).catch(() => console.error(`timeout: ${step.waitFor}`))
        }
    }
    await page.waitForTimeout(shot.wait ?? 2500)
    await page.screenshot({ path: `${outDir}/${shot.name}.png`, timeout: 180000 })
    console.log(`${shot.name}.png${errors.length ? `  errors: ${errors.splice(0).join(" | ").slice(0, 400)}` : ""}`)
}
await browser.close()
