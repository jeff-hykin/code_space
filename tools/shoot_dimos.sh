#!/usr/bin/env bash
# Rebuild every screenshot in screenshots/ from fresh code_space servers on dimos (whole repo, 5 PRs, a branch, a Rust function).
set -u
cd "$(dirname "$0")/.."
DIMOS=${DIMOS:-$HOME/repos/dimos}
pkill -f "deno run -A main.js" ; sleep 1
rm -rf "$DIMOS/.code_space"
start() { (deno run -A main.js "$@" > "/tmp/cs_$2.log" 2>&1 &) ; }
deno run -A main.js "$DIMOS/dimos/core/module.py" --no-open --port 8777 > /tmp/cs_8777.log 2>&1 &
deno run -A main.js "$DIMOS/native/rust/dimos-module/src/lib.rs::run_with_transport" --no-open --port 8786 > /tmp/cs_8786.log 2>&1 &
deno run -A main.js jeff/fix/restart_module_hosted --repo "$DIMOS" --no-open --port 8787 > /tmp/cs_8787.log 2>&1 &
PRS="5766:8781:python_native_rpc 5762:8782:core-last-upward-imports 5761:8783:core-without-the-viewer 5760:8784:cli-commands-as-plug-ins 5756:8785:restart_module_hosted"
for pr in $PRS; do IFS=: read n p slug <<< "$pr"; deno run -A main.js "$n" --repo "$DIMOS" --no-open --port "$p" > "/tmp/cs_$p.log" 2>&1 & done
for p in 8777 8781 8782 8783 8784 8785 8786 8787; do until grep -q "open http" "/tmp/cs_$p.log"; do sleep 3; done; done
echo "servers up"
shoot() { mkdir -p "screenshots/$2"; echo "== $2"; timeout 2400 deno run -A tools/shots.js "http://127.0.0.1:$1/" "screenshots/$2" "$3" 2>&1 | grep -v "^\s*$" | cut -c1-240; }
shoot 8777 dimos tools/shots/dimos.json
shoot 8777 dimos tools/shots/slices.json
for pr in $PRS; do IFS=: read n p slug <<< "$pr"; shoot "$p" "pr_$slug" tools/shots/pr.json; done
shoot 8786 rust_function tools/shots/target.json
shoot 8787 branch_restart_module_hosted tools/shots/target.json
CODE_SPACE_MOBILE=1 shoot 8777 mobile tools/shots/mobile.json
rm -rf "$DIMOS/.code_space"  # the slice shots save demo pins/groups there
echo "all done"
