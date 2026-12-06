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

import * as http from "node:http";
import { AddressInfo } from "node:net";
import { expect } from "chai";
import {
  Computable,
  Credential,
  holdsNodes,
  INamespaceMatch,
  Name,
  Namespace,
  NamespaceRef,
  parseName,
  SecureString,
  TargetContext,
} from "@fabr-build/core";
import { AwsAccount } from "./AwsAccount";
import { codeArtifactToken, endpointUrl, formatCredential, tokenRequest, toCodeArtifactToken } from "./CodeArtifact";
import { RequestSigner, requestUrl } from "./Signing";

const TYPES = new Map([
  ["ecr", "oci_repository"],
  ["npm", "npm_repository"],
  ["maven", "maven_repository"],
]);

/* A repository that vends a reference written as it is asked for, standing in for another plugin's. */
function stubRef(
  name: string,
  repositoryName?: string
): { name: string; repositoryName?: string; withRepositoryName(written: string): unknown } {
  return { name, repositoryName, withRepositoryName: (written: string) => stubRef(name, written) };
}
const STUB = {
  getPrefixMatches: (name: Name) => [
    { name: name.toUnmaskedString(), retainedPrefix: "", rest: Name.fromLiteral(""), ref: stubRef(name.toUnmaskedString()) },
  ],
  getPublishRef: (name: Name) => stubRef(name.toUnmaskedString()),
};

/** A context recording each repository the account makes: its type, name, url and credential. */
function makingContext(
  made: Array<{ type: string; name: string; url?: string; credential?: Credential }>,
  defined = true
): TargetContext {
  return {
    name: "@aws",
    hasRepositoryType: () => defined,
    makeRepository: (type: string, member: { name: string; url?: Name; credential?: Credential }) => {
      made.push({ type, name: member.name, url: member.url?.toUnmaskedString(), credential: member.credential });
      return Computable.resolve(STUB);
    },
    ...holdsNodes(),
  } as unknown as TargetContext;
}

/** Get the namespace `path` names in `account`, one level at a time, each made as asking for it makes it. */
function namespaceAt(account: AwsAccount, ...path: string[]): Computable<Namespace> {
  return path.reduce(
    (at, part) =>
      at.then(namespace =>
        Computable.resolve(namespace.getPrefixMatches(Name.fromLiteral(part))).then(([match]) => (match.ref as NamespaceRef).namespace)
      ),
    Computable.resolve<Namespace>(account)
  );
}

/** Get what `namespace` answers `name`, written after it, with. */
function matchIn(namespace: Computable<Namespace>, name: string): Computable<INamespaceMatch> {
  return namespace.then(found => Computable.resolve(found.getPrefixMatches(parseName(name))).then(([match]) => match));
}

const failureOf = (outcome: unknown): Promise<Error | undefined> =>
  (outcome as Computable<unknown>).then(
    () => undefined,
    e => e as Error
  ) as unknown as Promise<Error | undefined>;

describe("CodeArtifact's requests", () => {
  it("names a repository's endpoint for a format by its domain, owner and region", () => {
    expect(endpointUrl("acme", "111122223333", "eu-west-2", "npm", "shared").toUnmaskedString()).to.equal(
      "https://acme-111122223333.d.codeartifact.eu-west-2.amazonaws.com/npm/shared/"
    );
    expect(
      endpointUrl("acme", "111122223333", "us-east-1", "maven", "shared", SecureString.of("http://localhost:4566")).toUnmaskedString()
    ).to.equal("http://localhost:4566/maven/shared/");
  });

  it("asks for a domain's token by its name and owner", () => {
    expect(requestUrl(tokenRequest("acme", "111122223333", "eu-west-2")).toUnmaskedString()).to.equal(
      "https://codeartifact.eu-west-2.amazonaws.com/v1/authorization-token?domain=acme&domain-owner=111122223333"
    );
  });

  it("reads the token from the answer", () => {
    expect(toCodeArtifactToken({ authorizationToken: "tok", expiration: 1 })).to.equal("tok");
    expect(() => toCodeArtifactToken({})).to.throw("holds no authorization token");
  });
});

describe("a CodeArtifact domain's token", () => {
  let server: http.Server;
  let endpoint: SecureString;
  const asked: Array<{ url: string; authorization: string }> = [];
  /* How many token requests to refuse before answering. */
  let refusals = 0;
  const saved = { id: process.env.AWS_ACCESS_KEY_ID, secret: process.env.AWS_SECRET_ACCESS_KEY };

  beforeEach(async () => {
    process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    asked.length = 0;
    refusals = 0;
    server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (refusals > 0) {
          refusals--;
          res.writeHead(400).end("{}");
          return;
        }
        asked.push({ url: req.url!, authorization: req.headers.authorization ?? "" });
        res.writeHead(200).end(JSON.stringify({ authorizationToken: `token-${asked.length}` }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    endpoint = SecureString.of(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  });

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const [name, value] of [
      ["AWS_ACCESS_KEY_ID", saved.id],
      ["AWS_SECRET_ACCESS_KEY", saved.secret],
    ] as const) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  const head = { method: "GET", url: "http://x/npm/shared/lodash", headers: new Map<string, string>() };

  it("is fetched once with a signed request, and given as npm sends it, or as Maven does", async () => {
    const token = codeArtifactToken({ signer: new RequestSigner(undefined), region: "eu-west-2", endpoint }, "acme", "111122223333");
    expect(await formatCredential(token, "npm").authorize(head)).to.deep.equal(new Map([["authorization", "Bearer token-1"]]));
    expect(await formatCredential(token, "maven").authorize(head)).to.deep.equal(
      new Map([["authorization", `Basic ${Buffer.from("aws:token-1").toString("base64")}`]])
    );
    expect(asked).to.have.lengthOf(1);
    expect(asked[0].url).to.equal("/v1/authorization-token?domain=acme&domain-owner=111122223333");
    expect(asked[0].authorization).to.match(/^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/eu-west-2\/codeartifact\/aws4_request, /);
  });

  it("is fetched again where a repository no longer accepts it, once for requests challenged together", async () => {
    const token = codeArtifactToken({ signer: new RequestSigner(undefined), region: "eu-west-2", endpoint }, "acme", "111122223333");
    const npm = formatCredential(token, "npm");
    await npm.authorize(head);
    const challenge = { challenges: ['Bearer realm="codeartifact"'] };
    expect(await Promise.all([npm.authorize(head, challenge), npm.authorize(head, challenge)])).to.deep.equal([
      new Map([["authorization", "Bearer token-2"]]),
      new Map([["authorization", "Bearer token-2"]]),
    ]);
    expect(asked).to.have.lengthOf(2);
  });

  it("is fetched again where fetching it failed", async () => {
    const token = codeArtifactToken({ signer: new RequestSigner(undefined), region: "eu-west-2", endpoint }, "acme", "111122223333");
    const npm = formatCredential(token, "npm");
    refusals = 1;
    const failed = await Promise.resolve(npm.authorize(head)).then(
      () => undefined,
      (err: Error) => err
    );
    expect(failed).to.be.instanceOf(Error);
    expect(await npm.authorize(head)).to.deep.equal(new Map([["authorization", "Bearer token-1"]]));
    expect(await npm.authorize(head)).to.deep.equal(new Map([["authorization", "Bearer token-1"]]));
    expect(asked).to.have.lengthOf(1);
  });
});

describe("an account's CodeArtifact repositories", () => {
  it("are made as the type AWS_REPOSITORY_TYPES names for their format, at their endpoint", async () => {
    const made: Array<{ type: string; name: string; url?: string }> = [];
    const account = new AwsAccount({
      name: "@aws",
      context: makingContext(made),
      signer: new RequestSigner(undefined),
      credentials: "profile:default",
      region: "eu-west-2",
      accountId: "123456789012",
      repositoryTypes: TYPES,
    });
    await namespaceAt(account, "codeartifact", "acme", "shared", "npm");
    await namespaceAt(account, "codeartifact", "acme", "shared", "maven");
    expect(made.map(({ type, name, url }) => ({ type, name, url }))).to.deep.equal([
      {
        type: "npm_repository",
        name: "codeartifact:acme:shared:npm",
        url: "https://acme-123456789012.d.codeartifact.eu-west-2.amazonaws.com/npm/shared/",
      },
      {
        type: "maven_repository",
        name: "codeartifact:acme:shared:maven",
        url: "https://acme-123456789012.d.codeartifact.eu-west-2.amazonaws.com/maven/shared/",
      },
    ]);
  });

  it("are publish destinations through the account, the endpoint vending the publish ref", async () => {
    const account = new AwsAccount({
      name: "@aws",
      context: makingContext([]),
      signer: new RequestSigner(undefined),
      credentials: "profile:default",
      region: "eu-west-2",
      accountId: "123456789012",
      repositoryTypes: TYPES,
    });
    const ref = await Computable.resolve(
      new NamespaceRef(account, "@aws").getPublishRef(parseName("codeartifact:acme:shared:npm:pkg:1.0.0"), ":")
    );
    expect([ref.name, ref.repositoryName]).to.deep.equal(["pkg:1.0.0", "@aws:codeartifact:acme:shared:npm"]);
  });

  it("are another account's domain's where the owner is named", async () => {
    const made: Array<{ type: string; name: string; url?: string }> = [];
    const account = new AwsAccount({
      name: "@aws",
      context: makingContext(made),
      signer: new RequestSigner(undefined),
      credentials: "profile:default",
      region: "eu-west-2",
      repositoryTypes: TYPES,
    });
    await namespaceAt(account, "111122223333", "codeartifact", "acme", "shared", "npm");
    expect(made.map(({ name, url }) => ({ name, url }))).to.deep.equal([
      {
        name: "111122223333:codeartifact:acme:shared:npm",
        url: "https://acme-111122223333.d.codeartifact.eu-west-2.amazonaws.com/npm/shared/",
      },
    ]);
  });

  describe("where the account declares no ID", () => {
    let server: http.Server;
    let endpoint: SecureString;
    let answer: { status: number; body: string };
    const asked: Array<{ body: string; authorization: string }> = [];
    const saved = { id: process.env.AWS_ACCESS_KEY_ID, secret: process.env.AWS_SECRET_ACCESS_KEY };

    beforeEach(async () => {
      process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
      process.env.AWS_SECRET_ACCESS_KEY = "secret";
      asked.length = 0;
      answer = {
        status: 200,
        body: '<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Account>444455556666</Account></GetCallerIdentityResult></GetCallerIdentityResponse>',
      };
      server = http.createServer((req, res) => {
        const body: Buffer[] = [];
        req.on("data", chunk => body.push(chunk as Buffer));
        req.on("end", () => {
          asked.push({ body: Buffer.concat(body).toString("utf8"), authorization: req.headers.authorization ?? "" });
          res.writeHead(answer.status).end(answer.body);
        });
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
      endpoint = SecureString.of(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });

    afterEach(async () => {
      await new Promise<void>(resolve => server.close(() => resolve()));
      for (const [name, value] of [
        ["AWS_ACCESS_KEY_ID", saved.id],
        ["AWS_SECRET_ACCESS_KEY", saved.secret],
      ] as const) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    });

    it("are the domains of the account STS says the credentials sign in to, asked once", async () => {
      const made: Array<{ type: string; name: string; url?: string }> = [];
      const account = new AwsAccount({
        name: "@aws",
        context: makingContext(made),
        signer: new RequestSigner(undefined),
        credentials: "profile:default",
        region: "eu-west-2",
        endpoint,
        repositoryTypes: TYPES,
      });
      await namespaceAt(account, "codeartifact", "acme", "shared", "npm");
      await namespaceAt(account, "codeartifact", "acme", "shared", "maven");
      expect(made.map(({ name }) => name)).to.deep.equal(["codeartifact:acme:shared:npm", "codeartifact:acme:shared:maven"]);
      expect(asked).to.have.lengthOf(1);
      expect(asked[0].body).to.equal("Action=GetCallerIdentity&Version=2011-06-15");
      expect(asked[0].authorization).to.match(/^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/eu-west-2\/sts\/aws4_request, /);
    });

    it("are refused where STS will not say, naming the account", async () => {
      answer = { status: 403, body: "" };
      const account = new AwsAccount({
        name: "@aws",
        context: makingContext([]),
        signer: new RequestSigner(undefined),
        credentials: "profile:default",
        region: "us-east-1",
        endpoint,
        repositoryTypes: TYPES,
      });
      expect((await failureOf(namespaceAt(account, "codeartifact", "acme", "shared", "npm")))?.message).to.equal(
        "STS refused to say which account @aws's credentials sign in to (403)"
      );
    });
  });

  it("are refused for a format AWS_REPOSITORY_TYPES names no type for", async () => {
    const account = new AwsAccount({
      name: "@aws",
      context: makingContext([]),
      signer: new RequestSigner(undefined),
      credentials: "profile:default",
      region: "us-east-1",
      accountId: "123456789012",
      repositoryTypes: TYPES,
    });
    expect((await failureOf(namespaceAt(account, "codeartifact", "acme", "shared", "pypi")))?.message).to.equal(
      "AWS_REPOSITORY_TYPES names no repository type for pypi, which '@aws:codeartifact:acme:shared:pypi' is"
    );
  });

  it("are namespaces until the name reaches a format, refused as packages or files", async () => {
    const made: Array<{ type: string; name: string; url?: string }> = [];
    const account = new AwsAccount({
      name: "@aws",
      context: makingContext(made),
      signer: new RequestSigner(undefined),
      credentials: "profile:default",
      region: "us-east-1",
      repositoryTypes: TYPES,
    });
    const shared = (await matchIn(namespaceAt(account, "codeartifact", "acme"), "shared")).ref as NamespaceRef;
    expect(shared).to.be.instanceOf(NamespaceRef);
    expect(shared.refused().message).to.include("names a namespace, not a package or files");
    expect(made).to.deep.equal([]);
  });
});
