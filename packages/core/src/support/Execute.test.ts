/*
 * Copyright (c) 2022 Nathan Keynes <nkeynes@deadcoderemoval.net>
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
 *
 * You should have received a copy of the GNU General Public License along with
 * Fabr. If not, see <https://www.gnu.org/licenses/>.
 */

import { expect } from "chai";
import { SecureString } from "../core/SecureString";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PassThrough, Readable, Transform } from "stream";
import { Computable } from "../core/Computable";
import { CommandFailedError, FabrError } from "../core/Errors";
import { FileSet, IFile } from "../core/FileSet";
import { MemoryFile } from "../core/MemoryFS";
import { TaskState } from "./Tasks";
import {
  activityCounter,
  executeInternalCapture,
  execute,
  executeInteractive,
  executePipeline,
  findExecutable,
  IOutputHandle,
  lineSplitter,
  SILENT_REPORT,
  variableEntry,
} from "./Execute";
import { Semaphore } from "./Semaphore";

const NODE = process.execPath;
const MISSING = "/nonexistent/fabr-definitely-not-here";
const CWD = process.cwd();
/* Wide enough that no test here ever queues: these tests exercise the process
 * mechanics, not the funnel. */
const LIMIT = new Semaphore(16);

/** An in-memory stand-in for BuildCache.getTemporaryWriteStream: collect the
 * piped bytes and finalize to a MemoryFile, so the pipeline tests exercise the
 * wiring without a real content store. */
function memoryOutput(): IOutputHandle {
  const chunks: Buffer[] = [];
  const stream = new PassThrough();
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  return {
    stream,
    finalize: (): Computable<IFile> =>
      Computable.from<IFile>(resolve => {
        stream.on("end", () => resolve(new MemoryFile(Buffer.concat(chunks))));
        stream.end();
      }),
    discard: (): Computable<void> => {
      stream.destroy();
      return Computable.resolve(undefined);
    },
  };
}

/** Wait for `computable` to settle. */
function toPromise<T>(computable: Computable<T>): Promise<T> {
  return new Promise((resolve, reject) => computable.then(resolve, reject));
}

function runPipeline(stages: Parameters<typeof executePipeline>[2], stdin?: Uint8Array): Promise<FileSet> {
  return new Promise((resolve, reject) =>
    executePipeline(LIMIT, undefined, stages, CWD, memoryOutput, stdin, SILENT_REPORT).then(resolve, reject)
  );
}

/** The text of a captured file in the pipeline result. */
function captured(files: FileSet, name: string): Promise<string> {
  return new Promise((resolve, reject) =>
    files.get(name).then(file => (file ? file.readString().then(resolve, reject) : reject(new Error(`no capture '${name}'`))), reject)
  );
}

/* Record *every* settlement, not just the first. A spawn failure fires 'error'
 * then 'close', so a node that re-settles shows up here
 * as two outcomes — and, for executeInteractive, the second one flipping a
 * rejection into a resolve. The grace window is armed only once the first
 * settlement lands (re-armed on each further one), so a slow spawn under load
 * doesn't race a fixed deadline — we wait for the process, then briefly for a
 * spurious second settle. */
function collectSettlements<T>(c: Computable<T>, graceMs = 150): Promise<Array<{ ok: boolean; value?: T; err?: Error }>> {
  return new Promise(resolve => {
    const outcomes: Array<{ ok: boolean; value?: T; err?: Error }> = [];
    let timer: NodeJS.Timeout | undefined;
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => resolve(outcomes), graceMs);
    };
    c.then(
      value => {
        outcomes.push({ ok: true, value });
        arm();
      },
      err => {
        outcomes.push({ ok: false, err });
        arm();
      }
    );
  });
}

describe("findExecutable", () => {
  it("finds a name with a path separator relative to the directory it will run in", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-find-exec-"));
    try {
      fs.mkdirSync(path.join(dir, "bin"));
      fs.writeFileSync(path.join(dir, "bin", "tool"), "#!/bin/sh\n", { mode: 0o755 });
      expect(findExecutable("bin/tool", dir)).to.equal(path.join(dir, "bin", "tool"));
      expect(() => findExecutable("bin/tool", os.tmpdir())).to.throw(/is not an executable file/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds a name with no extension as its .exe on Windows only", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-find-exec-"));
    try {
      fs.mkdirSync(path.join(dir, "bin"));
      fs.writeFileSync(path.join(dir, "bin", "javac.exe"), "MZ", { mode: 0o755 });
      expect(findExecutable("bin/javac", dir, "win32")).to.equal(path.join(dir, "bin", "javac.exe"));
      expect(findExecutable("bin/javac.exe", dir, "win32")).to.equal(path.join(dir, "bin", "javac.exe"));
      expect(() => findExecutable("bin/javac", dir, "linux")).to.throw(/is not an executable file/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("variableEntry", () => {
  it("splits a variable at its first '='", () => {
    const plain = ([name, value]: [string, SecureString]): [string, string] => [name, value.toUnmaskedString()];
    expect(plain(variableEntry("A=b=c"))).to.deep.equal(["A", "b=c"]);
    expect(plain(variableEntry("EMPTY="))).to.deep.equal(["EMPTY", ""]);
  });

  it("refuses an entry with no '=', naming it", () => {
    expect(() => variableEntry("JUSTANAME")).to.throw(FabrError, "'JUSTANAME'");
  });
});

describe("lineSplitter", () => {
  /** Feed `chunks` through a splitter and collect the lines it emits. */
  function split(chunks: string[], flush = true): string[] {
    const lines: string[] = [];
    const splitter = lineSplitter((text: string) => lines.push(text));
    chunks.forEach(chunk => splitter.push(Buffer.from(chunk)));
    if (flush) {
      splitter.flush();
    }
    return lines;
  }

  it("emits complete lines and holds a partial one until its newline arrives", () => {
    /* Chunk boundaries fall wherever the OS put them — the split must follow the
     * bytes, not the arrivals. */
    expect(split(["one\ntw", "o\nthree\n"])).to.deep.equal(["one", "two", "three"]);
  });

  it("holds an unterminated tail back until flush", () => {
    expect(split(["done"], false)).to.deep.equal([]);
    expect(split(["done"])).to.deep.equal(["done"]);
  });

  it("normalizes \\r\\n and treats a bare \\r as a line ending", () => {
    /* A tool repainting one line in place emits no newline at all; without this
     * its bytes would hold the rest of the output hostage until the stream ends. */
    expect(split(["a\r\nb\rc\n"])).to.deep.equal(["a", "b", "c"]);
  });

  it("does not manufacture a blank line when \\r\\n is split across chunks", () => {
    /* A chunk-final \r may be half of a \r\n the OS split; splitting it eagerly
     * would read the pair as two line endings. */
    expect(split(["a\r", "\nb\n"])).to.deep.equal(["a", "b"]);
  });

  it("ends a line at a held \\r once the next chunk shows no \\n follows", () => {
    expect(split(["a\r", "b\n"])).to.deep.equal(["a", "b"]);
  });

  it("treats a trailing \\r at flush as the line's ending, not its content", () => {
    expect(split(["a\r"])).to.deep.equal(["a"]);
  });

  it("decodes a multi-byte UTF-8 sequence split across chunks", () => {
    /* Pipe reads fall on byte boundaries, not character ones: a per-chunk
     * decode turns the halves of one character into two U+FFFDs. */
    const bytes = Buffer.from("héllo\n", "utf8");
    const lines: string[] = [];
    const splitter = lineSplitter((text: string) => lines.push(text));
    splitter.push(bytes.subarray(0, 2)); /* cuts é's two bytes in half */
    splitter.push(bytes.subarray(2));
    splitter.flush();
    expect(lines).to.deep.equal(["héllo"]);
  });

  it("emits an empty line for a blank line rather than dropping it", () => {
    expect(split(["a\n\nb\n"])).to.deep.equal(["a", "", "b"]);
  });
});

describe("activityCounter", () => {
  function record(): { states: TaskState[]; phase: ReturnType<typeof activityCounter> } {
    const states: TaskState[] = [];
    return { states, phase: activityCounter(state => states.push(state)) };
  }

  it("reports waiting only while everything the work wants is queued", () => {
    const { states, phase } = record();
    phase("queued");
    expect(states).to.deep.equal(["waiting"]);
    phase("started");
    expect(states).to.deep.equal(["waiting", "running"]);
    phase("finished");
    /* Nothing queued and nothing running is still "running" — the moment
     * between admissions is not a state anybody is waiting to hear about. */
    expect(states).to.deep.equal(["waiting", "running"]);
  });

  it("keeps a fan-out's state held by the executions still in flight", () => {
    const { states, phase } = record();
    phase("queued");
    phase("queued");
    phase("started");
    /* The first execution finishing must not clear the state the queued one
     * still holds: with one admitted piece gone and one still waiting for a
     * slot, the work is back to waiting. */
    phase("finished");
    expect(states).to.deep.equal(["waiting", "running", "waiting"]);
  });
});

describe("execute", () => {
  it("streams output to a sink, line by line, when given one", async () => {
    const lines: string[] = [];
    const script = "process.stdout.write('out one\\nout two\\n'); console.error('err'); process.exit(0)";
    const outcomes = await collectSettlements(
      execute(
        LIMIT,
        undefined,
        NODE,
        ["-e", script],
        process.cwd(),
        {},
        { ...SILENT_REPORT, output: { line: (text: string) => lines.push(text) } }
      )
    );
    expect(outcomes).to.deep.equal([{ ok: true, value: undefined }]);
    /* Both streams reach the one sink (fabr's output is stderr either way). */
    expect(lines.sort()).to.deep.equal(["err", "out one", "out two"]);
  });

  /* The child prints text that does NOT appear in its own command line, so
   * "was the output included in the error?" can be asked of the message. */
  const REASON_SCRIPT = "console.error('x'.repeat(9)); process.exit(2)";
  const REASON = "xxxxxxxxx";

  it("reports a streamed failure's output in its message too, between the command and the outcome", async () => {
    const lines: string[] = [];
    const outcomes = await collectSettlements(
      execute(
        LIMIT,
        undefined,
        NODE,
        ["-e", REASON_SCRIPT],
        process.cwd(),
        {},
        { ...SILENT_REPORT, output: { line: (text: string) => lines.push(text) } }
      )
    );
    expect(lines).to.deep.equal([REASON]);
    expect(outcomes[0].err?.message).to.match(new RegExp(`^\\$ .*\n${REASON}\nexited with error code 2$`));
    expect((outcomes[0].err as CommandFailedError).output).to.deep.equal([{ stream: "err", text: REASON }]);
  });

  it("keeps each stream's lines its own, never splicing a partial line onto the other's", async () => {
    const lines: Array<[string, string]> = [];
    /* stdout leaves a line unfinished, stderr writes a whole one, stdout then
     * finishes its own. Through a shared splitter these spliced into
     * "Compiling: 41%src/a.ts: error TS2322" plus a stray " done". */
    const script =
      "process.stdout.write('Compiling: 41%');" +
      "setTimeout(() => { process.stderr.write('src/a.ts: error TS2322\\n'); process.stdout.write(' done\\n'); }, 60)";
    await collectSettlements(
      execute(
        LIMIT,
        undefined,
        NODE,
        ["-e", script],
        process.cwd(),
        {},
        {
          ...SILENT_REPORT,
          output: { line: (text: string, stream: string) => lines.push([stream, text]) },
        }
      )
    );
    expect(lines).to.deep.equal([
      ["err", "src/a.ts: error TS2322"],
      ["out", "Compiling: 41% done"],
    ]);
  });

  it("captures output into the failure message when there is no sink", async () => {
    const outcomes = await collectSettlements(
      execute(LIMIT, undefined, NODE, ["-e", REASON_SCRIPT], process.cwd(), {}, SILENT_REPORT)
    );
    expect(outcomes[0].err?.message).to.include(REASON);
  });

  it("delivers a tool's unterminated last line", async () => {
    const lines: string[] = [];
    await collectSettlements(
      execute(
        LIMIT,
        undefined,
        NODE,
        ["-e", "process.stderr.write('no newline here')"],
        process.cwd(),
        {},
        {
          ...SILENT_REPORT,
          output: { line: (text: string) => lines.push(text) },
        }
      )
    );
    expect(lines).to.deep.equal(["no newline here"]);
  });

  it("resolves on a zero exit", async () => {
    const outcomes = await collectSettlements(
      execute(LIMIT, undefined, NODE, ["-e", "process.exit(0)"], process.cwd(), {}, SILENT_REPORT)
    );
    expect(outcomes).to.deep.equal([{ ok: true, value: undefined }]);
  });

  it("rejects on a non-zero exit, reporting the code", async () => {
    const outcomes = await collectSettlements(
      execute(LIMIT, undefined, NODE, ["-e", "process.exit(3)"], process.cwd(), {}, SILENT_REPORT)
    );
    expect(outcomes).to.have.length(1);
    expect(outcomes[0].ok).to.equal(false);
    expect(outcomes[0].err?.message).to.include("exited with error code 3");
  });

  it("reports a spawn failure exactly once, with the exec error (not a bogus exit code)", async () => {
    /* Node fires 'error' (ENOENT) then 'close' (code -2); the informative error
     * must win and the 'close' must not settle a second time. */
    const outcomes = await collectSettlements(execute(LIMIT, undefined, MISSING, [], process.cwd(), {}, SILENT_REPORT));
    expect(outcomes).to.have.length(1);
    expect(outcomes[0].ok).to.equal(false);
    expect(outcomes[0].err?.message).to.include("unable to execute");
    expect(outcomes[0].err?.message).to.not.include("exited with error code");
  });

  it("gives a stdin-reading tool EOF instead of hanging", async () => {
    /* `readFileSync(0)` reads stdin to EOF; with stdin from /dev/null it returns
     * empty at once. Were stdin the default open pipe the parent holds, it would
     * block forever — so bound the wait and fail loudly on a hang. */
    const settled = collectSettlements(
      execute(LIMIT, undefined, NODE, ["-e", "require('fs').readFileSync(0); process.exit(0)"], process.cwd(), {}, SILENT_REPORT)
    );
    const outcomes = await Promise.race([
      settled,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("execute hung reading stdin")), 20000)),
    ]);
    expect(outcomes).to.deep.equal([{ ok: true, value: undefined }]);
  });

  it("sweeps a step's leaked background process when the step exits", async () => {
    /* A step that spawns a long-lived child and exits without cleaning it up —
     * ill-behaved tooling fabr must not rely on. The step runs in its own
     * process group; on the step's exit the group is swept, so the straggler
     * dies instead of surviving as an orphan (and, had it inherited the step's
     * output pipes, hanging the build's stream-close wait). */
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-exec-sweep-"));
    try {
      const pidFile = path.join(dir, "pid.txt");
      const script =
        'const { spawn } = require("child_process");' +
        'const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });' +
        'require("fs").writeFileSync(process.argv[1], String(c.pid));' +
        "c.unref();"; /* unref so the step's own process exits at once */
      const outcomes = await collectSettlements(execute(LIMIT, undefined, NODE, ["-e", script, pidFile], dir, {}, SILENT_REPORT));
      expect(outcomes).to.deep.equal([{ ok: true, value: undefined }]);
      expect(await processGone(Number(fs.readFileSync(pidFile, "utf8")), 15000)).to.equal(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Poll until `pid` no longer exists (true) or `timeoutMs` elapses (false). */
async function processGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    if (Date.now() > deadline) {
      return false;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

describe("executePipeline", () => {
  it("wires stdout->stdin between stages and captures the final stdout", async () => {
    const files = await runPipeline([
      { argv: [NODE, "-e", "process.stdout.write('hello')"] },
      {
        argv: [
          NODE,
          "-e",
          "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>process.stdout.write(d.toUpperCase()))",
        ],
        stdout: "out",
      },
    ]);
    expect(await captured(files, "out")).to.equal("HELLO");
  });

  it("feeds the head stage stdin and merges stdout+stderr for '&>'", async () => {
    const files = await runPipeline(
      [
        {
          argv: [
            NODE,
            "-e",
            "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{process.stdout.write('O'+d);process.stderr.write('E')})",
          ],
          stdout: "log",
          mergedTo: "out" as const,
        },
      ],
      Buffer.from("x")
    );
    const log = await captured(files, "log");
    expect(log).to.contain("Ox");
    expect(log).to.contain("E");
  });

  it("sends stdout into stderr's capture for the '1>&2' dup", async () => {
    /* The mirror of `&>`: the survivor is stderr, so the single capture is named
     * by `2>` and stdout joins it. */
    const files = await runPipeline([
      {
        argv: [NODE, "-e", "process.stdout.write('O');process.stderr.write('E')"],
        stderr: "log",
        mergedTo: "err" as const,
      },
    ]);
    const log = await captured(files, "log");
    expect(log).to.contain("O");
    expect(log).to.contain("E");
  });

  it("labels dup'd stderr as stdout when neither stream is captured", async () => {
    /* With no capture the merge is only observable in the labelling: under
     * `2>&1` these bytes ARE stdout, so a sink must not file them as diagnostics. */
    const labelled: Array<[string, string]> = [];
    await new Promise((resolve, reject) =>
      executePipeline(
        LIMIT,
        undefined,
        [{ argv: [NODE, "-e", "process.stderr.write('E\\n')"], mergedTo: "out" as const }],
        CWD,
        memoryOutput,
        undefined,
        { ...SILENT_REPORT, output: { line: (text: string, stream: string) => labelled.push([stream, text]) } }
      ).then(resolve, reject)
    );
    expect(labelled).to.deep.equal([["out", "E"]]);
  });

  it("hands both streams of a mid-pipeline '2>&1' to the pipe, not the sink", async () => {
    /* Shell semantics: `a 2>&1 | b` points a's stderr at the PIPE, so b reads
     * both streams and the sink sees nothing of a's directly — only what b in
     * turn writes. b sorts, because two piped streams interleave at chunk
     * granularity. */
    const labelled: Array<[string, string]> = [];
    await new Promise((resolve, reject) =>
      executePipeline(
        LIMIT,
        undefined,
        [
          { argv: [NODE, "-e", "process.stdout.write('OUT\\n');process.stderr.write('ERR\\n')"], mergedTo: "out" as const },
          {
            argv: [
              NODE,
              "-e",
              "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>process.stdout.write(d.split('\\n').filter(Boolean).sort().join('\\n')+'\\n'))",
            ],
          },
        ],
        CWD,
        memoryOutput,
        undefined,
        { ...SILENT_REPORT, output: { line: (text: string, stream: string) => labelled.push([stream, text]) } }
      ).then(resolve, reject)
    );
    expect(labelled).to.deep.equal([
      ["out", "ERR"],
      ["out", "OUT"],
    ]);
  });

  it("gives the next stage EOF under '1>&2', routing stdout to the diagnostic stream", async () => {
    /* The mirror: `a 1>&2 | b` sends a's stdout away from the pipe, so b reads
     * nothing, and both of a's streams reach the sink as diagnostics. */
    const labelled: Array<[string, string]> = [];
    await new Promise((resolve, reject) =>
      executePipeline(
        LIMIT,
        undefined,
        [
          { argv: [NODE, "-e", "process.stdout.write('OUT\\n');process.stderr.write('ERR\\n')"], mergedTo: "err" as const },
          {
            argv: [
              NODE,
              "-e",
              "let n=0;process.stdin.on('data',c=>n+=c.length);process.stdin.on('end',()=>process.stdout.write('got '+n+'\\n'))",
            ],
          },
        ],
        CWD,
        memoryOutput,
        undefined,
        { ...SILENT_REPORT, output: { line: (text: string, stream: string) => labelled.push([stream, text]) } }
      ).then(resolve, reject)
    );
    expect(labelled).to.have.length(3);
    expect(labelled).to.have.deep.members([
      ["err", "OUT"],
      ["err", "ERR"],
      ["out", "got 0"],
    ]);
  });

  it("buffers dup'd stdout for the failure report when '1>&2' has no sink", async () => {
    /* The user dup'd stdout to the diagnostic stream because it IS diagnostic;
     * on failure it must appear in the report like an un-dup'd stderr would. */
    const outcomes = await collectSettlements(
      executePipeline(
        LIMIT,
        undefined,
        [{ argv: [NODE, "-e", "process.stdout.write('DIAG-ON-STDOUT\\n');process.exit(3)"], mergedTo: "err" as const }],
        CWD,
        memoryOutput,
        undefined,
        SILENT_REPORT
      )
    );
    expect(outcomes).to.have.length(1);
    expect(outcomes[0].ok).to.equal(false);
    expect(outcomes[0].err?.message).to.include("DIAG-ON-STDOUT");
    expect(outcomes[0].err?.message).to.include("exited with error code 3");
  });

  it("fails (rather than hanging) when a capture cannot be written while its stage still has output", async () => {
    /* More output than a pipe holds, so the stage blocks unless it is ended. */
    const failingOutput = (): IOutputHandle => {
      const handle = memoryOutput();
      const stream = new Transform({
        transform(_chunk, _encoding, done): void {
          done(new Error("no space left on device"));
        },
      });
      stream.on("error", () => undefined);
      return { ...handle, stream };
    };
    const outcomes = await collectSettlements(
      executePipeline(
        LIMIT,
        undefined,
        [{ argv: [NODE, "-e", "process.stdout.write('x'.repeat(1 << 20))"], stdout: "out" }],
        CWD,
        failingOutput,
        undefined,
        SILENT_REPORT
      )
    );
    expect(outcomes).to.have.length(1);
    expect(outcomes[0].err?.message).to.equal("no space left on device");
  });

  it("reports a failed stage's shown output in its message, with or without a sink", async () => {
    const stage = { argv: [NODE, "-e", "console.log('STAGE-OUT');console.error('STAGE-ERR');process.exit(3)"] };
    for (const output of [undefined, { line: () => undefined }]) {
      const outcomes = await collectSettlements(
        executePipeline(LIMIT, undefined, [stage], CWD, memoryOutput, undefined, { ...SILENT_REPORT, output })
      );
      expect(outcomes[0].err?.message).to.include("STAGE-OUT").and.include("STAGE-ERR").and.include("exited with error code 3");
    }
  });

  it("fails on the first non-zero stage (pipefail), settling exactly once", async () => {
    const outcomes = await collectSettlements(
      executePipeline(LIMIT, undefined, [{ argv: [NODE, "-e", "process.exit(4)"] }], CWD, memoryOutput, undefined, SILENT_REPORT)
    );
    expect(outcomes).to.have.length(1);
    expect(outcomes[0].ok).to.equal(false);
    expect(outcomes[0].err?.message).to.include("exited with error code 4");
  });

  it("writes the last stage's stdout to a file in its directory, neither captured nor shown", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-pipeline-file-"));
    try {
      const shown: string[] = [];
      const files = await toPromise(
        executePipeline(
          LIMIT,
          undefined,
          [{ argv: [NODE, "-e", "process.stdout.write('to the file')"], stdoutFile: "out.bin" }],
          dir,
          memoryOutput,
          undefined,
          { ...SILENT_REPORT, output: { line: (_stream, text) => shown.push(text) } }
        )
      );
      expect(fs.readFileSync(path.join(dir, "out.bin"), "utf8")).to.equal("to the file");
      expect([...files]).to.deep.equal([]);
      expect(shown).to.deep.equal([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("makes a stdin stream only once the pipeline holds its slot, and fails where the stream does", async () => {
    const one = new Semaphore(1);
    let made = false;
    let release: () => void = () => undefined;
    void one.run(() => Computable.from<void>(resolve => (release = resolve)));
    const fed = executePipeline(
      one,
      undefined,
      [{ argv: [NODE, "-e", "process.stdin.pipe(process.stdout)"], stdout: "out" }],
      CWD,
      memoryOutput,
      () => {
        made = true;
        return Readable.from([Buffer.from("streamed")]);
      },
      SILENT_REPORT
    );
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(made, "not made while the slot is taken").to.equal(false);
    release();
    expect(await captured(await toPromise(fed), "out")).to.equal("streamed");
    const failing = await collectSettlements(
      executePipeline(
        LIMIT,
        undefined,
        [{ argv: [NODE, "-e", "process.stdin.resume()"] }],
        CWD,
        memoryOutput,
        () =>
          new Readable({
            read() {
              this.destroy(new Error("unreadable layout"));
            },
          }),
        SILENT_REPORT
      )
    );
    expect(failing[0].err?.message).to.equal("unreadable layout");
  });

  it("does not hang or double-settle when a downstream stage exits before draining (SIGPIPE)", async () => {
    /* The producer writes 4 MB; the consumer exits immediately without reading.
     * Without the broken-pipe propagation the producer blocks forever on a pipe
     * nobody drains (hang), and without the stream 'error' handlers the EPIPE
     * crashes the process. Assert it settles once, within a bound. */
    const settled = collectSettlements(
      executePipeline(
        LIMIT,
        undefined,
        [
          { argv: [NODE, "-e", "process.stdout.write(Buffer.alloc(4*1024*1024, 65))"] },
          { argv: [NODE, "-e", "process.exit(0)"], stdout: "out" },
        ],
        CWD,
        memoryOutput,
        undefined,
        SILENT_REPORT
      )
    );
    const outcomes = await Promise.race([
      settled,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("pipeline hung on early downstream exit")), 20000)),
    ]);
    expect(outcomes).to.have.length(1);
  });

  it("reports a stage spawn failure once, with the exec error", async () => {
    const outcomes = await collectSettlements(
      executePipeline(LIMIT, undefined, [{ argv: [MISSING] }], CWD, memoryOutput, undefined, SILENT_REPORT)
    );
    expect(outcomes).to.have.length(1);
    expect(outcomes[0].ok).to.equal(false);
    expect(outcomes[0].err?.message).to.include("unable to execute");
  });

  it("sweeps a failing stage's leaked child (pipefail leaves no orphans)", async () => {
    /* The genrule shape of the same guarantee: a stage that spawned a long-lived
     * child and then failed must not leave that child behind — each stage is a
     * group leader and its group is swept when it exits, whichever way. */
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-pipe-sweep-"));
    try {
      const pidFile = path.join(dir, "pid.txt");
      const script =
        'const { spawn } = require("child_process");' +
        'const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });' +
        'require("fs").writeFileSync(process.argv[1], String(c.pid));' +
        "c.unref();" +
        "process.exit(1);";
      const outcomes = await collectSettlements(
        executePipeline(LIMIT, undefined, [{ argv: [NODE, "-e", script, pidFile] }], dir, memoryOutput, undefined, SILENT_REPORT)
      );
      expect(outcomes).to.have.length(1);
      expect(outcomes[0].ok).to.equal(false);
      expect(await processGone(Number(fs.readFileSync(pidFile, "utf8")), 15000)).to.equal(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("executeInternalCapture", () => {
  it("feeds a program its input and returns what it wrote and how it exited, failing or not", async () => {
    const script =
      "process.stdin.on('data', d => { process.stdout.write(String(d).toUpperCase()); process.stderr.write('note'); process.exit(3); })";
    const result = await new Promise((resolve, reject) =>
      executeInternalCapture(new Semaphore(1), process.execPath, ["-e", script], "server", {}).then(resolve, reject)
    );
    expect(result).to.deep.equal({ status: 3, stdout: "SERVER", stderr: "note" });
  });

  it("rejects where the program cannot be started", async () => {
    const failure = await new Promise((resolve, reject) =>
      executeInternalCapture(new Semaphore(1), "/nonexistent/program", [], "", {}).then(resolve, reject)
    ).catch((err: Error) => err);
    expect((failure as Error).message).to.match(/unable to execute/);
  });
});

describe("executeInteractive", () => {
  it("resolves the exit code as data", async () => {
    const outcomes = await collectSettlements(executeInteractive(NODE, ["-e", "process.exit(3)"]));
    expect(outcomes).to.deep.equal([{ ok: true, value: 3 }]);
  });

  it("rejects a spawn failure and never flips to success on the trailing 'close'", async () => {
    const outcomes = await collectSettlements(executeInteractive(MISSING, []));
    expect(outcomes).to.have.length(1);
    expect(outcomes[0].ok).to.equal(false);
    expect(outcomes[0].err?.message).to.include("unable to execute");
  });
});
