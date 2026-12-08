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
 *
 * You should have received a copy of the GNU General Public License along with
 * Fabr. If not, see <https://www.gnu.org/licenses/>.
 */

import { expect } from "chai";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { Computable } from "../core/Computable";
import { listenForSlots, SlotServer } from "./SlotServer";
import { SlotServerClient } from "./SlotServerClient";

/** A unit of work the test ends, recording when it started. */
class Job {
  public started = false;
  public failed?: Error;
  private settle?: () => void;

  public readonly run = (): Computable<void> => {
    this.started = true;
    return Computable.from<void>(resolve => (this.settle = () => resolve()));
  };

  public finish(): void {
    this.settle!();
  }
}

/** A slot server listening on a socket in a fresh directory, which the test can stop as a crash would. */
class TestServer {
  public readonly server: SlotServer;
  private readonly listener: net.Server;
  private readonly streams = new Set<net.Socket>();

  constructor(
    public readonly socket: string,
    capacity: number
  ) {
    this.server = new SlotServer(capacity);
    this.listener = net.createServer(stream => {
      this.streams.add(stream);
      stream.on("close", () => this.streams.delete(stream));
      this.server.attach(stream);
    });
    this.listener.listen(socket);
  }

  /** Stop listening and drop every connection, as a crash does. */
  public crash(): Promise<void> {
    this.streams.forEach(stream => stream.destroy());
    return new Promise(resolve => this.listener.close(() => resolve()));
  }
}

/** The directories {@link socketPath} made, removed after each test. */
const dirs: string[] = [];

/** A socket path in a fresh directory (in `/tmp`, whose paths are short enough for a socket). */
function socketPath(): string {
  const dir = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "fabr-slots-test-"));
  dirs.push(dir);
  return process.platform === "win32" ? `\\\\.\\pipe\\fabr-slots-test-${path.basename(dir)}` : path.join(dir, "slots.sock");
}

/** Wait until `condition` holds, for at most five seconds. */
async function eventually(condition: () => boolean): Promise<void> {
  for (let waited = 0; !condition() && waited < 5000; waited += 10) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

/** A client speaking the protocol by hand: requests sent, and which have been answered. */
async function rawClient(socket: string): Promise<{
  request(id: number, method: string, params?: object): void;
  answered(id: number): boolean;
  close(): void;
}> {
  const stream = net.connect(socket);
  await new Promise(resolve => stream.once("connect", resolve));
  const answered = new Set<number>();
  let buffered = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffered += chunk;
    for (let match = /^Content-Length: (\d+)\r\n\r\n/.exec(buffered); match; match = /^Content-Length: (\d+)\r\n\r\n/.exec(buffered)) {
      const end = match[0].length + Number(match[1]);
      if (buffered.length < end) {
        return;
      }
      answered.add(JSON.parse(buffered.slice(match[0].length, end)).id);
      buffered = buffered.slice(end);
    }
  });
  return {
    request: (id, method, params) => {
      const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
      stream.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    },
    answered: id => answered.has(id),
    close: () => stream.destroy(),
  };
}

function jobs(count: number): Job[] {
  return Array.from({ length: count }, () => new Job());
}

describe("SlotServer", () => {
  const servers: TestServer[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => server.crash()));
    dirs.splice(0).forEach(dir => fs.rmSync(dir, { recursive: true, force: true }));
  });

  function start(socket: string, capacity: number): TestServer {
    const server = new TestServer(socket, capacity);
    servers.push(server);
    return server;
  }

  it("shares its slots among clients, serving each client in turn", async () => {
    const socket = socketPath();
    const { server } = start(socket, 2);
    const warnings: string[] = [];
    const one = new SlotServerClient({ path: socket, warn: message => warnings.push(message) });
    const two = new SlotServerClient({ path: socket, warn: message => warnings.push(message) });
    const [a, b, c, d] = jobs(4);
    one.run(a.run);
    one.run(b.run);
    one.run(c.run);
    await eventually(() => a.started && b.started);
    two.run(d.run);
    await eventually(() => server.status().clients[1]?.waiting === 1);
    /* Both slots are one's; the next freed goes to two, though one asked first. */
    a.finish();
    await eventually(() => d.started);
    expect([c.started, d.started]).to.deep.equal([false, true]);
    b.finish();
    await eventually(() => c.started);
    expect(warnings).to.deep.equal([]);
  });

  it("serves the client holding fewest first, and among those holding as many, one asking ahead", async () => {
    const socket = socketPath();
    const { server } = start(socket, 3);
    const warn = (): void => undefined;
    const [one, two, three] = [1, 2, 3].map(() => new SlotServerClient({ path: socket, warn }));
    const [a, b, c, d, e] = jobs(5);
    one.run(a.run);
    two.run(d.run);
    three.run(e.run);
    await eventually(() => a.started && d.started && e.started);
    one.run(b.run);
    await eventually(() => server.status().clients[0]?.waiting === 1);
    two.run(c.run, 1, undefined, true);
    await eventually(() => server.status().clients[1]?.waiting === 1);
    /* one and two hold one slot each: two's request, ahead, is served though one asked first. */
    e.finish();
    await eventually(() => c.started);
    expect([b.started, c.started]).to.deep.equal([false, true]);
  });

  it("withdraws a request whose signal aborts, granting the next its slot", async () => {
    const socket = socketPath();
    const { server } = start(socket, 1);
    const client = new SlotServerClient({ path: socket, warn: () => undefined });
    const [a, b, c] = jobs(3);
    client.run(a.run);
    await eventually(() => a.started);
    const controller = new AbortController();
    let withdrawn = false;
    client.run(b.run, 1, controller.signal).catch(() => (withdrawn = true));
    client.run(c.run);
    await eventually(() => server.status().clients[0]?.waiting === 2);
    controller.abort();
    await eventually(() => server.status().clients[0].waiting === 1);
    expect(withdrawn).to.equal(true);
    a.finish();
    await eventually(() => c.started);
    expect([b.started, c.started, server.status().held]).to.deep.equal([false, true, 1]);
  });

  it("survives the server's crash: work holding slots runs on, a new server takes them as held, and waiting requests are asked again", async () => {
    const socket = socketPath();
    let current = start(socket, 1);
    const warnings: string[] = [];
    const client = new SlotServerClient({
      path: socket,
      warn: message => warnings.push(message),
      start: () => {
        current = start(socket, 1);
        return true;
      },
    });
    const [a, b] = jobs(2);
    client.run(a.run);
    client.run(b.run);
    await eventually(() => a.started && current.server.status().clients[0]?.waiting === 1);
    const first = current;
    await first.crash();
    /* The new server counts the slot a holds as held, so b waits for it. */
    await eventually(() => current !== first && current.server.status().held === 1);
    expect([a.started, b.started, current.server.status().clients[0].waiting]).to.deep.equal([true, false, 1]);
    a.finish();
    await eventually(() => b.started);
    expect(b.started).to.equal(true);
    b.finish();
    await eventually(() => current.server.status().held === 0);
    expect(warnings).to.deep.equal([]);
  });

  it("grants a client holding no slots its first request at once, beyond the capacity, and its next only once slots are free", async () => {
    const socket = socketPath();
    const { server } = start(socket, 1);
    const one = new SlotServerClient({ path: socket, warn: () => undefined });
    const two = new SlotServerClient({ path: socket, warn: () => undefined });
    const [a, b, c] = jobs(3);
    one.run(a.run);
    await eventually(() => a.started);
    two.run(b.run);
    two.run(c.run);
    await eventually(() => b.started && server.status().clients[1]?.waiting === 1);
    expect([server.status().held, c.started]).to.deep.equal([2, false]);
    a.finish();
    await eventually(() => server.status().held === 1);
    expect(c.started).to.equal(false);
    b.finish();
    await eventually(() => c.started);
    expect(c.started).to.equal(true);
  });

  it("grants only what is held and first requests for a moment after a client says it is reconnecting", async () => {
    const socket = socketPath();
    const { server } = start(socket, 3);
    const raw = await rawClient(socket);
    raw.request(0, "fabr/initialize", { reconnecting: true });
    raw.request(1, "slots/acquire", { held: true });
    raw.request(2, "slots/acquire");
    await eventually(() => raw.answered(1) && server.status().clients[0]?.waiting === 1);
    /* Two of three slots are free, but another client of the server that went away may hold them. */
    expect(raw.answered(2)).to.equal(false);
    await eventually(() => raw.answered(2));
    expect(raw.answered(2)).to.equal(true);
    raw.close();
  });

  it("runs alone, warning once, where no server answers and none can be started", async () => {
    const warnings: string[] = [];
    const client = new SlotServerClient({ path: socketPath(), warn: message => warnings.push(message), start: () => false });
    const [a, b] = jobs(2);
    client.run(a.run);
    client.run(b.run);
    await eventually(() => a.started && b.started);
    expect(warnings).to.have.length(1);
    expect(warnings[0]).to.match(/no slot server can be started: process slots are not shared/);
  });

  it("runs alone where the server accepts a connection but never answers", async () => {
    const socket = socketPath();
    const accepted: net.Socket[] = [];
    const silent = net.createServer(stream => accepted.push(stream));
    await new Promise<void>(resolve => silent.listen(socket, resolve));
    try {
      const warnings: string[] = [];
      const client = new SlotServerClient({ path: socket, warn: message => warnings.push(message), answerMs: 100 });
      const [a] = jobs(1);
      client.run(a.run);
      await eventually(() => a.started);
      expect(warnings).to.have.length(1);
      expect(warnings[0]).to.match(/has not answered/);
    } finally {
      accepted.forEach(stream => stream.destroy());
      await new Promise(resolve => silent.close(resolve));
    }
  });

  it("listens in place of a socket a dead server left, and not where a live one answers", async () => {
    if (process.platform === "win32") {
      /* A named pipe leaves nothing behind. */
      return;
    }
    const socket = socketPath();
    fs.writeFileSync(socket, "");
    const listener = await listenForSlots(new SlotServer(1), socket);
    expect(listener).to.not.equal(undefined);
    try {
      expect(await listenForSlots(new SlotServer(1), socket)).to.equal(undefined);
    } finally {
      await new Promise(resolve => listener!.close(resolve));
    }
  });
});
