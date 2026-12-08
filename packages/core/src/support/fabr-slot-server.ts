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
 * The slot server's process (SlotServer.ts): started detached by the first
 * run of fabr that finds none, it holds one slot per CPU for every run of
 * fabr this user starts on the host, and exits once nothing has been connected
 * to it for a minute. What it writes goes to its log.
 */

import * as fs from "fs";
import { availableParallelism } from "os";
import { listenForSlots, SlotServer, slotServerPath } from "./SlotServer";

/** How often the server checks that its socket is still the one at its path, in milliseconds. */
const CHECK_MS = 5000;

/** Append `message` to the log, stamped with the time and this process's pid. */
function log(message: string): void {
  process.stderr.write(`${new Date().toISOString()} [${process.pid}] ${message}\n`);
}

/** @return the inode of `file`, or undefined where it is gone. */
function inodeOf(file: string): number | undefined {
  try {
    return fs.statSync(file).ino;
  } catch {
    return undefined;
  }
}

const server = new SlotServer(availableParallelism(), () => {
  log("nothing connected for a minute: exiting");
  process.exit(0);
});
/* The socket to listen at: the one the starting client names, else this user's. */
const socket = process.argv[2] ?? slotServerPath();
listenForSlots(server, socket).then(
  listening => {
    if (listening === undefined) {
      log(`another slot server answers at ${socket}: exiting`);
      process.exit(0);
    }
    log(`listening at ${socket} with ${server.capacity} slots`);
    /* A socket removed or replaced leaves clients starting another server:
     * exit, so that this one's clients join that one. A named pipe goes only
     * with its server. */
    if (process.platform !== "win32") {
      const own = inodeOf(socket);
      setInterval(() => {
        if (inodeOf(socket) !== own) {
          log(`${socket} is no longer this server's: exiting`);
          process.exit(0);
        }
      }, CHECK_MS).unref();
    }
  },
  (err: unknown) => {
    log(`cannot listen at ${socket}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
);
