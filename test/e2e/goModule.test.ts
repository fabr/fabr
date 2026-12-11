/*
 * Copyright (c) 2026 Nathan Keynes <nkeynes@deadcoderemoval.net>
 *
 * This file is part of Fabr.
 *
 * Fabr is free software: you can redistribute it and/or modify it under the
 * terms of the GNU General Public License as published by the Free Software
 * Foundation, either version 3 of the License, or (at your option) any later
 * version.
 *
 * Fabr is distributed in the hope that it will be useful, but WITHOUT ANY
 * WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
 * FOR A PARTICULAR PURPOSE. See the GNU General Public License for more
 * details.
 */

import { expect } from "chai";
import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import { removeTree, runFabr, withShell } from "./harness";

/* The Go plugin through the real CLI, over a stub `go` (STUB_GO) in place of
 * the toolchain download: what fabr stages for `go` (the generated go.mod, the
 * vendored modules) and what it makes of what `go` writes (binaries, test
 * events). The stub compiles nothing, so whether real Go accepts the staged
 * tree is not checked here. */

/**
 * A stub `go` command, run as `GO`: `go list -f … ./...` prints each main
 * package's import path, `go build -o <dir>/ ./...` writes each main
 * package's "binary", refusing as `go` does where there is none,
 * `go build` with no `-o` compiles nothing and succeeds, `go build -o <file>
 * <package>` writes the one, and
 * `go test -json ./...` reports each `TestXxx` function of a package's
 * `_test.go` files as passing, or failing where its name holds `Fail` or its
 * package's tests name, on a `// needs <path>` line, a file beside them or a
 * vendored module that is not there. A
 * binary is a shell script printing its import path, the modules vendored
 * beside it and any `-tags` flag it was built with. A file whose
 * `//go:build` line names a tag `-tags` does not give, nor GOOS, is no part of
 * its package, a test file included.
 */
const STUB_GO: Record<string, string> = {
  "teststub/go/bin/go": `const fs = require("fs"), path = require("path");
const args = process.argv.slice(2);
const mod = fs.readFileSync("go.mod", "utf8").match(/^module\\s+(\\S+)/m)[1];
const vendored = fs.existsSync("vendor/modules.txt")
  ? fs.readFileSync("vendor/modules.txt", "utf8").split("\\n").filter(l => l.startsWith("# ")).map(l => l.split(" ")[1])
  : [];
const dirs = [];
(function walk(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  if (entries.some(e => e.isFile() && e.name.endsWith(".go"))) dirs.push(dir);
  for (const e of entries) {
    if (e.isDirectory() && e.name !== "vendor" && !e.name.startsWith(".")) walk(path.posix.join(dir, e.name));
  }
})(".");
const importPath = dir => (dir === "." ? mod : mod + "/" + dir.replace(/^\\.\\//, ""));
const sources = (dir, test) =>
  fs.readdirSync(dir).filter(n => n.endsWith(".go") && n.endsWith("_test.go") === test).map(n => fs.readFileSync(path.join(dir, n), "utf8"));
const tagged = (args.find(arg => arg.startsWith("-tags=")) || "-tags=").slice("-tags=".length).split(",").concat([process.env.GOOS]);
const admitted = s => {
  const constraint = s.match(/^\\/\\/go:build (\\S+)$/m);
  return constraint === null || tagged.includes(constraint[1]);
};
const isMain = dir => sources(dir, false).filter(admitted).some(s => /^package main\\b/m.test(s));
if (args[0] === "list") {
  for (const dir of dirs.filter(isMain)) console.log(importPath(dir));
} else if (args[0] === "build") {
  const at = args.indexOf("-o");
  if (at === -1) {
    process.exit(0);
  }
  const out = args[at + 1];
  const packages = args.slice(at + 2);
  const mains = packages[0] === "./..." ? dirs.filter(isMain) : [packages[0] === "." ? "." : "./" + packages[0].replace(/^\\.\\//, "")];
  if (mains.length === 0) {
    console.error("go: no main packages to build");
    process.exit(1);
  }
  for (const dir of mains) {
    const file = out.endsWith("/") ? path.join(out, importPath(dir).split("/").pop()) : out;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tags = args.find(arg => arg.startsWith("-tags="));
    const built = importPath(dir) + " with " + (vendored.join(" ") || "nothing") + (tags ? " " + tags : "");
    fs.writeFileSync(file, "#!/bin/sh\\necho '" + built + "'\\n", { mode: 0o755 });
  }
} else if (args[0] === "test") {
  let failed = false;
  for (const dir of dirs) {
    const pkg = importPath(dir);
    const tests = sources(dir, true).filter(admitted).flatMap(s => [...s.matchAll(/^func (Test\\w+)\\(/gm)].map(m => m[1]));
    console.log(JSON.stringify({ Action: "start", Package: pkg }));
    if (tests.length === 0) {
      console.log(JSON.stringify({ Action: "skip", Package: pkg, Elapsed: 0 }));
      continue;
    }
    const needs = sources(dir, true).filter(admitted).flatMap(s => [...s.matchAll(/^\\/\\/ needs (\\S+)$/gm)].map(m => m[1]));
    const missing = needs.some(need => !fs.existsSync(path.join(dir, need)) && !vendored.includes(need));
    let packageFailed = false;
    for (const test of tests) {
      const action = test.includes("Fail") || missing ? "fail" : "pass";
      packageFailed = packageFailed || action === "fail";
      console.log(JSON.stringify({ Action: "run", Package: pkg, Test: test }));
      console.log(JSON.stringify({ Action: action, Package: pkg, Test: test, Elapsed: 0 }));
    }
    failed = failed || packageFailed;
    console.log(JSON.stringify({ Action: packageFailed ? "fail" : "pass", Package: pkg, Elapsed: 0 }));
  }
  process.exit(failed ? 1 : 0);
} else {
  console.error("stub go: unsupported command " + args.join(" "));
  process.exit(2);
}
`,
};

/** The project declarations putting {@link STUB_GO} in place as `GO`. */
const STUB_GO_CONFIG =
  "plugin @fabr-build/js;\nplugin @fabr-build/go;\n" +
  "js_script stub_go { deps = teststub:go/**; entry = teststub:go/bin/go; }\nGO = stub_go;\n";

/** Two modules of the project, `example.com/hello` requiring `example.com/greet`, and a program of the first. */
const PROJECT: Record<string, string> = {
  ...STUB_GO,
  "PROJECT.fabr":
    STUB_GO_CONFIG +
    "go_module example.com/greet { srcs = greet:**/*.go; deps = go1.22; }\n" +
    "go_module example.com/hello { srcs = hello:**/*.go; deps = go1.22 example.com/greet; }\n" +
    "go_program hi { srcs = example.com/hello; main = cmd/hi; }\n" +
    "go_program solo { srcs = ./solo:**/*.go; deps = go1.22 example.com/greet; }\n",
  "greet/greet.go": 'package greet\n\nfunc Hello() string { return "hello" }\n',
  "greet/greet_test.go": 'package greet\n\nimport "testing"\n\nfunc TestHello(t *testing.T) {}\n',
  "hello/main.go": 'package main\n\nimport "example.com/greet"\n\nfunc main() { println(greet.Hello()) }\n',
  "hello/cmd/hi/main.go": 'package main\n\nimport "example.com/greet"\n\nfunc main() { println(greet.Hello()) }\n',
  "solo/main.go": 'package main\n\nimport "example.com/greet"\n\nfunc main() { println(greet.Hello()) }\n',
  "hello/hello_test.go": 'package main\n\nimport "testing"\n\nfunc TestMain1(t *testing.T) {}\n\nfunc TestMain2(t *testing.T) {}\n',
};

describe("e2e: Go modules", () => {
  withShell("builds each main package of a module, with the modules it requires vendored", () => {
    const result = runFabr(PROJECT, ["ls", "example.com/hello"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout.split("\n").filter(Boolean).sort()).to.deep.equal(["cmd/hi", "hello"]);
  });

  withShell("runs a module's main package, named by its binary", () => {
    const result = runFabr(PROJECT, ["run", "example.com/hello:hello"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("example.com/hello with example.com/greet\n");
  });

  withShell("runs a go_program, built from its main package", () => {
    const result = runFabr(PROJECT, ["run", "hi"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("example.com/hello/cmd/hi with example.com/greet\n");
  });

  withShell("builds a go_program with the build tags GO_TAGS names", () => {
    const result = runFabr(
      {
        ...PROJECT,
        "PROJECT.fabr":
          PROJECT["PROJECT.fabr"] + "GO_TAGS = noembed netgo;\ngo_program tagged { srcs = example.com/hello; main = cmd/hi; }\n",
      },
      ["run", "tagged"]
    );
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("example.com/hello/cmd/hi with example.com/greet -tags=netgo,noembed\n");
  });

  withShell("builds what a reference names with the quoted build tags it requires", () => {
    const result = runFabr(PROJECT, ["run", 'hi<GO_TAGS="osusergo,netgo">']);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("example.com/hello/cmd/hi with example.com/greet -tags=netgo,osusergo\n");
  });

  withShell("runs a go_program built from its own sources, a module of its own", () => {
    const result = runFabr(PROJECT, ["run", "solo"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("solo with example.com/greet\n");
  });

  it("builds a module with no main package to nothing", () => {
    const result = runFabr(PROJECT, ["build", "example.com/greet"]);
    expect(result.status, result.stderr).to.equal(0);
  });

  withShell("leaves out a main package the build tags exclude", () => {
    const result = runFabr({ ...PROJECT, "hello/tools/hi/main.go": "//go:build tools\n\npackage main\n\nfunc main() {}\n" }, [
      "ls",
      "example.com/hello",
    ]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout.split("\n").filter(Boolean).sort()).to.deep.equal(["cmd/hi", "hello"]);
  });

  it("refuses two main packages that build binaries of one name", () => {
    const result = runFabr({ ...PROJECT, "hello/tools/hi/main.go": "package main\n\nfunc main() {}\n" }, [
      "build",
      "example.com/hello",
    ]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("example.com/hello's main packages cmd/hi and tools/hi both build a binary named hi");
  });

  it("refuses a go_program whose main is no main package", () => {
    const result = runFabr(
      { ...PROJECT, "PROJECT.fabr": PROJECT["PROJECT.fabr"] + "go_program lib { srcs = example.com/greet; }\n" },
      ["build", "lib"]
    );
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("example.com/greet has no main package in the module's root");
  });

  it("reads a go_program built from a module as that module's sources", () => {
    const result = runFabr(PROJECT, ["cat", "hi<BUILD_OPERATION=sources>:go.mod"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.match(/^module example\.com\/hello\n/);
  });

  it("refuses a flag in the deps of a go_program built from a module", () => {
    const result = runFabr(
      {
        ...PROJECT,
        "PROJECT.fabr": PROJECT["PROJECT.fabr"] + "go_program flagged { srcs = example.com/hello; deps = go/panicnil; }\n",
      },
      ["build", "flagged"]
    );
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("flagged's deps hold go/panicnil, which its module's own go.mod decides");
  });

  it("refuses a go_program whose srcs mix a module and sources", () => {
    const result = runFabr(
      {
        ...PROJECT,
        "PROJECT.fabr": PROJECT["PROJECT.fabr"] + "go_program mixed { srcs = example.com/greet ./solo:**/*.go; }\n",
      },
      ["build", "mixed"]
    );
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("mixed's srcs must be one module or the program's own Go sources, not both");
  });

  withShell("takes files a reference selects among a go_program's own sources", () => {
    const result = runFabr(
      {
        ...PROJECT,
        "PROJECT.fabr":
          PROJECT["PROJECT.fabr"] +
          "go_program withdata { srcs = ./solo:**/*.go hi:hi -> data/hi; deps = go1.22 example.com/greet; }\n",
      },
      ["ls", "withdata<BUILD_OPERATION=sources>"]
    );
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout.split("\n").filter(Boolean).sort()).to.deep.equal(["data/hi", "go.mod", "main.go"]);
  });

  it("writes a module's GODEBUG flags into its go.mod's godebug block", () => {
    const result = runFabr(
      {
        ...PROJECT,
        "PROJECT.fabr": PROJECT["PROJECT.fabr"].replace(
          "srcs = greet:**/*.go; deps = go1.22;",
          "srcs = greet:**/*.go; deps = go1.22 go/panicnil go/no-http2client;"
        ),
      },
      ["cat", "example.com/greet<BUILD_OPERATION=sources>:go.mod"]
    );
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("module example.com/greet\n\ngo 1.22\n\ngodebug (\n\thttp2client=0\n\tpanicnil=1\n)\n");
  });

  it("ignores a go.mod, go.sum and go.work among a module's srcs", () => {
    const project = {
      ...PROJECT,
      "PROJECT.fabr": PROJECT["PROJECT.fabr"].replace("srcs = greet:**/*.go;", "srcs = greet:**;"),
      "greet/go.mod": "module example.com/other\n\ngo 1.10\n",
      "greet/go.sum": "example.com/other v1.0.0 h1:AAAA=\n",
      "greet/go.work": "go 1.22\n\nuse .\n",
    };
    const listed = runFabr(project, ["ls", "example.com/greet<BUILD_OPERATION=sources>"]);
    expect(listed.status, listed.stderr).to.equal(0);
    expect(listed.stdout.split("\n").filter(Boolean).sort()).to.deep.equal(["go.mod", "greet.go", "greet_test.go"]);
    const written = runFabr(project, ["cat", "example.com/greet<BUILD_OPERATION=sources>:go.mod"]);
    expect(written.status, written.stderr).to.equal(0);
    expect(written.stdout).to.equal("module example.com/greet\n\ngo 1.22\n");
  });

  it("tests a module with go test", () => {
    const result = runFabr(PROJECT, ["test", "example.com/hello", "example.com/greet"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stderr).to.contain("example.com/hello: 2 tests passed");
    expect(result.stderr).to.contain("example.com/greet: 1 test passed");
  });

  it("tests a module with the build tags GO_TAGS names", () => {
    const project = {
      ...PROJECT,
      "greet/integration_test.go":
        '//go:build integration\n\npackage greet\n\nimport "testing"\n\nfunc TestIntegration(t *testing.T) {}\n',
    };
    const untagged = runFabr(project, ["test", "example.com/greet"]);
    expect(untagged.status, untagged.stderr).to.equal(0);
    expect(untagged.stderr).to.contain("example.com/greet: 1 test passed");
    const tagged = runFabr(project, ["test", "-DGO_TAGS=integration", "example.com/greet"]);
    expect(tagged.status, tagged.stderr).to.equal(0);
    expect(tagged.stderr).to.contain("example.com/greet: 2 tests passed");
  });

  it("tests a module with its tests, test_resources and test_deps, which the module leaves out", () => {
    const project = {
      ...PROJECT,
      "PROJECT.fabr":
        PROJECT["PROJECT.fabr"].replace(
          "srcs = greet:**/*.go; deps = go1.22;",
          "srcs = greet:**; deps = go1.22; tests = greet:**/*_test.go; " +
            "test_resources = greet:testdata/**; test_deps = example.com/check;"
        ) + "go_module example.com/check { srcs = check:**/*.go; deps = go1.22; }\n",
      "greet/greet_test.go":
        'package greet\n\nimport "testing"\n\n// needs testdata/in.txt\n// needs example.com/check\n\nfunc TestHello(t *testing.T) {}\n',
      "greet/testdata/in.txt": "input\n",
      "check/check.go": "package check\n",
    };
    const tested = runFabr(project, ["test", "example.com/greet"]);
    expect(tested.status, tested.stderr).to.equal(0);
    expect(tested.stderr).to.contain("example.com/greet: 1 test passed");
    const listed = runFabr(project, ["ls", "example.com/greet<BUILD_OPERATION=sources>"]);
    expect(listed.status, listed.stderr).to.equal(0);
    expect(listed.stdout.split("\n").filter(Boolean).sort()).to.deep.equal(["go.mod", "greet.go"]);
    const written = runFabr(project, ["cat", "example.com/greet<BUILD_OPERATION=sources>:go.mod"]);
    expect(written.status, written.stderr).to.equal(0);
    expect(written.stdout).to.equal("module example.com/greet\n\ngo 1.22\n");
  });

  it("reports a failing test as the target's failure", () => {
    const result = runFabr(
      { ...PROJECT, "greet/greet_test.go": 'package greet\n\nimport "testing"\n\nfunc TestFails(t *testing.T) {}\n' },
      ["test", "example.com/greet"]
    );
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("TestFails");
  });
});

/**
 * A module proxy serving the files under its directory, run as a process of
 * its own so that it answers while the test waits on fabr. It prints the port
 * it listens on, and exits when its stdin closes.
 */
const PROXY_SCRIPT =
  'const http = require("http"), fs = require("fs"), path = require("path");' +
  "const root = process.argv[1];" +
  "const server = http.createServer((req, res) => {" +
  "  const file = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));" +
  "  if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }" +
  "  res.writeHead(200); res.end(fs.readFileSync(file));" +
  "});" +
  'server.listen(0, "127.0.0.1", () => process.stdout.write(server.address().port + "\\n"));' +
  'process.stdin.on("end", () => process.exit(0));' +
  "process.stdin.resume();";

/** @return a zip holding `files`, stored uncompressed, as a module proxy serves a module's `.zip`. */
function zipOf(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const nameBytes = Buffer.from(name);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

describe("e2e: Go modules from a private module proxy", () => {
  const LIB_GO_MOD = "module example.com/lib\n\ngo 1.22\n";
  const TOOL_GO_MOD = "module example.com/tool\n\ngo 1.22\n\nrequire example.com/lib v1.0.0\n";
  const FORK_GO_MOD = "module example.com/fork\n\ngo 1.22\n";
  const LIB_GO = 'package lib\n\nfunc Name() string { return "lib" }\n';
  let root: string;
  let proxy: ReturnType<typeof spawn>;
  let url: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-e2e-goproxy-"));
    const versions = path.join(root, "example.com", "lib", "@v");
    fs.mkdirSync(versions, { recursive: true });
    fs.writeFileSync(path.join(versions, "list"), "v1.0.0\n");
    fs.writeFileSync(path.join(versions, "v1.0.0.mod"), LIB_GO_MOD);
    fs.writeFileSync(
      path.join(versions, "v1.0.0.zip"),
      zipOf({ "example.com/lib@v1.0.0/go.mod": LIB_GO_MOD, "example.com/lib@v1.0.0/lib.go": LIB_GO })
    );
    /* A fork of example.com/lib, published under a path of its own. */
    const fork = path.join(root, "example.com", "fork", "@v");
    fs.mkdirSync(fork, { recursive: true });
    fs.writeFileSync(path.join(fork, "list"), "v1.0.0\n");
    fs.writeFileSync(path.join(fork, "v1.0.0.mod"), FORK_GO_MOD);
    fs.writeFileSync(
      path.join(fork, "v1.0.0.zip"),
      zipOf({ "example.com/fork@v1.0.0/go.mod": FORK_GO_MOD, "example.com/fork@v1.0.0/lib.go": LIB_GO })
    );
    /* A module with a command, requiring example.com/lib. */
    const tool = path.join(root, "example.com", "tool", "@v");
    fs.mkdirSync(tool, { recursive: true });
    fs.writeFileSync(path.join(tool, "list"), "v1.0.0\n");
    fs.writeFileSync(path.join(tool, "v1.0.0.mod"), TOOL_GO_MOD);
    fs.writeFileSync(
      path.join(tool, "v1.0.0.zip"),
      zipOf({
        "example.com/tool@v1.0.0/go.mod": TOOL_GO_MOD,
        "example.com/tool@v1.0.0/main.go": 'package main\n\nimport _ "example.com/lib"\n\nfunc main() {}\n',
      })
    );
    proxy = spawn(process.execPath, ["-e", PROXY_SCRIPT, fs.realpathSync(root)], { stdio: ["pipe", "pipe", "ignore"] });
    const port = await new Promise<string>((resolve, reject) => {
      proxy.stdout!.once("data", (chunk: Buffer) => resolve(chunk.toString().trim()));
      proxy.once("exit", code => reject(new Error(`the module proxy exited (${code})`)));
    });
    url = `http://127.0.0.1:${port}`;
  });

  afterAll(() => {
    proxy?.stdin?.end();
    removeTree(root);
  });

  /** @return the project requiring `example.com/lib` from the proxy, declared with no checksum database. */
  const project = (): Record<string, string> => ({
    ...STUB_GO,
    "PROJECT.fabr":
      STUB_GO_CONFIG +
      `go_repository @corp { url = "${url}"; }\n` +
      "go_module example.com/hello { srcs = **/*.go; deps = go1.22 @corp:example.com/lib:v1.0.0; }\n",
    "main.go": 'package main\n\nimport "example.com/lib"\n\nfunc main() { println(lib.Name()) }\n',
  });

  it("reads a module's files from the proxy's zip, unchecked", () => {
    const result = runFabr(project(), ["cat", "@corp:example.com/lib:v1.0.0<BUILD_OPERATION=sources>:lib.go"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal(LIB_GO);
  });

  /** @return the project requiring the fork in place of `example.com/lib`, as `replace` would. */
  const forked = (): Record<string, string> => ({
    ...project(),
    "PROJECT.fabr": project()["PROJECT.fabr"].replace(
      "@corp:example.com/lib:v1.0.0",
      "@corp:example.com/fork:v1.0.0 -> example.com/lib!"
    ),
  });

  it("requires a renamed module under its new path, replaced by the module it names", () => {
    const result = runFabr(forked(), ["cat", "example.com/hello<BUILD_OPERATION=sources>:go.mod"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal(
      "module example.com/hello\n\ngo 1.22\n\nrequire (\n\texample.com/lib v1.0.0\n)\n\nreplace (\n\texample.com/lib => example.com/fork v1.0.0\n)\n"
    );
  });

  withShell("builds a module with a renamed module vendored under its new path", () => {
    const result = runFabr(forked(), ["run", "example.com/hello:hello"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("example.com/hello with example.com/lib\n");
  });

  withShell("runs a catalog member's command, built as its version builds", () => {
    const result = runFabr(
      {
        ...project(),
        "PROJECT.fabr": project()["PROJECT.fabr"] + "catalog @cat { deps = @corp:example.com/tool:v1.0.0; }\n",
      },
      ["run", "@cat:example.com/tool"]
    );
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("example.com/tool with example.com/lib\n");
  });

  withShell("builds a module with a module from the proxy vendored", () => {
    const result = runFabr(project(), ["run", "example.com/hello:hello"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("example.com/hello with example.com/lib\n");
  });
});
