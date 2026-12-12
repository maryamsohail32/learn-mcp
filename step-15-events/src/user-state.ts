// Per-user state in a Durable Object (step 11).
//
// The /mcp handler stays stateless (createMcpHandler, as in every
// step since 04): any copy of the Worker can answer any call, and
// the Worker itself remembers nothing between requests. Two kinds
// of state do not fit that model, and do not belong in Neon either:
//
// - a draft order a user builds over several messages, then
//   reviews and submits;
// - an exact count of write-tool calls in the last minute, for the
//   rate limit (at most 20 per user per minute).
//
// Both need strong consistency per user: two calls in the same
// second must not both read a stale count and slip past the limit,
// and a draft line added in one message must be there in the next.
// Workers KV can be briefly out of date, so it cannot promise that.
// A Durable Object can: one named object per user, every request
// for that name reaches the same object, and its storage reads and
// writes are strongly consistent. Business records still live in
// Neon; the object holds only this small, short-lived state.
//
// The object's name is org:<orgId>:user:<userId>, built by the step
// 07 tenantObjectName helper from the VERIFIED tenant context
// (company and user resolved from the token and D1 on this
// request). No tool accepts an org_id or a user_id, so there is no
// input a model could use to reach another user's object: the same
// user id in two companies names two different objects, and two
// users in one company never share a draft or a counter.
//
// How this file is layered, so the logic is testable without the
// Workers runtime:
//
// - UserStateCore holds all the rules (draft merging, the rate
//   limit window, the 24 hour alarm decision) over an injected
//   storage and clock. The local suite drives it directly with a
//   fake clock, so "24 hours later" and "the 21st call" are exact
//   checks, not sleeps.
// - UserState is the Durable Object class the Worker exports. It is
//   a thin wrapper: it hands the core the object's real storage
//   (ctx.storage) and answers the Worker's internal fetch calls.
//   It deliberately uses the classic fetch style instead of RPC
//   methods, so this file needs no "cloudflare:workers" import and
//   the local test suites can import the real server in Node.
// - UserStateClient is the small interface the tool handlers call.
//   In production it talks to the Durable Object stub; in tests an
//   in-memory registry hands out one core per object name, which
//   exercises the same naming and isolation rules.
//
// Every core operation runs through a one-at-a-time queue. A
// Durable Object is single threaded, but an await in the middle of
// "read the count, add one, save" could let a second call read the
// old count before the first save lands. The queue makes each
// check-and-record atomic, which is the whole point of the limit.
//
// The alarm: every draft change sets (or resets) an alarm 24 hours
// after the change. When the alarm fires, a draft untouched for 24
// hours is cleared; a draft touched since the alarm was set
// reschedules the alarm to 24 hours after its last touch. With no
// requests and no alarm pending, the object simply sleeps: it
// costs nothing and wakes on the next call for its name, with its
// storage intact.

import { tenantObjectName } from "./tenant";
import type { TenantContext } from "./tenant-context";

export const WRITE_LIMIT_PER_MINUTE = 20;
export const RATE_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_LINES = 20;
export const MAX_LINE_QUANTITY = 1000;

/** The Durable Object name for one signed-in user: org:<orgId>:user:<userId>. */
export function userStateObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  return tenantObjectName(ctx, "user", ctx.userId);
}

export interface DraftLine {
  product: string;
  quantity: number;
}

export interface Draft {
  customer: string;
  items: DraftLine[];
  createdAt: number;
  updatedAt: number;
  // Bumped on every change. submit_draft snapshots the revision,
  // creates the order in Neon, then clears the draft only if the
  // revision is still the one it submitted, so a line added while
  // the order was being saved is never silently wiped.
  revision: number;
}

export interface EventSubscription {
  types: ("order.created" | "sales.threshold_reached")[];
  threshold_pkr: number | null;
  last_threshold: { month: string; threshold_pkr: number; month_total_pkr: number; sent_at: string } | null;
}

export interface UserStateData {
  draft: Draft | null;
  // Step 15: this user's event subscription and the last
  // threshold event sent to them, so a crossed month notifies once.
  events: EventSubscription;
  // Timestamps (ms) of allowed write-tool calls still inside the
  // rate window. Refused calls are not recorded, so the retry time
  // in the error stays true instead of sliding forward.
  writes: number[];
}

export interface RateStatus {
  allowed: boolean;
  limit: number;
  // Allowed write calls inside the current window, including this
  // one when it was allowed.
  used: number;
  remaining: number;
  // Set only when refused: whole seconds until the oldest call in
  // the window ages out, and that moment as an ISO timestamp.
  retryAfterSeconds: number | null;
  retryAt: string | null;
}

export interface DraftView {
  has_draft: boolean;
  customer: string | null;
  items: DraftLine[];
  item_count: number;
  total_quantity: number;
  updated_at: string | null;
  expires_at: string | null;
  revision: number | null;
}

// Expected refusals (rate limit, a draft rule) come back as values,
// not exceptions, so the Durable Object fetch protocol can carry
// them as plain JSON and the tool layer can word them for the
// model. Only real failures (storage, network) throw.
export type UserStateResult<T> =
  | ({ ok: true } & T)
  | { ok: false; kind: "rate_limit" | "validation"; error: string; rate?: RateStatus };

export interface AddToDraftInput {
  customer?: string;
  product: string;
  quantity: number;
}

export interface UserStateStorage {
  get(): Promise<UserStateData | null>;
  put(data: UserStateData): Promise<void>;
  setAlarm(atMs: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

function emptyData(): UserStateData {
  return {
    draft: null,
    writes: [],
    events: { types: [], threshold_pkr: null, last_threshold: null },
  };
}

function viewOf(draft: Draft | null): DraftView {
  if (!draft) {
    return {
      has_draft: false,
      customer: null,
      items: [],
      item_count: 0,
      total_quantity: 0,
      updated_at: null,
      expires_at: null,
      revision: null,
    };
  }
  return {
    has_draft: true,
    customer: draft.customer,
    items: draft.items.map((i) => ({ ...i })),
    item_count: draft.items.length,
    total_quantity: draft.items.reduce((sum, i) => sum + i.quantity, 0),
    updated_at: new Date(draft.updatedAt).toISOString(),
    expires_at: new Date(draft.updatedAt + DRAFT_TTL_MS).toISOString(),
    revision: draft.revision,
  };
}

export class UserStateCore {
  private data: UserStateData | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private storage: UserStateStorage,
    private now: () => number = () => Date.now()
  ) {}

  // One operation at a time, in arrival order. A failed operation
  // must not poison the queue for the next caller.
  private run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn, fn);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async load(): Promise<UserStateData> {
    if (!this.data) {
      const stored = await this.storage.get();
      this.data = stored
        ? { ...emptyData(), ...stored, events: { ...emptyData().events, ...(stored.events ?? {}) } }
        : emptyData();
    }
    return this.data;
  }

  private async save(): Promise<void> {
    await this.storage.put(this.data as UserStateData);
  }

  // The rate check, shared by every write tool. It records the
  // call when allowed: checking at the START of the tool means an
  // attempt counts even if the tool later refuses the input, which
  // is what a limit on write-tool CALLS means. The caller saves.
  private checkRate(data: UserStateData, tool: string): RateStatus {
    const now = this.now();
    data.writes = data.writes.filter((t) => now - t < RATE_WINDOW_MS);
    if (data.writes.length >= WRITE_LIMIT_PER_MINUTE) {
      const oldest = Math.min(...data.writes);
      const retryAtMs = oldest + RATE_WINDOW_MS;
      return {
        allowed: false,
        limit: WRITE_LIMIT_PER_MINUTE,
        used: data.writes.length,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((retryAtMs - now) / 1000)),
        retryAt: new Date(retryAtMs).toISOString(),
      };
    }
    data.writes.push(now);
    return {
      allowed: true,
      limit: WRITE_LIMIT_PER_MINUTE,
      used: data.writes.length,
      remaining: WRITE_LIMIT_PER_MINUTE - data.writes.length,
      retryAfterSeconds: null,
      retryAt: null,
    };
  }

  private rateRefusal<T>(tool: string, rate: RateStatus): UserStateResult<T> {
    return {
      ok: false,
      kind: "rate_limit",
      error:
        `Rate limit reached: at most ${rate.limit} write-tool calls per user per minute, ` +
        `and this ${tool} call would be number ${rate.used + 1} inside the last minute. ` +
        `Nothing was written. Wait about ${rate.retryAfterSeconds} second${rate.retryAfterSeconds === 1 ? "" : "s"} ` +
        `(retry after ${rate.retryAt}) and try again. Reading tools are not limited.`,
      rate,
    };
  }

  /** Rate check for an existing write tool (create_order and friends). */
  checkWrite(tool: string): Promise<UserStateResult<{ rate: RateStatus }>> {
    return this.run(async () => {
      const data = await this.load();
      const rate = this.checkRate(data, tool);
      await this.save();
      if (!rate.allowed) return this.rateRefusal(tool, rate);
      return { ok: true as const, rate };
    });
  }

  /** Add one line to the draft, merging a repeat product. Counts as a write call. */
  addToDraft(input: AddToDraftInput): Promise<UserStateResult<{ draft: DraftView; rate: RateStatus }>> {
    return this.run(async () => {
      const data = await this.load();
      const rate = this.checkRate(data, "add_to_draft");
      if (!rate.allowed) {
        await this.save();
        return this.rateRefusal("add_to_draft", rate);
      }
      const product = String(input.product ?? "").trim();
      const customer = input.customer ? String(input.customer).trim() : undefined;
      const fail = async (error: string): Promise<UserStateResult<{ draft: DraftView; rate: RateStatus }>> => {
        await this.save();
        return { ok: false, kind: "validation", error, rate };
      };
      if (!product) {
        return fail("add_to_draft needs a product name, for example Wheat Flour 10kg. The draft is unchanged.");
      }
      if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > MAX_LINE_QUANTITY) {
        return fail(
          `Quantity for ${product} must be a whole number from 1 to ${MAX_LINE_QUANTITY}. The draft is unchanged.`
        );
      }
      const now = this.now();
      if (!data.draft) {
        if (!customer) {
          return fail(
            "This draft has no customer yet. Give the customer name with the first add_to_draft call, " +
              "for example customer Korangi Supplies. Nothing was added."
          );
        }
        data.draft = {
          customer,
          items: [{ product, quantity: input.quantity }],
          createdAt: now,
          updatedAt: now,
          revision: 1,
        };
      } else {
        if (customer && customer.toLowerCase() !== data.draft.customer.toLowerCase()) {
          return fail(
            `Your draft is for ${data.draft.customer}, not ${customer}. A draft holds one customer. ` +
              "Submit it with submit_draft or discard it with clear_draft first, then start the new draft. " +
              "The draft is unchanged."
          );
        }
        const line = data.draft.items.find(
          (i) => i.product.toLowerCase() === product.toLowerCase()
        );
        if (line) {
          if (line.quantity + input.quantity > MAX_LINE_QUANTITY) {
            return fail(
              `Adding ${input.quantity} would take ${line.product} to ${line.quantity + input.quantity}, ` +
                `over the ${MAX_LINE_QUANTITY} maximum for one line. The draft is unchanged.`
            );
          }
          line.quantity += input.quantity;
        } else {
          if (data.draft.items.length >= MAX_DRAFT_LINES) {
            return fail(
              `A draft holds at most ${MAX_DRAFT_LINES} product lines. Submit or clear this draft first. ` +
                "The draft is unchanged."
            );
          }
          data.draft.items.push({ product, quantity: input.quantity });
        }
        data.draft.updatedAt = now;
        data.draft.revision += 1;
      }
      await this.save();
      // Each change pushes the cleanup alarm out to 24 hours after
      // this touch, so only a draft left alone for a full day goes.
      await this.storage.setAlarm(now + DRAFT_TTL_MS);
      return { ok: true as const, draft: viewOf(data.draft), rate };
    });
  }

  /** Read the draft. Read-only: never counted by the rate limit. */
  viewDraft(): Promise<UserStateResult<{ draft: DraftView }>> {
    return this.run(async () => {
      const data = await this.load();
      return { ok: true as const, draft: viewOf(data.draft) };
    });
  }

  /** Discard the draft. Counts as a write call. */
  clearDraft(): Promise<UserStateResult<{ cleared: boolean; draft: DraftView; rate: RateStatus }>> {
    return this.run(async () => {
      const data = await this.load();
      const rate = this.checkRate(data, "clear_draft");
      if (!rate.allowed) {
        await this.save();
        return this.rateRefusal("clear_draft", rate);
      }
      const cleared = data.draft !== null;
      data.draft = null;
      await this.save();
      await this.storage.deleteAlarm();
      return { ok: true as const, cleared, draft: viewOf(null), rate };
    });
  }

  /**
   * Start a submit: rate check, then snapshot the draft. The tool
   * creates the order in Neon from this snapshot and calls
   * finishSubmit only after the order is saved, so a failed order
   * leaves the draft exactly as it was. Counts as a write call.
   */
  beginSubmit(): Promise<
    UserStateResult<{ customer: string; items: DraftLine[]; revision: number; rate: RateStatus }>
  > {
    return this.run(async () => {
      const data = await this.load();
      const rate = this.checkRate(data, "submit_draft");
      await this.save();
      if (!rate.allowed) return this.rateRefusal("submit_draft", rate);
      if (!data.draft || data.draft.items.length === 0) {
        return {
          ok: false,
          kind: "validation",
          error:
            "There is no draft to submit. Build one first with add_to_draft (customer, product, quantity), " +
            "check it with view_draft, then submit_draft.",
          rate,
        };
      }
      return {
        ok: true as const,
        customer: data.draft.customer,
        items: data.draft.items.map((i) => ({ ...i })),
        revision: data.draft.revision,
        rate,
      };
    });
  }

  /** Clear the draft after a saved order, only if it did not change meanwhile. */
  finishSubmit(revision: number): Promise<UserStateResult<{ cleared: boolean; draft: DraftView }>> {
    return this.run(async () => {
      const data = await this.load();
      if (data.draft && data.draft.revision === revision) {
        data.draft = null;
        await this.save();
        await this.storage.deleteAlarm();
        return { ok: true as const, cleared: true, draft: viewOf(null) };
      }
      // The draft changed (or was cleared) while the order was
      // being saved. The order stands; the newer draft stays.
      return { ok: true as const, cleared: false, draft: viewOf(data.draft) };
    });
  }

  /** Read this user's event subscription. Read-only. */
  getEventSubscription(): Promise<UserStateResult<{ subscription: EventSubscription }>> {
    return this.run(async () => {
      const data = await this.load();
      return { ok: true as const, subscription: JSON.parse(JSON.stringify(data.events)) as EventSubscription };
    });
  }

  /** Save this user's event subscription. Counts as a write call. */
  setEventSubscription(
    types: EventSubscription["types"],
    thresholdPkr: number | null
  ): Promise<UserStateResult<{ subscription: EventSubscription; rate: RateStatus }>> {
    return this.run(async () => {
      const data = await this.load();
      const rate = this.checkRate(data, "subscribe_to_events");
      if (!rate.allowed) {
        await this.save();
        return this.rateRefusal("subscribe_to_events", rate);
      }
      data.events.types = [...types];
      data.events.threshold_pkr = thresholdPkr;
      await this.save();
      return {
        ok: true as const,
        subscription: JSON.parse(JSON.stringify(data.events)) as EventSubscription,
        rate,
      };
    });
  }

  /** Record that a threshold event was sent. Internal, not a tool call. */
  markThresholdSent(month: string, thresholdPkr: number, monthTotalPkr: number): Promise<void> {
    return this.run(async () => {
      const data = await this.load();
      data.events.last_threshold = {
        month,
        threshold_pkr: thresholdPkr,
        month_total_pkr: monthTotalPkr,
        sent_at: new Date(this.now()).toISOString(),
      };
      await this.save();
    });
  }

  /**
   * The alarm decision: clear a draft untouched for 24 hours,
   * reschedule for a draft touched since the alarm was set, and do
   * nothing when there is no draft.
   */
  handleAlarm(): Promise<{ cleared: boolean; rescheduled: boolean }> {
    return this.run(async () => {
      const data = await this.load();
      if (!data.draft) return { cleared: false, rescheduled: false };
      const now = this.now();
      if (now - data.draft.updatedAt >= DRAFT_TTL_MS) {
        data.draft = null;
        await this.save();
        await this.storage.deleteAlarm();
        return { cleared: true, rescheduled: false };
      }
      await this.storage.setAlarm(data.draft.updatedAt + DRAFT_TTL_MS);
      return { cleared: false, rescheduled: true };
    });
  }
}

// ---- The client the tool handlers call ----

export interface UserStateClient {
  checkWrite(tool: string): Promise<UserStateResult<{ rate: RateStatus }>>;
  addToDraft(input: AddToDraftInput): Promise<UserStateResult<{ draft: DraftView; rate: RateStatus }>>;
  viewDraft(): Promise<UserStateResult<{ draft: DraftView }>>;
  clearDraft(): Promise<UserStateResult<{ cleared: boolean; draft: DraftView; rate: RateStatus }>>;
  beginSubmit(): Promise<
    UserStateResult<{ customer: string; items: DraftLine[]; revision: number; rate: RateStatus }>
  >;
  finishSubmit(revision: number): Promise<UserStateResult<{ cleared: boolean; draft: DraftView }>>;
  getEventSubscription(): Promise<UserStateResult<{ subscription: EventSubscription }>>;
  setEventSubscription(types: EventSubscription["types"], thresholdPkr: number | null): Promise<UserStateResult<{ subscription: EventSubscription; rate: RateStatus }>>;
  markThresholdSent(month: string, thresholdPkr: number, monthTotalPkr: number): Promise<void>;
}

function clientFromCore(core: UserStateCore): UserStateClient {
  return {
    checkWrite: (tool) => core.checkWrite(tool),
    addToDraft: (input) => core.addToDraft(input),
    viewDraft: () => core.viewDraft(),
    clearDraft: () => core.clearDraft(),
    beginSubmit: () => core.beginSubmit(),
    finishSubmit: (revision) => core.finishSubmit(revision),
    getEventSubscription: () => core.getEventSubscription(),
    setEventSubscription: (types, thresholdPkr) => core.setEventSubscription(types, thresholdPkr),
    markThresholdSent: (month, thresholdPkr, monthTotalPkr) => core.markThresholdSent(month, thresholdPkr, monthTotalPkr),
  };
}

/**
 * Production client: the signed-in user's Durable Object, reached
 * through the USER_STATE binding. The name comes only from the
 * verified tenant context, never from tool input.
 */
export function durableObjectUserState(
  namespace: DurableObjectNamespace,
  ctx: Pick<TenantContext, "orgId" | "userId">
): UserStateClient {
  const stub = namespace.get(namespace.idFromName(userStateObjectName(ctx)));
  async function call<T>(action: string, body: Record<string, unknown>): Promise<T> {
    const response = await stub.fetch(`https://user-state.internal/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = (await response.json().catch(() => null)) as
      | (T & { error?: string })
      | null;
    if (!response.ok || payload === null) {
      throw new Error(
        `Your per-user state object refused the ${action} call (${response.status}): ` +
          `${payload?.error ?? "no detail"}. Nothing was written.`
      );
    }
    return payload;
  }
  return {
    checkWrite: (tool) => call("check-write", { tool }),
    addToDraft: (input) => call("add-to-draft", { ...input }),
    viewDraft: () => call("view-draft", {}),
    clearDraft: () => call("clear-draft", {}),
    beginSubmit: () => call("begin-submit", {}),
    finishSubmit: (revision) => call("finish-submit", { revision }),
    getEventSubscription: () => call("get-event-subscription", {}),
    setEventSubscription: (types, thresholdPkr) => call("set-event-subscription", { types, threshold_pkr: thresholdPkr }),
    markThresholdSent: async (month, thresholdPkr, monthTotalPkr) => {
      await call("mark-threshold-sent", { month, threshold_pkr: thresholdPkr, month_total_pkr: monthTotalPkr });
    },
  };
}

/**
 * A client that fails loudly when the binding is missing, so a
 * misconfigured deploy refuses write tools with a clear message
 * instead of silently keeping drafts in Worker memory (which would
 * lose them and break the limit). Read tools never touch it.
 */
export function missingUserStateClient(): UserStateClient {
  const fail = async (): Promise<never> => {
    throw new Error(
      "The USER_STATE Durable Object binding is not configured on this Worker, so draft and " +
        "rate-limit state has nowhere consistent to live. Add the durable_objects binding and " +
        "migration in wrangler.jsonc and redeploy. Nothing was written."
    );
  };
  return {
    checkWrite: fail,
    addToDraft: fail,
    viewDraft: fail,
    clearDraft: fail,
    beginSubmit: fail,
    finishSubmit: fail,
    getEventSubscription: fail,
    setEventSubscription: fail,
    markThresholdSent: fail,
  };
}

/**
 * Test registry: one in-memory core per object name, with a shared
 * fake clock when one is given. This mirrors the production shape
 * (name in, that user's object out) so isolation checks through
 * the real tools mean the same thing locally as live. It does not
 * prove Durable Object storage or alarms on Cloudflare; only the
 * deployed Worker proves that, and NOTES says so.
 */
export function memoryUserStateRegistry(now?: () => number): {
  forContext(ctx: Pick<TenantContext, "orgId" | "userId">): UserStateClient;
  coreFor(name: string): UserStateCore;
  names(): string[];
} {
  const cores = new Map<string, UserStateCore>();
  const coreFor = (name: string): UserStateCore => {
    let core = cores.get(name);
    if (!core) {
      let stored: UserStateData | null = null;
      core = new UserStateCore(
        {
          get: async () => stored,
          put: async (data) => {
            stored = JSON.parse(JSON.stringify(data)) as UserStateData;
          },
          setAlarm: async () => undefined,
          deleteAlarm: async () => undefined,
        },
        now
      );
      cores.set(name, core);
    }
    return core;
  };
  return {
    forContext: (ctx) => clientFromCore(coreFor(userStateObjectName(ctx))),
    coreFor,
    names: () => [...cores.keys()],
  };
}

// ---- The Durable Object class ----
//
// Exported from the Worker entry (src/index.ts re-exports it) and
// bound as USER_STATE in wrangler.jsonc, with a new_sqlite_classes
// migration. One instance per name (org:<orgId>:user:<userId>);
// Cloudflare routes every call for a name to the same object.

export class UserState {
  private core: UserStateCore;

  constructor(state: DurableObjectState, _env: unknown) {
    const storage = state.storage;
    this.core = new UserStateCore({
      get: async () => (await storage.get<UserStateData>("state")) ?? null,
      put: async (data) => {
        await storage.put("state", data);
      },
      setAlarm: async (atMs) => {
        await storage.setAlarm(atMs);
      },
      deleteAlarm: async () => {
        await storage.deleteAlarm();
      },
    });
  }

  async fetch(request: Request): Promise<Response> {
    const action = new URL(request.url).pathname.replace(/^\//, "");
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    switch (action) {
      case "check-write":
        return Response.json(await this.core.checkWrite(String(body.tool ?? "write tool")));
      case "add-to-draft":
        return Response.json(
          await this.core.addToDraft({
            customer: body.customer ? String(body.customer) : undefined,
            product: String(body.product ?? ""),
            quantity: Number(body.quantity),
          })
        );
      case "view-draft":
        return Response.json(await this.core.viewDraft());
      case "clear-draft":
        return Response.json(await this.core.clearDraft());
      case "begin-submit":
        return Response.json(await this.core.beginSubmit());
      case "finish-submit":
        return Response.json(await this.core.finishSubmit(Number(body.revision)));
      case "get-event-subscription":
        return Response.json(await this.core.getEventSubscription());
      case "set-event-subscription":
        return Response.json(
          await this.core.setEventSubscription(
            (Array.isArray(body.types) ? body.types : []) as EventSubscription["types"],
            body.threshold_pkr === null || body.threshold_pkr === undefined ? null : Number(body.threshold_pkr)
          )
        );
      case "mark-threshold-sent":
        await this.core.markThresholdSent(String(body.month ?? ""), Number(body.threshold_pkr), Number(body.month_total_pkr));
        return Response.json({ ok: true });
      default:
        return Response.json({ error: `Unknown user-state action "${action}".` }, { status: 404 });
    }
  }

  async alarm(): Promise<void> {
    await this.core.handleAlarm();
  }
}
