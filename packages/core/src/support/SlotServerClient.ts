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

import { spawn } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { Computable } from "../core/Computable";
import { FabrError, SlotRequestRefused, toError } from "../core/Errors";
import { isJsonObject, parseJson } from "./Json";
import { SlotSource } from "./Semaphore";
import { SLOT_SERVER_PROTOCOL, slotServerDir } from "./SlotServer";

/** How long a client keeps trying to connect before it runs without the server, in milliseconds. */
const CONNECT_MS = 5000;

/** How often a client asks a server it waits on whether it still answers, and how long it waits for the answer, in milliseconds, by default. */
const PING_MS = 5000;

/** How long a client that runs without the slot server waits before it tries the server again, in milliseconds. */
const REJOIN_MS = 30_000;

/** How long a client waits before it starts another server, where the one it started is gone, in milliseconds. */
const RESTART_MS = 1000;

/** How many times a server may go away within {@link LOSS_WINDOW_MS} before a client stops reconnecting. */
const MAX_LOSSES = 3;
const LOSS_WINDOW_MS = 60_000;

/** What a {@link SlotServerClient} is told. */
export interface ISlotServerClientOptions {
  /** Where the server listens. */
  readonly path: string;
  /** The token naming this process to a fabr socket (`FABR_SOCKET`); none for the slot server. */
  readonly token?: string;
  /**
   * Start a server where none answers at `path`, returning false where none
   * can be. Where it is given, a lost server is connected to again, and
   * started again where none answers.
   */
  readonly start?: () => boolean;
  /** Report what the user should know: that the run goes on without the server, and why. */
  readonly warn: (message: string) => void;
  /** How long the server may take to answer, while the client waits on it, before the client runs without it; {@link PING_MS} where absent. */
  readonly answerMs?: number;
}

/** A request not yet granted: how many slots it asks for, how to start its work, and the request it was sent as. */
interface IWaiting {
  readonly count: number;
  readonly ahead: boolean;
  readonly grant: (release: () => void) => void;
  id?: number;
  connection?: Connection;
}

/** Slots this client holds: how many, and the request they were granted to on the connection that holds them, where a server granted them and is still connected. */
interface IHolding {
  readonly count: number;
  id?: number;
  connection?: Connection;
}

/**
 * Slots taken from a server shared with other processes: the slot server, or
 * the fabr socket of the fabr that started this process as a build step. The
 * client keeps the record of what it holds and waits for, so a server that
 * goes away loses nothing: the client connects again (starting a server where
 * none answers), tells it it is reconnecting, takes what it holds as held, and
 * asks again for what it waits for. Where it cannot connect, the server stops
 * answering, or the server goes away too often, the client warns (the first
 * time) and grants every request at once, leaving the run's own process limit
 * as the only limit: for {@link REJOIN_MS}, after which it tries the slot
 * server again, or for good where it was given no `start` (a fabr socket).
 */
export class SlotServerClient implements SlotSource {
  private connection?: Connection;
  private connecting = false;
  /** Whether requests are granted at once, the server not used. */
  private alone = false;
  /** When a client running alone tries the server again. */
  private rejoinAt = 0;
  private warned = false;
  /** Whether the server went away, so the next connection says it is reconnecting. */
  private reconnecting = false;
  /** When this client last started a server. */
  private lastStart = -Infinity;
  private readonly waiting: IWaiting[] = [];
  private readonly holding = new Set<IHolding>();
  /** When the server went away, within the last {@link LOSS_WINDOW_MS}. */
  private readonly losses: number[] = [];
  private pingTimer?: NodeJS.Timeout;
  private pinging = false;
  /** The slots the server has, where it says (the slot server does; a fabr socket does not). */
  private capacity?: number;

  constructor(private readonly options: ISlotServerClientOptions) {}

  private get answerMs(): number {
    return this.options.answerMs ?? PING_MS;
  }

  /**
   * Run `work` once the server grants `count` slots (one by default), giving
   * them back as its result first settles. Aborting `signal` while it waits
   * withdraws it, rejecting without running it. Work asked for `ahead` is
   * granted before work that is not.
   */
  public run<T>(work: () => Computable<T>, count = 1, signal?: AbortSignal, ahead = false): Computable<T> {
    if (!Number.isInteger(count) || count < 1) {
      throw new RangeError(`a slot request takes a whole number of slots, not ${count}`);
    }
    return Computable.from<T>((resolve, reject) => {
      const grant = (release: () => void): void => {
        let released = false;
        const releaseOnce = (): void => {
          if (!released) {
            released = true;
            release();
          }
        };
        try {
          work().then(
            value => {
              releaseOnce();
              resolve(value);
            },
            err => {
              releaseOnce();
              reject(err);
            }
          );
        } catch (err) {
          releaseOnce();
          reject(toError(err));
        }
      };
      /* A process asking through a fabr socket already holds one of the server's slots. */
      this.take(this.capacity === undefined ? count : Math.min(count, Math.max(1, this.capacity - 1)), ahead, grant, reject, signal);
    });
  }

  /** Ask for `count` slots (`ahead` of others, where it says), calling `grant` once they are granted, or `reject` where `signal` withdraws the request first. */
  private take(
    count: number,
    ahead: boolean,
    grant: (release: () => void) => void,
    reject: (err: Error) => void,
    signal?: AbortSignal
  ): void {
    if (signal?.aborted) {
      reject(new Error("withdrawn before it started"));
      return;
    }
    if (this.alone && this.options.start !== undefined && Date.now() >= this.rejoinAt) {
      this.alone = false;
    }
    if (this.alone) {
      grant(this.hold(count));
      return;
    }
    const request: IWaiting = { count, ahead, grant };
    this.waiting.push(request);
    signal?.addEventListener(
      "abort",
      () => {
        const index = this.waiting.indexOf(request);
        if (index >= 0) {
          this.waiting.splice(index, 1);
          if (request.id !== undefined && request.connection === this.connection) {
            request.connection?.notify("slots/release", { id: request.id });
          }
          this.updateRef();
          reject(new Error("withdrawn before it started"));
        }
      },
      { once: true }
    );
    if (this.connection === undefined) {
      this.connect();
    } else {
      this.send(request);
      this.updateRef();
    }
  }

  /** Send `request` on the connection, and grant it once the server does. */
  private send(request: IWaiting): void {
    const connection = this.connection!;
    const { id, result } = connection.call("slots/acquire", { count: request.count, ...(request.ahead ? { ahead: true } : {}) });
    request.id = id;
    request.connection = connection;
    result.then(
      () => {
        if (request.connection !== connection) {
          return;
        }
        const index = this.waiting.indexOf(request);
        if (index < 0) {
          /* Withdrawn as the grant crossed the release: give it back. */
          connection.notify("slots/release", { id });
          return;
        }
        this.waiting.splice(index, 1);
        this.updateRef();
        request.grant(this.hold(request.count, id, connection));
      },
      (err: unknown) => {
        /* A connection's end is the loss handler's; a refusal of a request
         * still wanted leaves the server out of this run. */
        if (err instanceof SlotRequestRefused && request.connection === connection && this.waiting.includes(request)) {
          this.runAlone(`${this.options.path} refused a request for slots (${err.message})`);
        }
      }
    );
  }

  /** Connect to the server, starting one where none answers, and keep trying for {@link CONNECT_MS}. */
  private connect(): void {
    if (this.connecting || this.alone) {
      return;
    }
    this.connecting = true;
    const deadline = Date.now() + CONNECT_MS;
    let delay = 10;
    const retry = (reason: string): void => {
      if (Date.now() >= deadline) {
        this.runAlone(`could not connect to ${this.options.path} (${reason})`);
        return;
      }
      setTimeout(attempt, delay);
      delay = Math.min(delay * 2, 200);
    };
    const attempt = (): void => {
      if (this.alone) {
        return;
      }
      let connection: Connection | undefined;
      Connection.open(this.options.path, () => this.lost(connection)).then(
        opened => {
          connection = opened;
          /* A server that accepts the connection but never answers is no server. */
          const unanswered = setTimeout(
            () =>
              afterPendingReads(() => {
                if (!this.alone && this.connection !== opened && !opened.ended) {
                  opened.destroy();
                  this.runAlone(`${this.options.path} has not answered for ${this.answerMs / 1000}s`);
                }
              }),
            this.answerMs
          );
          opened
            .call("fabr/initialize", {
              protocol: SLOT_SERVER_PROTOCOL,
              ...(this.options.token === undefined ? {} : { token: this.options.token }),
              ...(this.reconnecting ? { reconnecting: true } : {}),
            })
            .result.then(
              (result: unknown) => {
                clearTimeout(unanswered);
                const capacity =
                  isJsonObject(result) && isJsonObject(result.capabilities) && isJsonObject(result.capabilities.slots)
                    ? result.capabilities.slots.capacity
                    : undefined;
                this.capacity = typeof capacity === "number" && Number.isInteger(capacity) && capacity > 0 ? capacity : undefined;
                this.adopt(opened);
              },
              (err: unknown) => {
                clearTimeout(unanswered);
                opened.destroy();
                if (err instanceof SlotRequestRefused) {
                  this.runAlone(`${this.options.path} refused the connection (${err.message})`);
                } else {
                  retry(toError(err).message);
                }
              }
            );
        },
        (err: NodeJS.ErrnoException) => {
          const absent = err.code === "ENOENT" || err.code === "ECONNREFUSED";
          /* Start a server where none answers, and again where the one started went away before it was connected to. */
          if (absent && this.options.start !== undefined && Date.now() - this.lastStart >= RESTART_MS) {
            this.lastStart = Date.now();
            let launched = false;
            try {
              launched = this.options.start();
            } catch (startErr) {
              this.runAlone(`could not start a slot server (${toError(startErr).message})`);
              return;
            }
            if (!launched) {
              this.runAlone("no slot server can be started");
              return;
            }
          }
          if (absent && this.options.start !== undefined) {
            retry(err.message);
          } else {
            this.runAlone(`could not connect to ${this.options.path} (${err.message})`);
          }
        }
      );
    };
    attempt();
  }

  /** Take `connection` as the server's: tell it what this client holds, then ask again for what it waits for. */
  private adopt(connection: Connection): void {
    this.connecting = false;
    if (connection.ended) {
      this.runAlone(`${this.options.path} closed the connection as it opened`);
      return;
    }
    if (this.alone) {
      connection.destroy();
      return;
    }
    this.connection = connection;
    this.reconnecting = false;
    for (const holding of this.holding) {
      const { id, result } = connection.call("slots/acquire", { count: holding.count, held: true });
      holding.id = id;
      holding.connection = connection;
      result.catch(() => undefined);
    }
    for (const request of [...this.waiting]) {
      this.send(request);
    }
    this.updateRef();
    this.pingTimer ??= setInterval(() => this.ping(), this.answerMs).unref();
  }

  /** Go on without `connection`, which has ended: connect again where the client may, else run without a server. */
  private lost(connection: Connection | undefined): void {
    if (connection === undefined || connection !== this.connection) {
      return;
    }
    this.connection = undefined;
    this.reconnecting = true;
    for (const request of this.waiting) {
      request.id = undefined;
      request.connection = undefined;
    }
    if (this.options.start === undefined) {
      this.runAlone(`${this.options.path} closed`);
      return;
    }
    const now = Date.now();
    this.losses.push(now);
    while (this.losses[0] < now - LOSS_WINDOW_MS) {
      this.losses.shift();
    }
    if (this.losses.length >= MAX_LOSSES) {
      this.runAlone(`the slot server stopped ${MAX_LOSSES} times within a minute`);
    } else if (this.waiting.length > 0 || this.holding.size > 0) {
      this.connect();
    }
  }

  /** Ask a server this client waits on whether it still answers; run without it where it does not answer in time. */
  private ping(): void {
    const connection = this.connection;
    if (connection === undefined || this.waiting.length === 0 || this.pinging) {
      return;
    }
    this.pinging = true;
    const timer = setTimeout(
      () =>
        afterPendingReads(() => {
          if (this.pinging && this.connection === connection) {
            this.runAlone(`${this.options.path} has not answered for ${this.answerMs / 1000}s`);
          }
        }),
      this.answerMs
    );
    timer.unref();
    /* An error is an answer too: a fabr socket serves no slots/status. */
    const answered = (): void => {
      clearTimeout(timer);
      this.pinging = false;
    };
    connection.call("slots/status").result.then(answered, answered);
  }

  /**
   * Grant every request at once, holding the slots as this client's own,
   * until {@link REJOIN_MS} from now; warn with `reason` the first time.
   */
  private runAlone(reason: string): void {
    if (this.alone) {
      return;
    }
    this.alone = true;
    this.reconnecting = false;
    this.rejoinAt = Date.now() + REJOIN_MS;
    this.connecting = false;
    clearInterval(this.pingTimer);
    this.pingTimer = undefined;
    const connection = this.connection;
    this.connection = undefined;
    connection?.destroy();
    if (!this.warned) {
      this.warned = true;
      this.options.warn(`${reason}: process slots are not shared with other runs of fabr`);
    }
    for (const request of this.waiting.splice(0)) {
      request.grant(this.hold(request.count));
    }
  }

  /**
   * Record `count` slots as held by this client, granted to request `id` on
   * `connection` where a server granted them, so that a server connected to
   * later is told of them.
   * @return the function that gives them back.
   */
  private hold(count: number, id?: number, connection?: Connection): () => void {
    const holding: IHolding = { count, id, connection };
    this.holding.add(holding);
    return () => {
      this.holding.delete(holding);
      if (holding.connection !== undefined && holding.connection === this.connection) {
        holding.connection.notify("slots/release", { id: holding.id });
      }
    };
  }

  /** Keep the process running while a request waits on the connection, and only then. */
  private updateRef(): void {
    this.connection?.setRef(this.waiting.length > 0);
  }
}

/** A JSON-RPC connection to a server, as a client: requests answered by id, notifications sent. */
class Connection {
  private nextId = 1;
  private buffered = Buffer.alloc(0);
  private readonly pending = new Map<number, { resolve: (result: unknown) => void; reject: (err: Error) => void }>();
  private isEnded = false;

  private constructor(
    private readonly socket: net.Socket,
    private readonly onEnd: () => void
  ) {
    socket.on("data", (bytes: Buffer) => this.receive(bytes));
    socket.on("close", () => this.end());
    socket.on("error", () => this.end());
  }

  /** Connect to `socket`, calling `onEnd` once the connection ends. Rejects with the system's error where it cannot connect. */
  public static open(socket: string, onEnd: () => void): Promise<Connection> {
    return new Promise((resolve, reject) => {
      const stream = net.connect(socket);
      const failed = (err: Error): void => reject(err);
      stream.once("error", failed);
      stream.once("connect", () => {
        stream.off("error", failed);
        resolve(new Connection(stream, onEnd));
      });
    });
  }

  /**
   * Send the request `method`.
   * @return the id it was sent with, and its result: rejected with a
   *   {@link SlotRequestRefused} where the server answers with an error, or with
   *   an Error where the connection ends first.
   */
  public call(method: string, params?: object): { id: number; result: Promise<unknown> } {
    const id = this.nextId++;
    const result = new Promise<unknown>((resolve, reject) => {
      if (this.isEnded) {
        reject(new Error("the connection has ended"));
        return;
      }
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, ...(params === undefined ? {} : { params }) });
    });
    return { id, result };
  }

  /** Send the notification `method`. */
  public notify(method: string, params?: object): void {
    if (!this.isEnded) {
      this.send({ method, ...(params === undefined ? {} : { params }) });
    }
  }

  /** @return true if the connection has ended, otherwise false. */
  public get ended(): boolean {
    return this.isEnded;
  }

  /** Keep the process running for this connection where `ref`, else not. */
  public setRef(ref: boolean): void {
    if (ref) {
      this.socket.ref();
    } else {
      this.socket.unref();
    }
  }

  /** Close the connection, without calling `onEnd`. */
  public destroy(): void {
    this.isEnded = true;
    this.rejectPending();
    this.socket.destroy();
  }

  private send(message: object): void {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
    this.socket.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]));
  }

  /** Take each whole message the bytes complete, answering the request it responds to; end the connection on one that cannot be read. */
  private receive(bytes: Buffer): void {
    this.buffered = Buffer.concat([this.buffered, bytes]);
    for (;;) {
      const blank = this.buffered.indexOf("\r\n\r\n");
      if (blank < 0) {
        return;
      }
      const length = Number(/content-length:\s*(\d+)/i.exec(this.buffered.subarray(0, blank).toString("latin1"))?.[1]);
      if (Number.isNaN(length)) {
        this.socket.destroy();
        return;
      }
      const start = blank + 4;
      if (this.buffered.length < start + length) {
        return;
      }
      let message: Record<string, unknown>;
      try {
        message = parseJson(this.buffered.subarray(start, start + length), "a slot server message", json => {
          if (!isJsonObject(json)) {
            throw new FabrError("expected a JSON object");
          }
          return json;
        });
      } catch {
        this.socket.destroy();
        return;
      }
      this.buffered = this.buffered.subarray(start + length);
      const waiting = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
      if (waiting === undefined) {
        continue;
      }
      this.pending.delete(message.id as number);
      const error = message.error;
      if (isJsonObject(error)) {
        waiting.reject(
          new SlotRequestRefused(
            typeof error.message === "string" ? error.message : "the request was refused",
            typeof error.code === "number" ? error.code : 0
          )
        );
      } else {
        waiting.resolve(message.result);
      }
    }
  }

  /** Reject every request not yet answered, and call `onEnd`, once. */
  private end(): void {
    if (this.isEnded) {
      return;
    }
    this.isEnded = true;
    this.rejectPending();
    this.onEnd();
  }

  private rejectPending(): void {
    for (const waiting of this.pending.values()) {
      waiting.reject(new Error("the connection has ended"));
    }
    this.pending.clear();
  }
}

/**
 * Call `fn` once the I/O already arrived has been read: a timer can fire
 * before the poll phase reads an answer that came in while the event loop was
 * busy, which is no failure of the server to answer.
 */
function afterPendingReads(fn: () => void): void {
  setImmediate(fn);
}

/**
 * Start a slot server listening at `socket`, detached, as a process of the
 * node running fabr, its output appended to `fabr-slots-v<version>.log` in the
 * socket's directory (in `slotServerDir` for a named pipe), which it runs in.
 * @return true if it was started, false where there is no compiled server to start.
 */
export function spawnSlotServer(socket: string): boolean {
  const entry = path.join(__dirname, "fabr-slot-server.js");
  if (!fs.existsSync(entry)) {
    return false;
  }
  const dir = process.platform === "win32" ? slotServerDir() : path.dirname(socket);
  const log = fs.openSync(path.join(dir, `fabr-slots-v${SLOT_SERVER_PROTOCOL}.log`), "a", 0o600);
  try {
    /* Run from its own directory, which nothing removes, with an environment of
     * nothing: no preload or debugger option of fabr's is the server's. */
    const child = spawn(process.execPath, [entry, socket], {
      cwd: dir,
      detached: true,
      stdio: ["ignore", log, log],
      env: {},
      windowsHide: true,
    });
    /* A failed start shows as no server answering, which the client reports. */
    child.on("error", () => undefined);
    child.unref();
  } finally {
    fs.closeSync(log);
  }
  return true;
}
