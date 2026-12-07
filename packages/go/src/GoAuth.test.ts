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
import { GoAuth, parseNetrc } from "./GoAuth";

/** @return the user and password of a basic authorization header, or undefined where there is none. */
function basic(headers: ReadonlyMap<string, string>): string | undefined {
  const header = headers.get("authorization");
  return header === undefined ? undefined : Buffer.from(header.substring("Basic ".length), "base64").toString();
}

describe("parseNetrc", () => {
  it("reads each machine with a login and password, on one line or several", () => {
    expect(parseNetrc("machine a.example login u password p\nmachine b.example\n  login v\n  password q\n")).to.deep.equal([
      { machine: "a.example", login: "u", password: "p" },
      { machine: "b.example", login: "v", password: "q" },
    ]);
  });

  it("passes over a machine missing a login or password, a macro's lines, and everything from default on", () => {
    expect(
      parseNetrc(
        "machine nologin.example password p\n" +
          "macdef init\nmachine hidden.example login x password y\n\n" +
          "machine a.example login u password p\n" +
          "default\n  login d password e\nmachine after.example login z password w\n"
      )
    ).to.deep.equal([{ machine: "a.example", login: "u", password: "p" }]);
  });
});

describe("GoAuth", () => {
  const auth = new GoAuth([
    { machine: "proxy.example", login: "host", password: "1" },
    { machine: "proxy.example/team", login: "team", password: "2" },
    { machine: "proxy.example", login: "later", password: "3" },
  ]);

  it("signs an https request with the entry whose machine is the longest prefix of its host and path", () => {
    expect(basic(auth.headersFor("https://proxy.example/team/example.com/x/@v/list"))).to.equal("team:2");
    expect(basic(auth.headersFor("https://proxy.example/other/@v/list"))).to.equal("host:1");
  });

  it("signs nothing over http, nor a host no entry names", () => {
    expect(auth.headersFor("http://proxy.example/team/x").size).to.equal(0);
    expect(auth.headersFor("https://other.example/x").size).to.equal(0);
  });
});
