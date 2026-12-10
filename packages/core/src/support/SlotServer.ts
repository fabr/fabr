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

/**
 * The slot server: one process per user per host holding the process slots
 * every run of fabr on the host shares, so that several runs at once (one per
 * worktree, say) run no more processes together than the machine has CPUs.
 * It speaks the fabr socket's slot methods over the same framing: a connection
 * opens with `fabr/initialize` (`reconnecting` where its client's server went
 * away); `slots/acquire` asks for `count` slots (one by default), answered
 * when they are granted, or at once where `held` says the client holds them
 * already (a client re-registering what it held from a server that went
 * away); `slots/release` gives a request's slots back or withdraws it while it
 * waits; `slots/status` answers with what is held and waiting. Closing a
 * connection gives back every slot it holds and withdraws every request not
 * yet answered. The server keeps nothing a client could not tell it again:
 * the clients hold the record of what they hold.
 *
 * A client holding no slots is granted the request at the head of its queue
 * at once, whether or not slots are free, so every run makes progress
 * whatever the others hold: the slots granted may exceed the capacity by one
 * request per client. Beyond that, the slots freed go to the client holding
 * the fewest of those waiting for any (among those holding as few, one whose
 * head request is `ahead`, the work of a process already running, then the
 * one whose head is oldest), to the request at the head of its queue, which,
 * where it asks for more than are free, waits for the next ones freed.
 *
 * A server that has just started, told by a client that it is reconnecting,
 * grants nothing but what clients say they hold and first requests for
 * {@link RECOVERY_MS}, so that what the other clients of the server that went
 * away hold is counted before anything else is granted.
 *
 * It listens at {@link slotServerPath}, the path naming the protocol's
 * version, and is started by a client that finds none there
 * (`spawnSlotServer`, SlotServerClient.ts, running `fabr-slot-server.ts`), and exits once
 * nothing has been connected to it for a while.
 */

import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { IConnectionLimits, InvalidRequest, JsonRpcConnection, MethodNotFound, ServerNotInitialized } from "./JsonRpc";
import { isProcessAlive } from "./Process";
import { IRequestOrder, ISlotRequest, SlotRequests } from "./SlotRequests";

/** The version of the slot server's protocol: a server of another version listens at another path. */
export const SLOT_SERVER_PROTOCOL = 1;

/** The largest header part and message body a connection reads; a frame over either closes it. */
const LIMITS: IConnectionLimits = { maxHeaderBytes: 8192, maxBodyBytes: 1 << 16 };

/** How long the lock on replacing a dead server's socket is waited for, in milliseconds. */
const LOCK_WAIT_MS = 2000;

/** How old a lock file is before it is taken as abandoned, whoever it names, in milliseconds. */
const LOCK_STALE_MS = 10_000;

/**
 * How long after it starts a server takes a reconnecting client as one whose
 * server went away, and how long it then grants only what is held and first
 * requests, in milliseconds.
 */
const RECOVERY_MS = 1000;

/** One `slots/acquire` of a client, until it is released. */
interface IServerRequest extends ISlotRequest {
  readonly client: IClient;
}

/** One connection: its requests, those waiting (oldest first, those `ahead` before the others), and how many slots it holds. */
interface IClient {
  readonly requests: SlotRequests<IServerRequest>;
  readonly waiting: IServerRequest[];
  held: number;
}

/** What `slots/status` answers with. */
export interface ISlotServerStatus {
  readonly pid: number;
  readonly capacity: number;
  /** The slots granted: more than `capacity` where clients holding none were granted their first, or re-registered what they held. */
  readonly held: number;
  /** Each client's slots granted and slots waited for. */
  readonly clients: readonly { held: number; waiting: number }[];
}

/**
 * The slot server's state: `capacity` slots shared among its clients, served
 * in turn. {@link attach} serves one connection; once the last connection has
 * been closed for `idleMs`, `onIdle` is called.
 */
export class SlotServer {
  /** The clients, in the order they connected. */
  private readonly clients: IClient[] = [];
  private held = 0;
  /** The order the next request is asked in, among every client's. */
  private readonly order: IRequestOrder = { next: 0 };
  /** The connections open. */
  private connections = 0;
  private idleTimer?: NodeJS.Timeout;
  private readonly startedAt = Date.now();
  /**
   * Whether only what is held and first requests are granted: `recovering` from
   * when a reconnecting client says so until {@link RECOVERY_MS} later, then `over`.
   */
  private recovery?: "recovering" | "over";

  constructor(
    public readonly capacity: number,
    private readonly onIdle?: () => void,
    private readonly idleMs = 60_000
  ) {
    this.armIdle();
  }

  /** Serve the connection `stream`. */
  public attach(stream: net.Socket): void {
    this.connections++;
    clearTimeout(this.idleTimer);
    const client: IClient = {
      requests: new SlotRequests<IServerRequest>(
        {
          ask: request => this.ask(request),
          giveBack: request => this.giveBack(request),
          withdraw: request => this.withdraw(request),
        },
        request => ({ ...request, client }),
        this.order,
        this.capacity
      ),
      waiting: [],
      held: 0,
    };
    let initialized = false;
    let ended = false;
    const rpc = new JsonRpcConnection(stream, "fabr", LIMITS);
    rpc.serve("fabr", (method, params, context) => {
      const fields = (params !== null && typeof params === "object" ? params : {}) as Record<string, unknown>;
      if (method === "fabr/initialize") {
        if (initialized) {
          throw new InvalidRequest("the connection is initialized already");
        }
        initialized = true;
        this.clients.push(client);
        const now = Date.now();
        if (fields.reconnecting === true && this.recovery === undefined && now - this.startedAt < RECOVERY_MS) {
          this.recovery = "recovering";
          setTimeout(() => {
            this.recovery = "over";
            this.serve();
          }, RECOVERY_MS).unref();
        }
        return {
          server: { name: "fabr-slot-server" },
          protocol: SLOT_SERVER_PROTOCOL,
          capabilities: { slots: { capacity: this.capacity } },
        };
      }
      if (!initialized) {
        throw new ServerNotInitialized("send fabr/initialize first");
      }
      if (method === "slots/acquire" && context.id !== undefined) {
        return client.requests.acquire(context.id, fields, context.signal);
      }
      if (method === "slots/release") {
        client.requests.release(fields.id);
        return undefined;
      }
      if (method === "slots/status") {
        return this.status();
      }
      throw new MethodNotFound(`the slot server serves no method '${method}'`);
    });
    const end = (): void => {
      if (!ended) {
        ended = true;
        this.detach(client);
      }
    };
    rpc.listen(stream, end);
    stream.on("close", end);
    stream.on("error", end);
  }

  /** @return what is held and waited for. */
  public status(): ISlotServerStatus {
    return {
      pid: process.pid,
      capacity: this.capacity,
      held: this.held,
      clients: this.clients.map(client => ({
        held: client.held,
        waiting: client.waiting.reduce((sum, request) => sum + request.count, 0),
      })),
    };
  }

  /** Take a request just made: grant it at once where its client holds its slots already, else queue it and serve what fits. */
  private ask(request: IServerRequest): void {
    const { client } = request;
    if (request.held) {
      this.grant(request);
      return;
    }
    const firstBehind = request.ahead ? client.waiting.findIndex(waiting => !waiting.ahead) : -1;
    client.waiting.splice(firstBehind < 0 ? client.waiting.length : firstBehind, 0, request);
    this.serve();
  }

  /** Grant `request` its slots, answering it, whether or not they are free. */
  private grant(request: IServerRequest): void {
    request.client.held += request.count;
    this.held += request.count;
    request.client.requests.grant(request);
  }

  /** Take back a granted request's slots, then serve what now fits. */
  private giveBack(request: IServerRequest): void {
    request.client.held -= request.count;
    this.held -= request.count;
    this.serve();
  }

  /** Drop a request not yet granted from its client's queue, then serve what now fits. */
  private withdraw(request: IServerRequest): void {
    const waiting = request.client.waiting;
    const index = waiting.indexOf(request);
    if (index >= 0) {
      waiting.splice(index, 1);
      this.serve();
    }
  }

  /**
   * Grant each client holding no slots the request at the head of its queue;
   * then, unless recovering, grant the head request of the waiting client
   * that {@link precedes} the others while its slots are free, stopping at the
   * first that has to wait, so that it is granted the slots next freed.
   */
  private serve(): void {
    for (const client of this.clients) {
      if (client.held === 0 && client.waiting.length > 0) {
        this.grant(client.waiting.shift()!);
      }
    }
    if (this.recovery === "recovering") {
      return;
    }
    for (;;) {
      let next: IClient | undefined;
      for (const client of this.clients) {
        if (client.waiting.length > 0 && (next === undefined || precedes(client, next))) {
          next = client;
        }
      }
      if (next === undefined || this.held + next.waiting[0].count > this.capacity) {
        return;
      }
      this.grant(next.waiting.shift()!);
    }
  }

  /** Drop `client`'s connection: give back what it holds, withdraw what it waits for. */
  private detach(client: IClient): void {
    const index = this.clients.indexOf(client);
    if (index >= 0) {
      this.clients.splice(index, 1);
    }
    client.requests.end();
    this.connectionClosed();
  }

  /** Count a connection closed, arming the idle timer once none is left. */
  private connectionClosed(): void {
    this.connections--;
    if (this.connections === 0) {
      this.armIdle();
    }
  }

  /** Call `onIdle` after `idleMs`, unless a connection is made first. */
  private armIdle(): void {
    if (this.onIdle !== undefined) {
      this.idleTimer = setTimeout(() => this.onIdle?.(), this.idleMs);
      this.idleTimer.unref();
    }
  }
}

/**
 * @return true if `client`'s head request is served before `other`'s: where it
 *   holds fewer slots, or as many and its head is `ahead` and the other's is
 *   not, or is as far ahead and older; otherwise false.
 */
function precedes(client: IClient, other: IClient): boolean {
  const [head, otherHead] = [client.waiting[0], other.waiting[0]];
  if (client.held !== other.held) {
    return client.held < other.held;
  }
  if (head.ahead !== otherHead.ahead) {
    return head.ahead;
  }
  return head.order < otherHead.order;
}

/**
 * @return where this user's slot server listens: a named pipe on Windows, else
 *   a socket in `/tmp/fabr-<uid>`, which {@link slotServerDir} makes.
 */
export function slotServerPath(): string {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\fabr-slots-${os.userInfo().username}-v${SLOT_SERVER_PROTOCOL}`;
  }
  return path.join(slotServerDir(), `slots-v${SLOT_SERVER_PROTOCOL}.sock`);
}

/**
 * Make the directory this user's slot server keeps its socket and log in,
 * where it is not there already: `/tmp/fabr-<uid>` (not the temporary directory
 * the environment names, which differs between a user's shells and the
 * processes fabr starts), or the system's temporary directory on Windows.
 * Throws where the directory is not one only this user can open.
 * @return the directory.
 */
export function slotServerDir(): string {
  if (process.platform === "win32") {
    return os.tmpdir();
  }
  const uid = process.getuid!();
  const dir = `/tmp/fabr-${uid}`;
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      throw err;
    }
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error(`${dir} is not a directory only this user can open`);
  }
  return dir;
}

/**
 * Listen for `server`'s connections at `socket`, replacing a socket a dead
 * server left there, under a lock so that two servers starting at once do not
 * both replace it.
 * @return the listener, or undefined where a server answers at `socket` already.
 */
export async function listenForSlots(server: SlotServer, socket: string): Promise<net.Server | undefined> {
  const listener = net.createServer(stream => server.attach(stream));
  if (await tryListen(listener, socket)) {
    return listener;
  }
  if (process.platform === "win32" || (await answers(socket))) {
    return undefined;
  }
  const lock = `${socket}.lock`;
  if (!(await takeLock(lock))) {
    return undefined;
  }
  try {
    if (await answers(socket)) {
      return undefined;
    }
    fs.rmSync(socket, { force: true });
    return (await tryListen(listener, socket)) ? listener : undefined;
  } finally {
    /* Only this process's own: another may have taken it as abandoned. */
    if (readLockHolder(lock) === process.pid) {
      fs.rmSync(lock, { force: true });
    }
  }
}

/** Listen at `socket`. @return true if listening, false where the address is in use; rejects on any other error. */
function tryListen(listener: net.Server, socket: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const failed = (err: NodeJS.ErrnoException): void => {
      listener.off("listening", listening);
      /* macOS answers binds made at the same moment with EEXIST. */
      if (err.code === "EADDRINUSE" || err.code === "EEXIST") {
        resolve(false);
      } else {
        reject(err);
      }
    };
    const listening = (): void => {
      listener.off("error", failed);
      resolve(true);
    };
    listener.once("error", failed);
    listener.once("listening", listening);
    listener.listen(socket);
  });
}

/** @return a promise of true if something accepts a connection at `socket`, otherwise false. */
function answers(socket: string): Promise<boolean> {
  return new Promise(resolve => {
    const probe = net.connect(socket);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}

/**
 * Take the lock file `lock`, holding this process's pid, removing one a dead
 * process left, waiting for a live holder for at most {@link LOCK_WAIT_MS}.
 * @return true if taken, otherwise false.
 */
async function takeLock(lock: string): Promise<boolean> {
  for (let waited = 0; waited < LOCK_WAIT_MS; waited += 20) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        return false;
      }
    }
    if (lockAbandoned(lock)) {
      fs.rmSync(lock, { force: true });
      continue;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return false;
}

/**
 * @return true if the lock file `lock` is older than {@link LOCK_STALE_MS}
 *   (it is held for moments, and its pid may have been reused), names a
 *   process that is not running, or names none and is older than
 *   {@link LOCK_WAIT_MS} (its holder died as it took it), otherwise false:
 *   false too where it is gone, or is being written.
 */
function lockAbandoned(lock: string): boolean {
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
      return true;
    }
    const holder = readLockHolder(lock);
    if (holder !== undefined) {
      return !isProcessAlive(holder);
    }
    return fs.existsSync(lock) && Date.now() - fs.statSync(lock).mtimeMs > LOCK_WAIT_MS;
  } catch {
    return false;
  }
}

/** @return the pid the lock file `lock` names, or undefined where it names none or is gone. */
function readLockHolder(lock: string): number | undefined {
  try {
    const holder = Number(fs.readFileSync(lock, "utf8").trim());
    return Number.isInteger(holder) && holder > 0 ? holder : undefined;
  } catch {
    return undefined;
  }
}
