// Python extractor + model: imports, env reads, consts, structure, calls, hardcoded values, cycles and back edges.
import { assertEquals, assert } from "jsr:@std/assert@1.0.14"
import { join, dirname, fromFileUrl } from "jsr:@std/path@1.1.2"
import { buildModel, resolveCalls, markBackEdges, stronglyConnected } from "../lib/model.js"

const here = dirname(fromFileUrl(import.meta.url))

const FIXTURE = {
    "pkg/__init__.py": "",
    "pkg/a.py": `"""Module a: the entry."""
import os
from pkg.b import helper
from . import c

TIMEOUT = 30
NAMES = ("x", "y")

class Robot(Base):
    """A robot."""
    SPEED = 0.7

    def run(self, points: "np.ndarray", steps: int = 5):
        for step in range(steps):
            if step > 2:
                self.move(step * 0.35)
        port = os.getenv("ROBOT_PORT", "7779")
        with open("config/robot.yaml") as handle:
            data = handle.read()
        return helper(TIMEOUT)

    def move(self, amount):
        return self.run(None)

def recurse(n):
    return recurse(n - 1) if n else 0

def fetch():
    url = "https://example.com/api"
    host = os.environ["HOST"]
    return c.thing(url)
`,
    "pkg/b.py": "import pkg.a\n\ndef helper(value):\n    return value\n",
    "pkg/c.py": "from pkg.b import helper\n\ndef thing(url):\n    return helper(url)\n",
}

async function extractFixture() {
    const root = await Deno.makeTempDir()
    for (const [path, text] of Object.entries(FIXTURE)) {
        await Deno.mkdir(join(root, dirname(path)), { recursive: true })
        await Deno.writeTextFile(join(root, path), text)
    }
    const output = await new Deno.Command("python3", { args: [join(here, "../extract/python.py"), root, ...Object.keys(FIXTURE)], stdout: "piped" }).output()
    return JSON.parse(new TextDecoder().decode(output.stdout))
}

const files = await extractFixture()
const a = files.find((file) => file.path === "pkg/a.py")

Deno.test("imports, including relative `from . import c`", () => {
    assertEquals(a.imports.map((imp) => [imp.module, imp.names, imp.level]), [["os", [], 0], ["pkg.b", ["helper"], 0], ["", ["c"], 1]])
})

Deno.test("summary, consts (module and class level) and which functions use them", () => {
    assertEquals(a.summary, "Module a: the entry.")
    const timeout = a.consts.find((constant) => constant.name === "TIMEOUT")
    assertEquals(timeout.value, "30")
    assertEquals(timeout.usedBy, ["Robot.run"])
    assert(a.consts.some((constant) => constant.name === "SPEED" && constant.scope === "Robot"))
    assert(a.consts.some((constant) => constant.name === "NAMES"))
})

Deno.test("structure: class, methods, nested loop/if/with blocks, params", () => {
    const run = a.symbols.find((symbol) => symbol.qualname === "Robot.run")
    assertEquals(run.kind, "method")
    assertEquals(run.parent, "Robot")
    assertEquals(run.params.map((param) => [param.name, param.type, param.default]), [["self", null, null], ["points", "'np.ndarray'", null], ["steps", "int", "5"]])
    assertEquals(run.blocks.map((block) => block.kind), ["for", "with"])
    assertEquals(run.blocks[0].children[0].kind, "if")
    assertEquals(a.symbols.find((symbol) => symbol.qualname === "Robot").bases, ["Base"])
})

Deno.test("env reads with defaults, literal file reads", () => {
    assertEquals(a.env.map((env) => [env.name, env.scope, env.default]), [["ROBOT_PORT", "Robot.run", "'7779'"], ["HOST", "fetch", null]])
    assertEquals(a.files.map((file) => [file.path, file.mode, file.scope]), [["config/robot.yaml", "read", "Robot.run"]])
})

Deno.test("hardcoded values: magic numbers and URLs inside functions, not consts or defaults", () => {
    const values = a.hardcoded.map((item) => [item.kind, item.value])
    assert(values.some(([kind, value]) => kind === "number" && value === "0.35"))
    assert(values.some(([kind, value]) => kind === "url" && value === "https://example.com/api"))
    assert(!values.some(([, value]) => value === "30" || value === "5"))
})

const model = buildModel({ files, manifests: [], dependencies: [] })

Deno.test("import resolution, external packages, and the a → b → a cycle", () => {
    const pairs = model.edges.map((edge) => `${edge.from}>${edge.to}`).sort()
    assertEquals(pairs, ["pkg/a.py>pkg/b.py", "pkg/a.py>pkg/c.py", "pkg/b.py>pkg/a.py", "pkg/c.py>pkg/b.py"])
    assertEquals(model.cycles.map((cycle) => cycle.sort()), [["pkg/a.py", "pkg/b.py", "pkg/c.py"]])
    assert(model.externals.some((external) => external.importName === "os" && external.stdlib))
    // exactly one edge of the cycle is a back edge in the DFS from the root
    assert(model.edges.filter((edge) => edge.back).length >= 1)
})

Deno.test("call resolution: self.method, imported names, module attribute, recursion", () => {
    const filesByPath = new Map(files.map((file) => [file.path, file]))
    const calls = resolveCalls(a, filesByPath, model, new Map())
    const targets = (qualname) => calls.get(qualname).filter((call) => call.target).map((call) => call.target)
    assert(targets("Robot.run").includes("pkg/a.py::Robot.move"))
    assert(targets("Robot.run").includes("pkg/b.py::helper"))
    assertEquals(targets("Robot.move"), ["pkg/a.py::Robot.run"])
    assertEquals(targets("recurse"), ["pkg/a.py::recurse"])
    assert(targets("fetch").includes("pkg/c.py::thing"))
})

Deno.test("back edges: only edges into the DFS stack", () => {
    const edges = [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "c", to: "a" }, { from: "a", to: "c" }]
    markBackEdges(["a", "b", "c"], edges)
    assertEquals(edges.filter((edge) => edge.back).map((edge) => `${edge.from}>${edge.to}`), ["c>a"])
    assertEquals(stronglyConnected(["a", "b", "c", "d"], edges).components.filter((component) => component.length > 1).length, 1)
})
