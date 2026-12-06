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
 * SSM Parameter Store: reading a parameter with `GetParameter`, a
 * `SecureString` as a secret.
 */

import {
  Computable,
  FabrError,
  FileSet,
  INamespaceMatch,
  IProvenanceStep,
  ISecretRecord,
  isJsonObject,
  MemoryFile,
  Name,
  Namespace,
  parseJson,
  registerProvenanceDescriber,
  registerProvenanceRenderer,
  ResolvedNode,
  SecretFile,
  secure,
  SecureString,
  shownUrl,
  TargetRef,
  TargetSource,
} from "@fabr-build/core";
import { describeServiceError, jsonRequest, postServiceRequest, serviceErrorOf } from "./JsonProtocol";
import { getServiceUrl, IServiceRequest, requestUrl } from "./Signing";
import { getContentKey, IAccountSettings } from "./Types";

/** The name of the SSM service under an account. */
export const SSM_SERVICE = "ssm";

/** Bumped when what is kept for a parameter changes shape. */
const PARAMETER_TAG = "aws:ssm:parameter:1";

/** Provenance kind for a parameter read from SSM. */
const SSM_PROVENANCE = "ssm-parameter";

interface ISsmOrigin extends IProvenanceStep {
  readonly kind: typeof SSM_PROVENANCE;
  /** The account it was read with (`@aws`). */
  readonly account: string;
  /** The parameter's name (`/app/key`). */
  readonly parameter: string;
  readonly version: number;
}

registerProvenanceRenderer<ISsmOrigin>(SSM_PROVENANCE, origin => {
  return [{ message: `read from SSM parameter ${origin.parameter} (version ${origin.version}) with ${origin.account}` }];
});
registerProvenanceDescriber<ISsmOrigin>(SSM_PROVENANCE, step => `ssm:${step.parameter}`);

/** What `GetParameter` answers with, as far as it is read. */
export interface IParameter {
  readonly name: string;
  /** `String`, `StringList` or `SecureString`. */
  readonly type: string;
  readonly value: string;
  readonly version: number;
  readonly arn: string;
}

/** A parameter as a reference names it: its name, then `:` and a version where it names one. */
const SELECTOR = /^(.*?)(?::([1-9][0-9]*))?$/;

/**
 * The SSM Parameter Store of an account (`@aws:ssm`). A name in it is a
 * parameter's (`/app/db/password`), which is read as one file named as the
 * parameter is, without its leading `/` (`app/db/password`). A `SecureString`
 * is a secret ({@link SecretFile}); any other parameter is ordinary content.
 * What is read is kept in the cache's secrets store, and read again once it is
 * a day old or under `--refresh`; a version (`/app/db/password:3`) is never
 * read again once held.
 */
export class SsmParameters implements Namespace, TargetSource {
  /** The name the service is written as (`@aws:ssm`), for messages. */
  private readonly written: string;

  constructor(private readonly account: IAccountSettings) {
    this.written = `${account.name}:${SSM_SERVICE}`;
  }

  /**
   * Get the entry `name` names, which must be literal: the parameter
   * (`/app/ssl/ca.key`), or one version of it (`/app/ssl/ca.key:7`), as the
   * target of that name, version included, the parameter's name selecting its
   * file. Throws where the name carries a marker or names no parameter.
   */
  public getPrefixMatches(name: Name): INamespaceMatch[] {
    const written = `${this.written}:${name.toDisplayString()}`;
    if (name.getMarker() !== undefined) {
      throw new FabrError(`'${written}' is an SSM parameter, not resolved, so an override marker means nothing on it`).withHelp(
        "write the reference without the marker"
      );
    }
    const [, parameter, version] = SELECTOR.exec(name.getLiteralPrefix())!;
    if (
      !/^\/?[A-Za-z0-9_.\-/]+$/.test(parameter) ||
      parameter.endsWith("/") ||
      parameter.includes("//") ||
      (version !== undefined && name.hasGlob())
    ) {
      throw new FabrError(`'${written}' does not name an SSM parameter`).withHelp(
        `name the parameter as it is, without a pattern, as in '${this.written}:/app/db/password', ` +
          `or one version of it, as in '${this.written}:/app/db/password:3'`
      );
    }
    /* The parameter's name selects its file in what the target builds. */
    return [
      {
        name: "",
        retainedPrefix: "",
        rest: name.substring(parameter.startsWith("/") ? 1 : 0, version === undefined ? undefined : parameter.length),
        ref: new TargetRef(this, version === undefined ? parameter : `${parameter}:${version}`),
      },
    ];
  }

  /**
   * Get the node of the parameter the target `name` names, read when its files
   * are wanted: one file named as the parameter is, without its leading `/`,
   * the version it names, which is never read again once held, else the
   * latest.
   */
  public resolvedTarget(name: string): Computable<ResolvedNode> {
    return this.account.context.resolvedTarget(`${this.written}:${name}`, () =>
      Computable.resolve(
        new ResolvedNode({ key: getContentKey(this.account, SSM_SERVICE, name), plain: true, files: () => this.read(name) }, name)
      )
    );
  }

  /** Read what `selector` names (see {@link resolvedTarget}). */
  private read(selector: string): Computable<FileSet> {
    const [, parameter, version] = SELECTOR.exec(selector)!;
    const { context, credentials, region, endpoint, name } = this.account;
    const request = parameterRequest(selector, region, endpoint);
    const cacheKey = secure`${name} ${credentials} ${region} ${endpoint ?? ""} ${selector}`.toUnmaskedString();
    return context
      .fetchSecret(
        cacheKey,
        PARAMETER_TAG,
        `ssm:${selector}`,
        () => this.fetch(request, selector),
        { resource: "parameter", role: "content" },
        version !== undefined
      )
      .then(record => {
        const file = record.secret
          ? new SecretFile(`${this.written}:${selector}`, record.identity, record.value)
          : new MemoryFile(record.value);
        const origin: ISsmOrigin = { kind: SSM_PROVENANCE, account: name, parameter, version: versionOf(record.identity) };
        return new FileSet(new Map([[parameter.replace(/^\//, ""), file]])).withOrigin(origin);
      });
  }

  /** Fetch `parameter` with `GetParameter`, decrypted where it is a `SecureString`. */
  private fetch(request: IServiceRequest & { readonly body: string }, parameter: string): Computable<ISecretRecord> {
    return postServiceRequest(this.account, SSM_SERVICE, request, text => refusal(text, parameter, this.account.name)).then(body => {
      const found = parseJson(body, `the answer from ${shownUrl(requestUrl(request))}`, toParameter);
      return {
        identity: `${found.arn}:${found.version}`,
        secret: found.type === "SecureString",
        value: Buffer.from(found.value, "utf8"),
      };
    });
  }
}

/** Make the `GetParameter` request for `parameter` (a name, or `<name>:<version>`), decrypted: to `endpoint` where there is one, else to SSM in `region`. */
export function parameterRequest(
  parameter: string,
  region: string,
  endpoint?: SecureString
): IServiceRequest & { readonly body: string } {
  return jsonRequest("AmazonSSM.GetParameter", { Name: parameter, WithDecryption: true }, getServiceUrl("ssm", region), endpoint);
}

/** Read a `GetParameter` answer. Throws where it holds no parameter. */
export function toParameter(json: unknown): IParameter {
  const parameter = isJsonObject(json) ? json.Parameter : undefined;
  if (
    !isJsonObject(parameter) ||
    typeof parameter.Name !== "string" ||
    typeof parameter.Type !== "string" ||
    typeof parameter.Value !== "string" ||
    typeof parameter.Version !== "number" ||
    typeof parameter.ARN !== "string"
  ) {
    throw new FabrError("the answer holds no parameter");
  }
  return { name: parameter.Name, type: parameter.Type, value: parameter.Value, version: parameter.Version, arn: parameter.ARN };
}

/** Read the version a kept parameter's identity (`<ARN>:<version>`) ends with. */
function versionOf(identity: string): number {
  return Number(identity.substring(identity.lastIndexOf(":") + 1));
}

/** Make the error for SSM refusing to read `parameter` (a name, or `<name>:<version>`), from its error document `text`. */
function refusal(text: string, parameter: string, account: string): FabrError {
  const error = serviceErrorOf(text);
  if (error.type === "ParameterNotFound") {
    return new FabrError(`SSM has no parameter '${parameter}' in ${account}'s account and region`);
  }
  if (error.type === "ParameterVersionNotFound") {
    return new FabrError(`SSM has no parameter version '${parameter}' in ${account}'s account and region`);
  }
  const refused = new FabrError(`SSM refused to read '${parameter}' (${describeServiceError(error)})`);
  return error.type === "AccessDeniedException"
    ? refused.withHelp("reading a parameter needs ssm:GetParameter, and a SecureString kms:Decrypt on its key")
    : refused;
}
