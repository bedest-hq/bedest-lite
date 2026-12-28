import { and, desc, eq, gt, isNull, lt, ne, or } from "drizzle-orm";
import { SSession } from "../schemas/SSession";
import { IApp, IUserApp, TDbOrTx } from "bedest-core";
import WsManager from "@/infrastructure/websocket/WsManager";
import { UtilSessionCache } from "../utils/UtilSessionCache";
import { SRevokedRefreshToken } from "../schemas/SRevokedRefreshToken";
import { logger } from "@/infrastructure/logger/logger";

/** lastUsedAt is written at most this often per session [FEAT-05]. */
const LAST_USED_RESOLUTION_MS = 5 * 60 * 1000;

/**
 * How long a rotated refresh token still leads to its session [SEC-09]. A
 * client that lost the answer (dropped connection, closed page) and a second
 * tab that refreshes at the same moment both present the old token honestly.
 */
const ROTATION_GRACE_MS = 30 * 1000;

/** Client metadata stored with a session (truncated to the columns). */
export interface ISessionMeta {
  ip?: string;
  userAgent?: string;
}

const metaColumns = (meta: ISessionMeta = {}) => ({
  ipAddress: meta.ip?.slice(0, 45) ?? null,
  userAgent: meta.userAgent?.slice(0, 512) ?? null,
});

class ServiceSession {
  private cache = new UtilSessionCache(30_000);

  async create(
    c: IApp,
    data: {
      userId: string;
      expiresAt?: Date;
      meta?: ISessionMeta;
    },
  ) {
    const expiresAt =
      data.expiresAt ??
      new Date(c.nowDatetime.getTime() + 7 * 24 * 60 * 60 * 1000);

    const [session] = await c.db
      .insert(SSession)
      .values({
        userId: data.userId,
        createdAt: c.nowDatetime,
        expiresAt,
        lastUsedAt: c.nowDatetime,
        ...metaColumns(data.meta),
      })
      .returning({ id: SSession.id });
    return session;
  }

  /** The active (unexpired) session row, if any. */
  async find(c: IApp, id: string) {
    const [res] = await c.db
      .select({ userId: SSession.userId, expiresAt: SSession.expiresAt })
      .from(SSession)
      .where(and(eq(SSession.id, id), gt(SSession.expiresAt, c.nowDatetime)))
      .limit(1);
    return res;
  }

  async isValid(c: IApp, id: string) {
    return !!(await this.find(c, id));
  }

  /** Access-path check: the local cache, then the database. */
  async isActive(c: IApp, sessionId: string): Promise<boolean> {
    const nowMs = c.nowDatetime.getTime();
    if (this.cache.has(sessionId, nowMs)) {
      return true;
    }

    const session = await this.find(c, sessionId);
    if (!session) {
      return false;
    }
    this.cache.set(sessionId, nowMs, session.expiresAt.getTime());
    await this.touch(c, sessionId);
    return true;
  }

  /**
   * Records use of a session [FEAT-05]. The WHERE clause makes it a no-op
   * unless the last write is older than 5 minutes (no write per request;
   * it only runs when the 30 s session cache misses).
   */
  private async touch(c: IApp, sessionId: string) {
    const threshold = new Date(
      c.nowDatetime.getTime() - LAST_USED_RESOLUTION_MS,
    );
    await c.db
      .update(SSession)
      .set({ lastUsedAt: c.nowDatetime })
      .where(
        and(
          eq(SSession.id, sessionId),
          or(isNull(SSession.lastUsedAt), lt(SSession.lastUsedAt, threshold)),
        ),
      );
  }

  /** The current user's active sessions, newest first [FEAT-05]. */
  async listForUser(c: IUserApp) {
    const rows = await c.db
      .select({
        id: SSession.id,
        createdAt: SSession.createdAt,
        lastUsedAt: SSession.lastUsedAt,
        ipAddress: SSession.ipAddress,
        userAgent: SSession.userAgent,
      })
      .from(SSession)
      .where(
        and(
          eq(SSession.userId, c.session.userId),
          gt(SSession.expiresAt, c.nowDatetime),
        ),
      )
      .orderBy(desc(SSession.createdAt));
    return rows.map((row) => ({
      ...row,
      current: row.id === c.session.sessionId,
    }));
  }

  /**
   * Revokes one of the current user's own sessions and closes its sockets
   * [FEAT-05]; false when no such session exists.
   */
  async revokeOwn(c: IUserApp, id: string): Promise<boolean> {
    const deleted = await c.db
      .delete(SSession)
      .where(and(eq(SSession.id, id), eq(SSession.userId, c.session.userId)))
      .returning({ id: SSession.id });
    if (deleted.length === 0) {
      return false;
    }
    this.markRevoked([id]);
    WsManager.disconnectSession(id);
    return true;
  }

  private markRevoked(sessionIds: string[]) {
    for (const id of sessionIds) {
      this.cache.delete(id);
    }
  }

  /**
   * Atomically rotates a refresh session [SEC-09]: the old row is deleted
   * with `DELETE ... RETURNING` and the new one inserted in the same
   * transaction, so a login never has two sessions. A session id that was
   * rotated away within ROTATION_GRACE_MS leads to the family's current
   * session, if that was not revoked; both holders then share one token, so
   * a thief is still found at the next rotation. After that it is token
   * reuse: every session of the family is revoked. `resolvePrincipal`
   * re-reads the user inside the transaction; `undefined` rejects the refresh.
   */
  async rotate<TPrincipal extends { userId: string }>(
    c: IApp,
    sessionId: string,
    resolvePrincipal: (
      tx: TDbOrTx,
      userId: string,
    ) => Promise<TPrincipal | undefined>,
    meta?: ISessionMeta,
  ): Promise<{ principal: TPrincipal; sessionId: string } | null> {
    const outcome = await c.db.transaction(async (tx) => {
      const [old] = await tx
        .delete(SSession)
        .where(
          and(
            eq(SSession.id, sessionId),
            gt(SSession.expiresAt, c.nowDatetime),
          ),
        )
        .returning({
          userId: SSession.userId,
          familyId: SSession.familyId,
          createdAt: SSession.createdAt,
        });

      if (!old) {
        const [reused] = await tx
          .select({
            familyId: SRevokedRefreshToken.familyId,
            revokedAt: SRevokedRefreshToken.revokedAt,
          })
          .from(SRevokedRefreshToken)
          .where(eq(SRevokedRefreshToken.sessionId, sessionId))
          .limit(1);
        if (!reused) {
          return { kind: "invalid" as const, revoked: [] };
        }

        const ageMs = c.nowDatetime.getTime() - reused.revokedAt.getTime();
        if (ageMs <= ROTATION_GRACE_MS) {
          const [current] = await tx
            .select({ id: SSession.id, userId: SSession.userId })
            .from(SSession)
            .where(
              and(
                eq(SSession.familyId, reused.familyId),
                gt(SSession.expiresAt, c.nowDatetime),
              ),
            )
            .limit(1);
          const principal =
            current && (await resolvePrincipal(tx, current.userId));
          return principal
            ? { kind: "rotated" as const, principal, sessionId: current.id }
            : { kind: "invalid" as const, revoked: [] };
        }

        const family = await tx
          .delete(SSession)
          .where(eq(SSession.familyId, reused.familyId))
          .returning({ id: SSession.id });
        return { kind: "reused" as const, revoked: family.map((r) => r.id) };
      }

      await tx.insert(SRevokedRefreshToken).values({
        sessionId,
        familyId: old.familyId,
        revokedAt: c.nowDatetime,
      });

      const principal = await resolvePrincipal(tx, old.userId);
      if (!principal) {
        return { kind: "invalid" as const, revoked: [] };
      }

      const [fresh] = await tx
        .insert(SSession)
        .values({
          userId: principal.userId,
          familyId: old.familyId,
          // The login time stays; the device data is the latest [FEAT-05].
          createdAt: old.createdAt,
          lastUsedAt: c.nowDatetime,
          ...metaColumns(meta),
          expiresAt: new Date(
            c.nowDatetime.getTime() + 7 * 24 * 60 * 60 * 1000,
          ),
        })
        .returning({ id: SSession.id });

      return { kind: "rotated" as const, principal, sessionId: fresh.id };
    });

    this.markRevoked([sessionId]);

    if (outcome.kind === "rotated") {
      return { principal: outcome.principal, sessionId: outcome.sessionId };
    }

    if (outcome.kind === "reused") {
      logger.warn(
        { sessionId, revokedSessions: outcome.revoked.length },
        "[ServiceSession] Refresh token reuse detected; token family revoked",
      );
      this.markRevoked(outcome.revoked);
      for (const id of outcome.revoked) {
        WsManager.disconnectSession(id);
      }
    }
    return null;
  }

  /** Revokes one session and closes its sockets. */
  async revokeSession(c: IApp, sessionId: string) {
    await c.db.delete(SSession).where(eq(SSession.id, sessionId));
    this.markRevoked([sessionId]);
    WsManager.disconnectSession(sessionId);
  }

  /**
   * Revokes every session of a user (optionally keeping one, e.g. the
   * session that just changed its own password) and closes their sockets.
   */
  async revokeUserSessions(
    c: IApp,
    userId: string,
    opts: { exceptSessionId?: string } = {},
  ) {
    const deleted = await c.db
      .delete(SSession)
      .where(
        and(
          eq(SSession.userId, userId),
          opts.exceptSessionId
            ? ne(SSession.id, opts.exceptSessionId)
            : undefined,
        ),
      )
      .returning({ id: SSession.id });
    const ids = deleted.map((row) => row.id);
    this.markRevoked(ids);
    for (const id of ids) {
      WsManager.disconnectSession(id);
    }
    if (!opts.exceptSessionId) {
      WsManager.disconnectUser(userId);
    }
    return ids.length;
  }

  async cleanExpiredSessions(c: IApp) {
    const deleted = await c.db
      .delete(SSession)
      .where(lt(SSession.expiresAt, c.nowDatetime))
      .returning({ id: SSession.id });
    return { count: deleted.length };
  }

  /**
   * Job tokens.cleanup [FEAT-08]: rotated refresh-token ids are only needed
   * for reuse detection while their refresh token could still be valid
   * (7 days, SEC-09).
   */
  async cleanupRevokedTokens(c: IApp, olderThan: Date) {
    const deleted = await c.db
      .delete(SRevokedRefreshToken)
      .where(lt(SRevokedRefreshToken.revokedAt, olderThan))
      .returning({ id: SRevokedRefreshToken.sessionId });
    return { count: deleted.length };
  }

  async remove(c: IUserApp, id: string) {
    const deleted = await c.db
      .delete(SSession)
      .where(and(eq(SSession.id, id), eq(SSession.userId, c.session.userId)))
      .returning({ id: SSession.id });
    this.markRevoked(deleted.map((row) => row.id));

    return { success: true };
  }

  async removeBySystem(c: IApp, sessionId: string) {
    await c.db.delete(SSession).where(eq(SSession.id, sessionId));
    this.markRevoked([sessionId]);
    return { success: true };
  }

  /** Test hook: forget every cached session. */
  clearCache() {
    this.cache.clear();
  }
}

export default new ServiceSession();
