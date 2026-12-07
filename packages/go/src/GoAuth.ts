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
 * Credentials for Go module proxies, as the `go` command finds them by
 * default (`GOAUTH=netrc`): the user's `.netrc`, each entry a `machine` with a
 * `login` and `password`, sent as basic authentication with every https
 * request whose host and path begin with the machine's name.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Computable, Credential, ExecutionContext, PluginKey } from "@fabr-build/core";

/** An entry of a `.netrc`: the prefix of the URLs it applies to, and its login and password. */
export interface NetrcEntry {
  readonly machine: string;
  readonly login: string;
  readonly password: string;
}

/**
 * Read the entries of `text`, a `.netrc`, as `go` reads them: an entry is a
 * `machine` once it has a `login` and a `password`, a `macdef`'s lines are
 * passed over, and reading ends at `default`.
 */
export function parseNetrc(text: string): NetrcEntry[] {
  const entries: NetrcEntry[] = [];
  let machine = "";
  let login = "";
  let password = "";
  let inMacro = false;
  for (const line of text.split("\n")) {
    if (inMacro) {
      inMacro = line !== "";
      continue;
    }
    const fields = line.split(/\s+/).filter(field => field !== "");
    let i = 0;
    for (; i < fields.length - 1; i += 2) {
      const [token, value] = [fields[i], fields[i + 1]];
      if (token === "machine") {
        [machine, login, password] = [value, "", ""];
      } else if (token === "login") {
        login = value;
      } else if (token === "password") {
        password = value;
      } else if (token === "macdef") {
        inMacro = true;
      }
      if (machine !== "" && login !== "" && password !== "") {
        entries.push({ machine, login, password });
        [machine, login, password] = ["", "", ""];
      }
    }
    if (i < fields.length && fields[i] === "default") {
      break;
    }
  }
  return entries;
}

/** @return the path of the user's `.netrc`: `NETRC`, else `_netrc` in the home directory on Windows where there is one, else `.netrc` there. */
function netrcPath(): string {
  const named = process.env.NETRC;
  if (named !== undefined && named !== "") {
    return named;
  }
  const home = os.homedir();
  const legacy = path.join(home, "_netrc");
  return process.platform === "win32" && fs.existsSync(legacy) ? legacy : path.join(home, ".netrc");
}

/** The credentials of a run's Go module proxies: the entries of the user's `.netrc`. */
export class GoAuth {
  /** The entries by machine, the first of each machine's. */
  private readonly entries: ReadonlyMap<string, NetrcEntry>;

  constructor(entries: readonly NetrcEntry[]) {
    const byMachine = new Map<string, NetrcEntry>();
    for (const entry of entries) {
      if (!byMachine.has(entry.machine)) {
        byMachine.set(entry.machine, entry);
      }
    }
    this.entries = byMachine;
  }

  /** Load the user's `.netrc` ({@link netrcPath}); with none, no proxy has credentials. */
  public static load(execution: ExecutionContext): Computable<GoAuth> {
    const file = netrcPath();
    return execution.absFileSource
      .get(file)
      .then(found => found?.readString())
      .then(text => new GoAuth(text === undefined ? [] : parseNetrc(text)));
  }

  /**
   * Make the credential that sends each request with the headers
   * {@link headersFor} gives its URL. It answers a challenge (a 401) with no
   * headers, so the request is not retried.
   */
  public static credential(load: () => Computable<GoAuth>): Credential {
    return {
      authorize: (request, challenge) =>
        challenge !== undefined
          ? Computable.resolve<ReadonlyMap<string, string> | undefined>(undefined)
          : load().then(auth => auth.headersFor(request.url)),
    };
  }

  /**
   * Get the headers a request to `url` is sent with: basic authentication
   * with the login and password of the entry whose machine is the longest
   * prefix of the URL less its `https://` (its host, then each path
   * directory); none where no entry matches, or `url` is not https.
   */
  public headersFor(url: string): ReadonlyMap<string, string> {
    if (!url.startsWith("https://")) {
      return new Map();
    }
    let prefix = url
      .substring("https://".length)
      .replace(/[?#].*$/, "")
      .replace(/\/+$/, "");
    for (;;) {
      const entry = this.entries.get(prefix);
      if (entry !== undefined) {
        return new Map([["authorization", `Basic ${Buffer.from(`${entry.login}:${entry.password}`).toString("base64")}`]]);
      }
      const slash = prefix.lastIndexOf("/");
      if (slash === -1) {
        return new Map();
      }
      prefix = prefix.substring(0, slash);
    }
  }
}

/** The Go plugin's per-run state, held on the ExecutionContext and shared by every GoRepository of the run. */
class GoPluginContext {
  private goAuthMemo?: Computable<GoAuth>;

  constructor(private readonly execution: ExecutionContext) {}

  /** Get the run's Go credentials, reading `.netrc` once per run. */
  public goAuth(): Computable<GoAuth> {
    return (this.goAuthMemo ??= GoAuth.load(this.execution));
  }
}

const GO_PLUGIN_KEY = new PluginKey<GoPluginContext>("@fabr-build/go");

/** Get the run's Go credentials, from the per-run plugin context. */
export function goAuth(execution: ExecutionContext): Computable<GoAuth> {
  return execution.getOrCreatePluginContext(GO_PLUGIN_KEY, () => new GoPluginContext(execution)).goAuth();
}
