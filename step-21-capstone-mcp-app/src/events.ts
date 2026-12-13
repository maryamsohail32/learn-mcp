// Sales events (step 15): the server tells the client when
// something happens, instead of the model asking every hour.
//
// Two events, small payloads, IDs not records:
// - order.created: order_id, customer name, total, order_date.
//   Never full personal data: no email, no address, no items list.
// - sales.threshold_reached: month, month total, threshold. Fired
//   once per month and threshold for a subscribed user, when an
//   order takes (or first shows) the month at or over the
//   threshold the user subscribed with, or the company settings
//   sales_threshold when they gave none.
//
// How delivery works, honestly: the Events extension
// (io.modelcontextprotocol/events) is beta. As of the step README
// (Nov 2026 client matrix) Claude has no Events support yet and
// ChatGPT is webhook-only, so no client is promised a push here.
// The server declares the extension, answers events/list and
// events/subscribe for clients that speak it, records every event
// in Neon (migration 0012) and publishes it through the
// sales-events Queue so a slow consumer never blocks create_order.
// The queue consumer re-checks the tenant envelope and membership,
// then marks the event delivered; redelivery is a no-op because
// (org_id, event_id) names the event forever. list_recent_events
// is the poll fallback every client can use today, and it returns
// only the caller's company events, filtered to their subscription
// when they have one.
//
// Subscriptions and the last threshold sent live in the user's
// UserState Durable Object (step 11), named from the verified
// context, so one company's subscription can never name another
// company's events. The event rows live in the company's own
// database under forced row-level security, like every business
// row since step 06.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { num } from "./db";
import { createTenantDataLayer, type TenantDataLayer, type TenantPools } from "./router";
import { makeEnvelope, type TenantEnvelope } from "./tenant";
import type { MembershipStore, TenantContext } from "./tenant-context";
import type { UserStateClient } from "./user-state";

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const EVENT_QUEUE_NAME = "sales-events";
export const EVENT_DLQ_NAME = "sales-events-dlq";
export const EVENT_TYPES = ["order.created", "sales.threshold_reached"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export class EventValidationError extends Error {}

export interface SalesEvent {
  event_id: string;
  type: EventType;
  created_at: string;
  payload: Record<string, unknown>;
  delivered: boolean;
}

export interface EventMessage {
  envelope: TenantEnvelope;
  eventId: string;
  type: EventType;
}

export interface EventQueue {
  send(message: EventMessage): Promise<void>;
}

export function memoryEventQueue(): EventQueue & { messages: EventMessage[] } {
  const messages: EventMessage[] = [];
  return {
    messages,
    async send(message) {
      messages.push(JSON.parse(JSON.stringify(message)) as EventMessage);
    },
  };
}

export function missingEventQueue(): EventQueue {
  return {
    async send() {
      throw new EventValidationError(
        "The sales-events queue is not bound to this Worker. Create the queues " +
          "(npx wrangler queues create sales-events and npx wrangler queues create sales-events-dlq), " +
          "check wrangler.jsonc, and deploy again."
      );
    },
  };
}

function newEventId(): string {
  return `evt-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export interface OrderCreatedInput {
  /** Optional deterministic id (bulk import rows) so a retried emit dedupes on (org_id, event_id). */
  event_id?: string;
  order_id: string;
  customer: string;
  total: number;
  order_date: string;
}

export interface EventService {
  /** Record order.created, publish it, then check the threshold. Never throws into the order path. */
  onOrderCreated(ctx: TenantContext, order: OrderCreatedInput): Promise<{ emitted: SalesEvent[]; note: string }>;
  listRecent(ctx: TenantContext, limit: number): Promise<{ events: SalesEvent[]; subscribed: boolean; types: EventType[] }>;
  subscribe(ctx: TenantContext, types: EventType[], thresholdPkr?: number): Promise<{ types: EventType[]; threshold_pkr: number | null }>;
}

export function createEventService(deps: {
  data: TenantDataLayer;
  queue: EventQueue;
  userState: UserStateClient;
  settingsThreshold: () => Promise<number>;
}): EventService {
  const { data, queue, userState } = deps;

  async function record(
    ctx: TenantContext,
    type: EventType,
    payload: Record<string, unknown>,
    fixedEventId?: string
  ): Promise<SalesEvent> {
    const eventId = fixedEventId ?? newEventId();
    const rows = await data.run((tx) =>
      tx.query(
        `INSERT INTO sales_events (org_id, event_id, event_type, payload, created_by)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (org_id, event_id) DO NOTHING
         RETURNING event_id, event_type, payload, created_at, delivered_at`,
        [ctx.orgId, eventId, type, JSON.stringify(payload), ctx.userId]
      )
    );
    const row = rows[0] ?? {};
    const event: SalesEvent = {
      event_id: String(row.event_id ?? eventId),
      type,
      created_at: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
      payload,
      delivered: Boolean(row.delivered_at),
    };
    // Publish through the queue so delivery work never blocks the
    // tool call. If the queue is unavailable the row is already
    // recorded and list_recent_events still returns it; the note
    // in the tool answer says so instead of failing the order.
    await queue.send({ envelope: makeEnvelope(ctx), eventId: event.event_id, type });
    return event;
  }

  return {
    async onOrderCreated(ctx, order) {
      const emitted: SalesEvent[] = [];
      const notes: string[] = [];
      try {
        emitted.push(
          await record(ctx, "order.created", {
            order_id: order.order_id,
            customer: order.customer,
            total_pkr: order.total,
            order_date: order.order_date,
          }, order.event_id)
        );
      } catch (error) {
        notes.push(
          `order.created event could not be published (${error instanceof Error ? error.message : String(error)}); the order itself is saved.`
        );
        return { emitted, note: notes.join(" ") };
      }
      try {
        const sub = await userState.getEventSubscription();
        const wantsThreshold =
          sub.ok && sub.subscription.types.includes("sales.threshold_reached");
        if (wantsThreshold) {
          const threshold =
            sub.subscription.threshold_pkr ?? (await deps.settingsThreshold());
          const month = order.order_date.slice(0, 7);
          const rows = await data.run((tx) =>
            tx.query(
              `SELECT COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total
               FROM orders o JOIN order_items oi
                 ON oi.org_id = o.org_id AND oi.order_id = o.order_id
               WHERE o.org_id = $1 AND to_char(o.order_date, 'YYYY-MM') = $2`,
              [ctx.orgId, month]
            )
          );
          const monthTotal = num(rows[0]?.total);
          const last = sub.subscription.last_threshold;
          const alreadySent =
            last !== null && last.month === month && last.threshold_pkr === threshold;
          if (threshold > 0 && monthTotal >= threshold && !alreadySent) {
            emitted.push(
              await record(ctx, "sales.threshold_reached", {
                month,
                month_total_pkr: monthTotal,
                threshold_pkr: threshold,
              })
            );
            await userState.markThresholdSent(month, threshold, monthTotal);
          }
        }
      } catch (error) {
        notes.push(
          `Threshold check could not run (${error instanceof Error ? error.message : String(error)}); the order and its event are saved.`
        );
      }
      return { emitted, note: notes.join(" ") };
    },

    async listRecent(ctx, limit) {
      const capped = Math.max(1, Math.min(50, Math.floor(limit) || 10));
      const sub = await userState.getEventSubscription();
      const types: EventType[] =
        sub.ok && sub.subscription.types.length > 0
          ? sub.subscription.types
          : [...EVENT_TYPES];
      const rows = await data.run((tx) =>
        tx.query(
          `SELECT event_id, event_type, payload, created_at, delivered_at
           FROM sales_events
           WHERE org_id = $1 AND event_type = ANY($2::text[])
           ORDER BY created_at DESC, event_id DESC
           LIMIT $3`,
          [ctx.orgId, types, capped]
        )
      );
      return {
        subscribed: sub.ok && sub.subscription.types.length > 0,
        types,
        events: rows.map((row) => ({
          event_id: String(row.event_id),
          type: String(row.event_type) as EventType,
          created_at: new Date(String(row.created_at)).toISOString(),
          payload:
            typeof row.payload === "string"
              ? (JSON.parse(row.payload) as Record<string, unknown>)
              : (row.payload as Record<string, unknown>),
          delivered: Boolean(row.delivered_at),
        })),
      };
    },

    async subscribe(ctx, types, thresholdPkr) {
      const clean = [...new Set(types)].filter((t): t is EventType =>
        (EVENT_TYPES as readonly string[]).includes(t)
      );
      if (clean.length === 0) {
        throw new EventValidationError(
          `Subscribe to at least one event type: ${EVENT_TYPES.join(" or ")}. Nothing was changed.`
        );
      }
      if (
        thresholdPkr !== undefined &&
        (!Number.isFinite(thresholdPkr) || thresholdPkr < 0 || thresholdPkr > 1_000_000_000_000)
      ) {
        throw new EventValidationError(
          "threshold_pkr must be a number from 0 to 1000000000000. Nothing was changed."
        );
      }
      const result = await userState.setEventSubscription(clean, thresholdPkr ?? null);
      if (!result.ok) throw new EventValidationError(result.error);
      return { types: result.subscription.types, threshold_pkr: result.subscription.threshold_pkr };
    },
  };
}

// The queue consumer: re-check envelope and membership at run
// time, then mark delivered. Redelivery updates the same row and
// changes nothing else, which is the deduplication rule in action.
// A malformed message or a removed starter is acked and ignored,
// never retried forever; a database error throws so the queue
// retries and finally dead-letters.
export async function processEventMessage(
  deps: { store: MembershipStore; pools: TenantPools },
  message: unknown
): Promise<{ kind: "delivered" | "ignored" | "refused"; detail: string }> {
  const msg = message as Partial<EventMessage> | null;
  if (
    !msg ||
    typeof msg.eventId !== "string" ||
    !msg.envelope ||
    typeof msg.envelope.orgId !== "string" ||
    typeof msg.envelope.userId !== "string" ||
    !(EVENT_TYPES as readonly string[]).includes(String(msg.type))
  ) {
    return { kind: "ignored", detail: "malformed event message ignored" };
  }
  const memberships = await deps.store.listMemberships(msg.envelope.userId);
  const membership = memberships.find((m) => m.orgId === msg.envelope!.orgId);
  if (!membership) {
    return {
      kind: "refused",
      detail: "event starter is no longer a member of the envelope company; not delivered",
    };
  }
  const route = (await deps.store.findRoute(msg.envelope.orgId)) ?? {
    tier: "shared" as const,
    bindingName: "HYPERDRIVE",
  };
  const ctx: TenantContext = {
    orgId: membership.orgId,
    orgName: membership.orgName,
    userId: msg.envelope.userId,
    userName: "",
    userEmail: "",
    role: membership.role === "admin" ? "admin" : "member",
    tier: route.tier,
    bindingName: route.bindingName,
    requestId: msg.envelope.requestId ?? "event-consumer",
  };
  const data = createTenantDataLayer(ctx, deps.pools);
  const rows = await data.run((tx) =>
    tx.query(
      `UPDATE sales_events SET delivered_at = COALESCE(delivered_at, now())
       WHERE org_id = $1 AND event_id = $2
       RETURNING event_id`,
      [ctx.orgId, msg.eventId]
    )
  );
  if (rows.length === 0) {
    return { kind: "ignored", detail: "event row not found for this company; nothing delivered" };
  }
  return { kind: "delivered", detail: `event ${msg.eventId} marked delivered` };
}

// Extension face for clients that speak Events: declare the
// capability and answer events/subscribe and events/list from the
// same service the fallback tools use, bound to the verified
// tenant context. The SDK has no Events extension yet, so these
// are custom request handlers, as with Tasks in step 14.
export function registerEvents(
  server: McpServer,
  ctx: TenantContext,
  events: EventService
): void {
  server.server.registerCapabilities({
    extensions: { [EVENTS_EXTENSION]: {} },
  } as never);
  const params = z.any();
  const result = z.any();
  server.server.setRequestHandler(
    "events/subscribe",
    { params, result },
    async (p: { types?: string[]; threshold_pkr?: number }) => {
      const sub = await events.subscribe(
        ctx,
        (p.types ?? [...EVENT_TYPES]) as EventType[],
        p.threshold_pkr
      );
      return { subscribed: true, types: sub.types, threshold_pkr: sub.threshold_pkr } as never;
    }
  );
  server.server.setRequestHandler(
    "events/list",
    { params, result },
    async (p: { limit?: number }) => {
      const listed = await events.listRecent(ctx, p.limit ?? 10);
      return {
        events: listed.events.map((e) => ({
          eventId: e.event_id,
          type: e.type,
          createdAt: e.created_at,
          payload: e.payload,
        })),
      } as never;
    }
  );
}
