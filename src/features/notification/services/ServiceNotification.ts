import { SUser } from "@f/user/schemas/SUser";
import { EUserStatus } from "@f/user/enums/EUserStatus";
import { logger } from "@/infrastructure/logger/logger";
import WsManager from "@/infrastructure/websocket/WsManager";
import { UtilHttp } from "@/common/utils/UtilHttp";
import { UtilCursor } from "@/common/utils/UtilCursor";
import { SNotification } from "../schemas/SNotification";
import { and, count, desc, eq, inArray, lt } from "drizzle-orm";

import { IApp, IUserApp, type TDbOrTx } from "bedest-core";

/** WebSocket event that carries a new notification to its readers. */
export const NOTIFICATION_CREATED = "notification.created";

export interface INotificationInput {
  /** What happened, in the application's own terms ("invoice.paid"). */
  event: string;
  /** What the client needs to write the text and the link, as JSON. */
  payload?: Record<string, unknown>;
  /** Ids of the users to notify. */
  to: string[];
}

/** A stored notification that is not pushed yet. */
interface ICreatedNotification {
  id: string;
  userId: string;
  event: string;
  payload: Record<string, unknown>;
  createdAt: Date | null;
}

class ServiceNotification {
  /**
   * Stores a notification and pushes it to the open clients. Works without
   * a session, so jobs can call it too.
   *
   *   await ServiceNotification.create(c, {
   *     event: "invoice.paid",
   *     payload: { invoiceId },
   *     to: [ownerId],
   *   });
   *
   * Users who cannot read it (unknown, invited, deleted) are left out, not
   * an error. The result has one row per notification written: an empty
   * one means that nobody was notified.
   */
  async create(c: IApp, input: INotificationInput) {
    const created = await this.createInTx(c.db, c.nowDatetime, input);
    this.push(created);
    return created;
  }

  /**
   * `create` as part of a larger transaction. Nothing is pushed: call
   * `push` with the result after the commit, so that nobody is told about
   * something that was rolled back.
   */
  async createInTx(
    tx: TDbOrTx,
    now: Date,
    { event, payload = {}, to }: INotificationInput,
  ): Promise<ICreatedNotification[]> {
    if (to.length === 0) {
      return [];
    }
    const users = await tx
      .select({ id: SUser.id })
      .from(SUser)
      .where(
        and(
          inArray(SUser.id, to),
          eq(SUser.status, EUserStatus.ACTIVE),
          eq(SUser.isDeleted, false),
        ),
      );
    if (users.length === 0) {
      return [];
    }
    return await tx
      .insert(SNotification)
      .values(
        users.map((user) => ({
          userId: user.id,
          event,
          payload,
          createdAt: now,
        })),
      )
      .returning({
        id: SNotification.id,
        userId: SNotification.userId,
        event: SNotification.event,
        payload: SNotification.payload,
        createdAt: SNotification.createdAt,
      });
  }

  /** Sends stored notifications to the open clients; never throws. */
  push(created: ICreatedNotification[]) {
    for (const { userId, ...rest } of created) {
      // The same fields as an item of GET /notifications.
      const item = { ...rest, isRead: false, readAt: null };
      try {
        WsManager.publishToUser(userId, NOTIFICATION_CREATED, item);
      } catch (err) {
        logger.warn({ err, id: item.id }, "notification: push failed");
      }
    }
  }

  async getAll(
    c: IUserApp,
    query: {
      limit: number;
      page: number;
      unreadOnly?: boolean;
      cursor?: string;
    },
  ) {
    const cursor =
      query.cursor === undefined ? undefined : UtilCursor.decode(query.cursor);
    const filters = [
      eq(SNotification.userId, c.session.userId),
      eq(SNotification.isDeleted, false),
    ];

    if (query.unreadOnly) {
      filters.push(eq(SNotification.isRead, false));
    }

    const select = () =>
      c.db
        .select({
          row: {
            id: SNotification.id,
            event: SNotification.event,
            payload: SNotification.payload,
            isRead: SNotification.isRead,
            readAt: SNotification.readAt,
            createdAt: SNotification.createdAt,
          },
          cursorKey: UtilCursor.key(SNotification.createdAt),
        })
        .from(SNotification)
        .orderBy(desc(SNotification.createdAt), desc(SNotification.id))
        .$dynamic();

    // Keyset mode: no COUNT, no OFFSET [PERF-02].
    if (cursor) {
      const rows = await select()
        .where(
          and(
            ...filters,
            UtilCursor.after(SNotification.createdAt, SNotification.id, cursor),
          ),
        )
        .limit(query.limit + 1);
      const { data, nextCursor } = UtilCursor.page(rows, query.limit);
      return { data, meta: { limit: query.limit, nextCursor } };
    }

    const [totalRes] = await c.db
      .select({ count: count() })
      .from(SNotification)
      .where(and(...filters));

    const total = Number(totalRes.count);
    const rows = await select()
      .where(and(...filters))
      .limit(query.limit + 1)
      .offset((query.page - 1) * query.limit);
    const { data, nextCursor } = UtilCursor.page(rows, query.limit);

    return {
      data,
      meta: {
        total,
        page: query.page,
        limit: query.limit,
        totalPages: Math.ceil(total / query.limit),
        nextCursor,
      },
    };
  }

  async markRead(c: IUserApp, id: string) {
    const [existing] = await c.db
      .select({ userId: SNotification.userId })
      .from(SNotification)
      .where(and(eq(SNotification.id, id), eq(SNotification.isDeleted, false)))
      .limit(1);

    if (!existing) {
      throw UtilHttp.fail(404);
    }

    if (existing.userId !== c.session.userId) {
      throw UtilHttp.fail(403);
    }

    await c.db
      .update(SNotification)
      .set({ isRead: true, readAt: c.nowDatetime })
      .where(eq(SNotification.id, id));

    return { success: true };
  }

  async markAllRead(c: IUserApp) {
    await c.db
      .update(SNotification)
      .set({ isRead: true, readAt: c.nowDatetime })
      .where(
        and(
          eq(SNotification.userId, c.session.userId),
          eq(SNotification.isRead, false),
          eq(SNotification.isDeleted, false),
        ),
      );

    return { success: true };
  }

  /**
   * Job notifications.retention [FEAT-08]: soft-deletes notifications
   * created before `olderThan` (NOTIFICATION_RETENTION_DAYS).
   */
  async applyRetention(c: IApp, olderThan: Date) {
    const updated = await c.db
      .update(SNotification)
      .set({ isDeleted: true, deletedAt: c.nowDatetime })
      .where(
        and(
          eq(SNotification.isDeleted, false),
          lt(SNotification.createdAt, olderThan),
        ),
      )
      .returning({ id: SNotification.id });
    return { count: updated.length };
  }
}

export default new ServiceNotification();
