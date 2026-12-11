import { assert, assertEquals } from "jsr:@std/assert@1.0.13"
import { extractRust } from "../extract/rust.js"

const FIXTURE = `//! Talks to the robot over UDP.
//! Second line.
extern crate serde;
use std::env;
use std::collections::HashMap;
use crate::net::{Socket, codec::Frame as F, util::*};
use tokio;
mod transport;

/// Default port for the robot.
pub const DEFAULT_PORT: u16 = 7779;
static GREETING: &str = "hello";

/// A robot handle.
#[derive(Debug, Clone)]
pub struct Robot {
    port: u16,
}

pub enum Mode { Idle, Run }

pub trait Driver: Send {
    /// Push one command.
    fn push(&self, cmd: u8);
}

impl Robot {
    /// Make a robot.
    pub fn new(port: u16) -> Self {
        let map = HashMap::new();
        Robot { port: port.max(DEFAULT_PORT) }
    }

    pub async fn run(&mut self, items: Vec<u8>) -> Result<(), String> {
        for item in items.iter() {
            if *item > 42 {
                self.publish(*item);
            } else if *item == 0 {
                continue;
            }
        }
        while self.port < 3 {
            loop {
                break;
            }
        }
        match self.port {
            7 => println!("seven {}", compute(3.5)),
            _ => {}
        }
        let add = |x: u8| x + 9;
        let pair = (1, 2);
        let _ = pair.0 + pair.1;
        Ok(())
    }
}

impl Driver for Robot {
    fn push(&self, cmd: u8) {
        let host = env::var("ROBOT_HOST").unwrap_or("10.0.0.5".into());
        let level = std::env::var_os("LOG_LEVEL");
        let key = env!("CARGO_PKG_NAME");
        let opt = option_env!("BUILD_ID").unwrap_or("dev");
        let cfg = std::fs::read_to_string("config/robot.toml");
        std::fs::write("/tmp/robot.log", "x");
        let f = File::open("data.bin");
        let schema = include_str!("schema.json");
        let url = "https://example.com/api";
        let timeout = -1;
        let ratio = 0.35;
        let neg = -5;
        Vec::<u8>::new();
    }
}

#[tokio::main]
async fn main() {
    compute(DEFAULT_PORT as f64);
}

#[test]
fn it_works() {
    assert_eq!(2 + 2, 4);
}

fn compute(x: f64) -> f64 {
    x * 2.0
}
`

const result = await extractRust(FIXTURE, "src/robot.rs")
// 1-based line of the first fixture line containing `snippet`
/** @param {string} snippet */
const lineOf = (snippet) => FIXTURE.split("\n").findIndex((line) => line.includes(snippet)) + 1
/** @param {string} qualname */
const sym = (qualname) => {
    const found = result.symbols.find((s) => s.qualname === qualname)
    assert(found, `missing symbol ${qualname}`)
    return found
}

Deno.test("file fields", () => {
    assertEquals(result.path, "src/robot.rs")
    assertEquals(result.language, "rust")
    assertEquals(result.lines, FIXTURE.split("\n").length - 1)
    assertEquals(result.summary, "Talks to the robot over UDP.")
})

Deno.test("imports", () => {
    const byModule = Object.fromEntries(result.imports.map((i) => [i.module, i]))
    assertEquals(byModule["serde"].names, [])
    assertEquals(byModule["std"].names, ["env"])
    assertEquals(byModule["std::collections"].names, ["HashMap"])
    assertEquals(byModule["crate::net"].names, ["Socket", "codec::Frame as F", "util::*"])
    assertEquals(byModule["tokio"].names, [])
    assertEquals(byModule["self::transport"].names, [])
    assertEquals(byModule["std"].line, 4)
    for (const entry of result.imports) {
        assertEquals(entry.level, 0)
        assertEquals(entry.typeOnly, false)
    }
})

Deno.test("types, traits, impls, mods", () => {
    const robot = sym("Robot")
    assertEquals(robot.kind, "struct")
    assertEquals(robot.decorators, ["derive(Debug, Clone)"])
    assertEquals(robot.summary, "A robot handle.")
    assertEquals(sym("Mode").kind, "enum")
    const driver = sym("Driver")
    assertEquals(driver.kind, "trait")
    assertEquals(driver.bases, ["Send"])
    const traitMethod = sym("Driver.push")
    assertEquals(traitMethod.kind, "method")
    assertEquals(traitMethod.summary, "Push one command.")
    assertEquals(sym("impl Driver for Robot").kind, "impl")
    assertEquals(sym("impl Driver for Robot").bases, ["Driver"])
    assertEquals(sym("transport").kind, "mod")
})

Deno.test("functions and methods", () => {
    const create = sym("Robot.new")
    assertEquals(create.kind, "method")
    assertEquals(create.parent, "Robot")
    assertEquals(create.summary, "Make a robot.")
    assertEquals(create.params, [{ name: "port", type: "u16", default: null }])
    assertEquals(create.returns, "Self")
    assertEquals(create.bases, [])
    assertEquals(create.isAsync, false)

    const run = sym("Robot.run")
    assertEquals(run.isAsync, true)
    assertEquals(run.params, [
        { name: "self", type: "&mut Self", default: null },
        { name: "items", type: "Vec<u8>", default: null },
    ])
    assertEquals(run.returns, "Result<(), String>")
    assertEquals(run.line, lineOf("pub async fn run"))

    // impl Trait for Type: second `push` gets a unique qualname, bases = [Trait]
    const push = result.symbols.find((s) => s.qualname.startsWith("Robot.push"))
    assert(push)
    assertEquals(push.parent, "Robot")
    assertEquals(push.bases, ["Driver"])

    const main = sym("main")
    assertEquals(main.kind, "function")
    assertEquals(main.parent, null)
    assertEquals(main.isAsync, true)
    assertEquals(main.decorators, ["tokio::main"])
    assertEquals(sym("it_works").decorators, ["test"])
    assertEquals(sym("compute").returns, "f64")
})

Deno.test("blocks nest and drive complexity", () => {
    const run = sym("Robot.run")
    const kinds = run.blocks.map((b) => b.kind)
    assertEquals(kinds, ["for", "while", "match", "closure"])
    const forBlock = run.blocks[0]
    assertEquals(forBlock.label, "for item in items.iter()")
    assertEquals(forBlock.line, lineOf("for item in"))
    assertEquals(forBlock.children[0].kind, "if")
    assertEquals(forBlock.children[0].label, "if *item > 42")
    assertEquals(forBlock.children[0].children[0].kind, "if")
    assertEquals(run.blocks[1].children[0].kind, "loop")
    assertEquals(run.blocks[2].label, "match self.port")
    assertEquals(run.blocks[3].label, "|x: u8|")
    // for, if, else-if, while, loop, match, closure
    assertEquals(run.complexity, 8)
    assertEquals(sym("compute").complexity, 1)
})

Deno.test("calls", () => {
    const names = (/** @type {string} */ q) => sym(q).calls.map((c) => c.name)
    assert(names("Robot.new").includes("HashMap::new"))
    assert(names("Robot.new").includes("port.max"))
    const run = names("Robot.run")
    assert(run.includes("self.publish"))
    assert(run.includes("println!"))
    assert(run.includes("compute"), "call inside a macro's tokens")
    assert(run.includes("items.iter"))
    assert(run.includes("Ok"))
    assert(names("it_works").includes("assert_eq!"))
    const push = result.symbols.find((s) => s.qualname.startsWith("Robot.push"))
    assert(push?.calls.some((c) => c.name === "Vec::new"))
    assert(push?.calls.some((c) => c.name === "env::var().unwrap_or"))
    assertEquals(sym("Robot.run").calls.find((c) => c.name === "self.publish")?.line, lineOf("self.publish"))
})

Deno.test("consts", () => {
    const port = result.consts.find((c) => c.name === "DEFAULT_PORT")
    assert(port)
    assertEquals(port.value, "7779")
    assertEquals(port.line, lineOf("pub const DEFAULT_PORT"))
    assertEquals(port.scope, "")
    assertEquals(port.usedBy.sort(), ["Robot.new", "main"])
    const greeting = result.consts.find((c) => c.name === "GREETING")
    assertEquals(greeting?.value, '"hello"')
    assertEquals(greeting?.usedBy, [])
})

Deno.test("long const values are truncated", async () => {
    const long = await extractRust(`const BIG: &str = "${"x".repeat(200)}";\n`, "big.rs")
    assertEquals(long.consts[0].value.length, 80)
})

Deno.test("env", () => {
    const byName = Object.fromEntries(result.env.map((e) => [e.name, e]))
    const pushScope = result.symbols.find((s) => s.qualname.startsWith("Robot.push"))?.qualname
    assertEquals(byName["ROBOT_HOST"], { name: "ROBOT_HOST", line: lineOf("ROBOT_HOST"), scope: pushScope, how: "env::var", default: "10.0.0.5" })
    assertEquals(byName["LOG_LEVEL"].how, "std::env::var_os")
    assertEquals(byName["LOG_LEVEL"].default, null)
    assertEquals(byName["CARGO_PKG_NAME"].how, "env!")
    assertEquals(byName["BUILD_ID"].how, "option_env!")
    assertEquals(byName["BUILD_ID"].default, "dev")
})

Deno.test("env through a bare imported var", async () => {
    const out = await extractRust(`use std::env::var;\nfn f() { let p = var("PORT").unwrap_or_else(|_| "80".to_string()); }\n`, "v.rs")
    assertEquals(out.env, [{ name: "PORT", line: 2, scope: "f", how: "var", default: "80" }])
})

Deno.test("files", () => {
    const files = result.files.map((f) => [f.path, f.mode])
    assertEquals(files, [
        ["config/robot.toml", "read"],
        ["/tmp/robot.log", "write"],
        ["data.bin", "read"],
        ["schema.json", "read"],
    ])
    assert(result.files.every((f) => f.scope.startsWith("Robot.push")))
})

Deno.test("hardcoded", () => {
    const values = result.hardcoded.map((h) => `${h.kind}:${h.value}`)
    for (const expected of ["number:42", "number:3", "number:7", "number:3.5", "number:9", "number:0.35", "number:-5", "number:4", "url:https://example.com/api", "path:/tmp/robot.log", "ip:10.0.0.5"]) {
        assert(values.includes(expected), `missing ${expected} in ${values}`)
    }
    // 0, 1, 2, -1, tuple indexes and const values are not magic
    for (const unexpected of ["number:0", "number:1", "number:2", "number:2.0", "number:-1", "number:7779"]) {
        assert(!values.includes(unexpected), `unexpected ${unexpected}`)
    }
    const url = result.hardcoded.find((h) => h.kind === "url")
    assert(url?.scope.startsWith("Robot.push"))
})

Deno.test("smoke: real dimos file", async () => {
    const candidates = [
        `${Deno.env.get("HOME")}/repos/dimos/native/rust/dimos-module/src/lib.rs`,
        `${Deno.env.get("HOME")}/repos/dimos/native/rust/dimos-module/src/module.rs`,
    ]
    for (const filePath of candidates) {
        const out = await extractRust(await Deno.readTextFile(filePath), filePath)
        assertEquals(out.language, "rust")
        assert(out.symbols.length > 0, `${filePath}: no symbols`)
        assert(out.imports.length > 0, `${filePath}: no imports`)
        assert(out.lines > 0)
        const qualnames = out.symbols.map((s) => s.qualname)
        assertEquals(new Set(qualnames).size, qualnames.length, "qualnames are unique")
    }
})
