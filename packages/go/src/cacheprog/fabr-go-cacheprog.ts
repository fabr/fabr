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
 * fabr's GOCACHEPROG program: the build cache the `go` command a `go:build`
 * or `go:test` step runs reads and writes, answered from fabr's store through the
 * fabr socket's `cache/get` and `cache/put`, in the namespace `go`.
 * It speaks Go's protocol (`cmd/go/internal/cacheprog`) on stdin and stdout:
 * one JSON object per line, each followed by a blank line, a `put`'s body
 * following it as a line holding a base64 JSON string. A body is written to a file in `GOTMPDIR`, which fabr
 * moves into its store. Without a socket it keeps nothing: every `get` is a
 * miss, and a `put` is answered with its own file. Node's own modules only:
 * it is run by the node running fabr, from the plugin's directory.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as readline from "node:readline";

/** A request from `go`, as far as this program reads it. */
interface IRequest {
  ID: number;
  Command: string;
  ActionID?: string;
  OutputID?: string;
  BodySize?: number;
}

/** @return `json` as `go`'s request: throws where it is not one. */
function toRequest(json: unknown): IRequest {
  const { ID, Command, ActionID, OutputID, BodySize } = (typeof json === "object" && json !== null ? json : {}) as Record<
    string,
    unknown
  >;
  if (typeof ID !== "number" || typeof Command !== "string") {
    throw new Error("go sent a request with no numeric ID and string Command");
  }
  for (const [field, value] of [
    ["ActionID", ActionID],
    ["OutputID", OutputID],
  ] as const) {
    if (value !== undefined && typeof value !== "string") {
      throw new Error(`go sent a request whose ${field} is not a string`);
    }
  }
  if (BodySize !== undefined && typeof BodySize !== "number") {
    throw new Error("go sent a request whose BodySize is not a number");
  }
  return {
    ID,
    Command,
    ...(ActionID === undefined ? {} : { ActionID: ActionID as string }),
    ...(OutputID === undefined ? {} : { OutputID: OutputID as string }),
    ...(BodySize === undefined ? {} : { BodySize }),
  };
}

/** @return `json` as a put's body, its base64 text: throws where it is not a string. */
function toBody(json: unknown): string {
  if (typeof json !== "string") {
    throw new Error("go sent a put whose body is not a base64 string");
  }
  return json;
}

/** A reply on the fabr socket. */
interface IReply {
  id?: number;
  result?: unknown;
  error?: { message: string };
}

/** @return `json` as a reply on the fabr socket: throws where it is not one. */
function toReply(json: unknown): IReply {
  const { id, result, error } = (typeof json === "object" && json !== null ? json : {}) as Record<string, unknown>;
  if (id !== undefined && typeof id !== "number") {
    throw new Error("the fabr socket sent a reply whose id is not a number");
  }
  if (
    error !== undefined &&
    (typeof error !== "object" || error === null || typeof (error as { message?: unknown }).message !== "string")
  ) {
    throw new Error("the fabr socket sent an error with no message");
  }
  return { ...(id === undefined ? {} : { id }), result, ...(error === undefined ? {} : { error: error as { message: string } }) };
}

/** The namespace of fabr's cache Go's action outputs are kept in. */
const CACHE_NAMESPACE = "go";

/** A file fabr's cache holds, as `cache/get` and `cache/put` answer with it. */
interface ICachedFile {
  hash: string;
  size: number;
  path: string;
}

/** @return `json`, a `cache/get` or `cache/put` result, as the file it names, or undefined for `null`: throws where it is neither. */
function toCachedFile(json: unknown): ICachedFile | undefined {
  if (json === null || json === undefined) {
    return undefined;
  }
  const { hash, size, path: stored } = (typeof json === "object" ? json : {}) as Record<string, unknown>;
  if (typeof hash !== "string" || typeof size !== "number" || typeof stored !== "string") {
    throw new Error("the fabr socket answered a cache request with no file");
  }
  return { hash, size, path: stored };
}

/** A response to `go`. */
interface IResponse {
  ID: number;
  Err?: string;
  KnownCommands?: string[];
  Miss?: boolean;
  OutputID?: string;
  Size?: number;
  DiskPath?: string;
}

/** A connection to the fabr socket: requests by method, answered in turn. */
class FabrConnection {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (result: unknown) => void; reject: (err: Error) => void }>();
  private buffer = Buffer.alloc(0);

  constructor(private readonly socket: net.Socket) {
    socket.on("data", chunk => this.receive(chunk));
    const fail = (): void => {
      for (const { reject } of this.pending.values()) {
        reject(new Error("the fabr socket closed"));
      }
      this.pending.clear();
    };
    socket.on("close", fail);
    socket.on("error", fail);
  }

  /** Send a request and resolve with its result. */
  public request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    this.socket.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  /** Read whole frames from what has arrived, settling their requests. */
  private receive(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const end = this.buffer.indexOf("\r\n\r\n");
      if (end === -1) {
        return;
      }
      const length = Number(/Content-Length: *(\d+)/i.exec(this.buffer.subarray(0, end).toString())?.[1]);
      if (this.buffer.length < end + 4 + length) {
        return;
      }
      const message = toReply(JSON.parse(this.buffer.subarray(end + 4, end + 4 + length).toString()));
      this.buffer = this.buffer.subarray(end + 4 + length);
      const waiting = message.id === undefined ? undefined : this.pending.get(message.id);
      if (waiting !== undefined) {
        this.pending.delete(message.id!);
        if (message.error === undefined) {
          waiting.resolve(message.result);
        } else {
          waiting.reject(new Error(message.error.message));
        }
      }
    }
  }
}

/** Connect to the fabr socket `FABR_SOCKET` names and initialize; undefined where there is none or it refuses. */
async function connect(): Promise<FabrConnection | undefined> {
  const variable = process.env.FABR_SOCKET ?? "";
  const hash = variable.lastIndexOf("#");
  if (hash === -1) {
    return undefined;
  }
  try {
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const opened: net.Socket = net.createConnection(variable.substring(0, hash), () => resolve(opened));
      opened.once("error", reject);
    });
    const connection = new FabrConnection(socket);
    await connection.request("fabr/initialize", { token: variable.substring(hash + 1), client: { name: "fabr-go-cacheprog" } });
    return connection;
  } catch {
    return undefined;
  }
}

/** @return a Go `[]byte`, as JSON writes it (base64), in hex. */
function hexOf(bytes: string | undefined): string {
  return Buffer.from(bytes ?? "", "base64").toString("hex");
}

/** Answer `request` (whose body is `body`, for a `put`) through `fabr`, or keeping nothing where there is none. */
async function answer(fabr: FabrConnection | undefined, request: IRequest, body: Buffer | undefined, tmp: string): Promise<IResponse> {
  const { ID } = request;
  if (request.Command === "get") {
    if (fabr === undefined) {
      return { ID, Miss: true };
    }
    const found = toCachedFile(await fabr.request("cache/get", { namespace: CACHE_NAMESPACE, key: hexOf(request.ActionID) }));
    return found === undefined
      ? { ID, Miss: true }
      : { ID, OutputID: Buffer.from(found.hash, "hex").toString("base64"), Size: found.size, DiskPath: found.path };
  }
  if (request.Command === "put") {
    const file = path.join(tmp, `fabr-go-cacheprog-${process.pid}-${crypto.randomBytes(8).toString("hex")}`);
    fs.writeFileSync(file, body ?? Buffer.alloc(0));
    if (fabr === undefined) {
      return { ID, DiskPath: file };
    }
    const stored = toCachedFile(
      await fabr.request("cache/put", {
        namespace: CACHE_NAMESPACE,
        key: hexOf(request.ActionID),
        file,
        hash: hexOf(request.OutputID),
      })
    );
    if (stored === undefined) {
      throw new Error("fabr stored nothing for the put");
    }
    return { ID, DiskPath: stored.path };
  }
  return { ID, Err: `unknown command ${request.Command}` };
}

async function main(): Promise<void> {
  const tmp = process.env.GOTMPDIR ?? process.cwd();
  const fabr = await connect();
  const write = (response: IResponse): void => {
    process.stdout.write(JSON.stringify(response) + "\n");
  };
  write({ ID: 0, KnownCommands: ["get", "put", "close"] });
  const inFlight = new Set<Promise<void>>();
  const dispatch = (request: IRequest, body?: Buffer): void => {
    const done: Promise<void> = answer(fabr, request, body, tmp)
      .catch((err: Error): IResponse => ({ ID: request.ID, Err: err.message }))
      .then(write)
      .finally(() => inFlight.delete(done));
    inFlight.add(done);
  };
  let awaitingBody: IRequest | undefined;
  /* Each request is followed by a blank line, and a put's body by a newline. */
  for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (line.trim() === "") {
      continue;
    }
    if (awaitingBody !== undefined) {
      const request = awaitingBody;
      awaitingBody = undefined;
      dispatch(request, Buffer.from(toBody(JSON.parse(line)), "base64"));
      continue;
    }
    const request = toRequest(JSON.parse(line));
    if (request.Command === "close") {
      await Promise.all(inFlight);
      write({ ID: request.ID });
      process.exit(0);
    }
    if (request.Command === "put" && (request.BodySize ?? 0) > 0) {
      awaitingBody = request;
    } else {
      dispatch(request);
    }
  }
  await Promise.all(inFlight);
  process.exit(0);
}

main().catch((err: Error) => {
  process.stderr.write(`fabr-go-cacheprog: ${err.message}\n`);
  process.exit(1);
});
