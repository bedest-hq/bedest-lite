import { EErrorCode } from "@/common/enums/EErrorCode";
import { and, eq, sql } from "drizzle-orm";
import { IApp, IUserApp, TDbOrTx } from "bedest-core";
import { UtilHttp } from "@/common/utils/UtilHttp";
import MailManager from "@/infrastructure/mail/MailManager";
import { MailTemplates } from "@/infrastructure/mail/MailTemplates";
import { EUserTokenType } from "@f/auth/enums/EUserTokenType";
import ServiceUserToken from "@f/auth/services/ServiceUserToken";
import ServiceSession, {
  type ISessionMeta,
} from "@f/session/services/ServiceSession";
import ServiceSystem from "@f/system/services/ServiceSystem";
import ServiceSystemLog from "@f/system/services/ServiceSystemLog";
import { SUser } from "../schemas/SUser";
import { EUserRole } from "../enums/EUserRole";
import { EUserStatus } from "../enums/EUserStatus";
import { UtilEmail } from "../utils/UtilEmail";
import { UtilUserPolicy } from "../utils/UtilUserPolicy";

/** An invitation link is valid for 7 days [FEAT-06]. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** A password nobody knows: INVITED users cannot log in anyway. */
const unusablePasswordHash = () =>
  Bun.password.hash(
    Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
      "base64url",
    ),
  );

class ServiceInvite {
  /**
   * Creates an INVITED user with a 7-day INVITE token and e-mails the link,
   * inside the caller's transaction [FEAT-06]. The e-mail is the last step:
   * when it cannot be sent, the user and the token roll back and the call
   * can simply be repeated. An e-mail of an INVITED user re-invites (new
   * token, earlier links stop working); any other active account is a 409.
   */
  async inviteInTx(
    tx: TDbOrTx,
    now: Date,
    data: { email: string; role: EUserRole; name?: string },
  ): Promise<string> {
    const email = UtilEmail.normalize(data.email);
    const name = data.name ?? email.slice(0, email.indexOf("@"));

    const [existing] = await tx
      .select({ id: SUser.id, status: SUser.status })
      .from(SUser)
      .where(
        and(sql`lower(${SUser.email}) = ${email}`, eq(SUser.isDeleted, false)),
      )
      .limit(1);

    let userId: string;
    if (existing) {
      if (existing.status !== EUserStatus.INVITED) {
        throw UtilHttp.fail(409, {
          code: EErrorCode.EMAIL_TAKEN,
          message: "A user with this e-mail already exists",
        });
      }
      await tx
        .update(SUser)
        .set({ role: data.role, name, updatedAt: now })
        .where(eq(SUser.id, existing.id));
      userId = existing.id;
    } else {
      const [created] = await tx
        .insert(SUser)
        .values({
          email,
          name,
          role: data.role,
          status: EUserStatus.INVITED,
          password: await unusablePasswordHash(),
          createdAt: now,
        })
        .returning({ id: SUser.id });
      if (!created) {
        throw UtilHttp.fail(500);
      }
      userId = created.id;
    }

    const token = await ServiceUserToken.issue(tx, {
      userId,
      type: EUserTokenType.INVITE,
      ttlMs: INVITE_TTL_MS,
      now,
    });
    await MailManager.send(
      MailTemplates.invitation(
        email,
        MailManager.link("/accept-invite", token),
        INVITE_TTL_MS / (24 * 60 * 60 * 1000),
      ),
    );
    return userId;
  }

  /** POST /user/invite [FEAT-06]: ADMIN/SYSTEM, role policy [SEC-12]. */
  async invite(
    c: IUserApp,
    data: { email: string; role: EUserRole; name?: string },
  ) {
    if (!UtilUserPolicy.canGrantRole(c.session.role, data.role)) {
      throw UtilHttp.fail(403);
    }
    const id = await c.db.transaction((tx) =>
      this.inviteInTx(tx, c.nowDatetime, data),
    );
    return { id };
  }

  /**
   * POST /auth/invite/accept [FEAT-06]: a single-use INVITE token makes
   * the user ACTIVE with the chosen name and password and opens a session
   * (the router sets the cookies). INVITE_ACCEPTED is audited.
   */
  async accept(
    c: IApp,
    data: { token: string; name: string; password: string },
    meta: ISessionMeta,
  ) {
    if (await ServiceSystem.getMaintenance(c)) {
      throw UtilHttp.fail(503, { code: EErrorCode.MAINTENANCE });
    }

    const user = await c.db.transaction(async (tx) => {
      const owner = await ServiceUserToken.consume(
        tx,
        data.token,
        EUserTokenType.INVITE,
        c.nowDatetime,
      );
      if (!owner) {
        return null;
      }
      const [row] = await tx
        .update(SUser)
        .set({
          name: data.name,
          password: await Bun.password.hash(data.password),
          status: EUserStatus.ACTIVE,
          updatedAt: c.nowDatetime,
        })
        .where(
          and(
            eq(SUser.id, owner.userId),
            eq(SUser.isDeleted, false),
            eq(SUser.status, EUserStatus.INVITED),
          ),
        )
        .returning({ id: SUser.id, role: SUser.role });
      return row ?? null;
    });

    if (!user) {
      throw UtilHttp.fail(400, {
        code: EErrorCode.INVALID_INVITATION,
        message: "Invalid or expired invitation",
      });
    }

    const session = await ServiceSession.create(c, { userId: user.id, meta });
    await ServiceSystemLog.logEvent(c.db, {
      userId: user.id,
      action: "INVITE_ACCEPTED",
      entity: "user",
      entityId: user.id,
      payload: {},
    });

    return { userId: user.id, sessionId: session.id, role: user.role };
  }
}

export default new ServiceInvite();
