// Screenshot a page: deno run -A tools/shoot.js <url> <out.png> [waitMs] [width] [height]
import { chromium } from "npm:playwright@1.57.0"

const [url, out, waitMs = "3000", width = "1600", height = "1000"] = Deno.args
const browser = await chromium.launch({ executablePath: Deno.env.get("CODE_SPACE_CHROME") || "/Users/jeffhykin/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell", args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] })
const page = await browser.newPage({ viewport: { width: +width, height: +height }, deviceScaleFactor: 1 })
page.on("console", (message) => {
    if (message.type() === "error") {
        console.error("console:", message.text())
    }
})
page.on("pageerror", (error) => console.error("pageerror:", error.message))
await page.goto(url)
await page.waitForTimeout(+waitMs)
await page.screenshot({ path: out })
await browser.close()
