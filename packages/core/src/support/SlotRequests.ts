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

import { InvalidParams, InvalidRequest, RequestCancelled } from "./JsonRpc";

/** A request's id: JSON-RPC allows a string or a number. */
export type RequestId = string | number;

/** One `slots/acquire`, from when it is asked until it is released. */
export interface ISlotRequest {
  readonly id: RequestId;
  /** The slots it asks for, at most the table's `maxCount`. */
  readonly count: number;
  /** Whether it asks to go before requests that do not (`ahead`): the work of a process already running. */
  readonly ahead: boolean;
  /** Whether its client holds the slots already (`held`), re-registering them with a server that went away. */
  readonly held: boolean;
  /** The order it was asked in, among the requests of every table of one server. */
  readonly order: number;
  granted: boolean;
}

/**
 * How a server grants the requests of its connections: `ask` takes a request
 * just made, which the server grants with {@link SlotRequests.grant} once it
 * can; `giveBack` takes back the slots of a granted one; `withdraw` drops one
 * not yet granted.
 */
export interface ISlotPolicy<R extends ISlotRequest> {
  ask(request: R): void;
  giveBack(request: R): void;
  withdraw(request: R): void;
}

/** A source of the order requests are asked in, shared by every table of one server. */
export interface IRequestOrder {
  next: number;
}

/**
 * The `slots/*` requests of one connection, by id: what the fabr socket and
 * the slot server both answer the same way. `slots/acquire` is answered once
 * its server grants it; `slots/release` gives a granted request's slots back,
 * or withdraws a waiting one as a cancel (the connection's `$/cancelRequest`)
 * does, answering it as cancelled; ending the connection gives back and
 * withdraws everything. `R` is the server's own request, which `make` makes
 * from the request as read.
 */
export class SlotRequests<R extends ISlotRequest> {
  private readonly requests = new Map<RequestId, { request: R; answer: (result: unknown) => void; refuse: (err: Error) => void }>();
  private ended = false;

  constructor(
    private readonly policy: ISlotPolicy<R>,
    private readonly make: (request: ISlotRequest) => R,
    private readonly order: IRequestOrder = { next: 0 },
    /** The most slots a request is taken as asking for. */
    private readonly maxCount = Number.MAX_SAFE_INTEGER
  ) {}

  /**
   * Take the `slots/acquire` request `id` with `params`, withdrawn where
   * `signal` aborts before it is granted.
   * @return its answer: resolved once granted, rejected as cancelled where withdrawn.
   */
  public acquire(id: RequestId, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (this.requests.has(id)) {
      throw new InvalidRequest(`request ${JSON.stringify(id)} still holds its slots on this connection`);
    }
    const count = params.count ?? 1;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1) {
      throw new InvalidParams("a slot request's count is a whole number, 1 or more");
    }
    return new Promise((answer, refuse) => {
      const request = this.make({
        id,
        count: Math.min(count, this.maxCount),
        ahead: params.ahead === true,
        held: params.held === true,
        order: this.order.next++,
        granted: false,
      });
      this.requests.set(id, { request, answer, refuse });
      signal.addEventListener("abort", () => this.cancel(id));
      this.policy.ask(request);
    });
  }

  /** Answer `slots/release` of request `id`: give back its slots where granted, else withdraw it; nothing where there is none. */
  public release(id: unknown): void {
    const entry = this.requests.get(id as RequestId);
    if (entry?.request.granted) {
      this.requests.delete(entry.request.id);
      this.policy.giveBack(entry.request);
    } else if (entry !== undefined) {
      this.cancel(entry.request.id);
    }
  }

  /** Grant `request` its slots, answering it. */
  public grant(request: R): void {
    const entry = this.requests.get(request.id);
    if (entry?.request === request && !request.granted) {
      request.granted = true;
      entry.answer({});
    }
  }

  /** Give back every granted request's slots and withdraw every other, once, as the connection ends. */
  public end(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    const entries = [...this.requests.values()];
    this.requests.clear();
    for (const { request } of entries) {
      if (request.granted) {
        this.policy.giveBack(request);
      } else {
        this.policy.withdraw(request);
      }
    }
  }

  /** Withdraw request `id` where it is not yet granted, answering it as cancelled. */
  private cancel(id: RequestId): void {
    const entry = this.requests.get(id);
    if (entry === undefined || entry.request.granted) {
      return;
    }
    this.requests.delete(id);
    this.policy.withdraw(entry.request);
    entry.refuse(new RequestCancelled("cancelled"));
  }
}
