import { EErrorCode } from "@/common/enums/EErrorCode";
import { UtilHttp } from "@/common/utils/UtilHttp";
import { SStorage } from "../schemas/SStorage";

import { and, eq, lt, type SQL } from "drizzle-orm";
import { logger } from "@/infrastructure/logger/logger";
import { UtilDbReferences } from "@/infrastructure/database/UtilDbReferences";
import StorageManager from "@/infrastructure/storage/StorageManager";
import { IApp, IUserApp, ServiceBase } from "bedest-core";
import { EUserRole } from "@f/user/enums/EUserRole";
import { EStorageStatus } from "../enums/EStorageStatus";
import { STORAGE_NAME_MAX } from "../validations/VStorageInput";
import { storageExtensionFor, UtilStorage } from "../utils/UtilStorage";

class ServiceStorage extends ServiceBase<typeof SStorage, string> {
  constructor() {
    super(SStorage);
  }

  /** Only READY files are ever listed or served. */
  protected override getFilters(c: IApp, id?: string): SQL[] {
    return [
      ...super.getFilters(c, id),
      eq(SStorage.status, EStorageStatus.READY),
    ];
  }

  /**
   * Row first (PENDING), then the object, then READY [BUG-03]: a failed
   * object write removes the row, a failed row insert never writes an
   * object. The key extension comes from the MIME type, not the file name.
   */
  async upload(c: IUserApp, file: File, options: { isPublic?: boolean } = {}) {
    // storage_files.name is varchar(255): refuse before writing anything [QLT-11].
    if (file.name.length > STORAGE_NAME_MAX) {
      throw UtilHttp.fail(400, {
        code: EErrorCode.FILE_NAME_TOO_LONG,
        message: `File name is longer than ${STORAGE_NAME_MAX} characters`,
      });
    }
    const key = `${crypto.randomUUID()}.${storageExtensionFor(file.type)}`;

    const res = await super.create(c, {
      name: file.name,
      key: key,
      mimeType: file.type,
      size: file.size,
      status: EStorageStatus.PENDING,
      uploadedBy: c.session.userId,
      isPublic: options.isPublic ?? false,
    });

    try {
      await StorageManager.upload(key, await file.arrayBuffer(), file.type);
    } catch (err) {
      // The row never became READY and its object never existed.
      await c.db
        .delete(SStorage)
        .where(
          and(
            eq(SStorage.id, res.id),
            eq(SStorage.status, EStorageStatus.PENDING),
          ),
        );
      throw err;
    }

    await c.db
      .update(SStorage)
      .set({ status: EStorageStatus.READY })
      .where(eq(SStorage.id, res.id));

    return { id: res.id, key: key };
  }

  /**
   * A file of the caller; `range` is the request's Range header.
   * Needs no session, so a feature with its own access rule (e.g. a share
   * link) can serve files through it.
   */
  async get(c: IApp, id: string, range?: string | null) {
    const fileRecord = await super.getById(c, id, {
      key: SStorage.key,
      mimeType: SStorage.mimeType,
      name: SStorage.name,
      size: SStorage.size,
    });
    return await this.open(fileRecord, range);
  }

  /** A file its owner made public, for visitors without a session. */
  async getPublic(c: IApp, id: string, range?: string | null) {
    const [fileRecord] = await c.db
      .select({
        key: SStorage.key,
        mimeType: SStorage.mimeType,
        name: SStorage.name,
        size: SStorage.size,
      })
      .from(SStorage)
      .where(and(...this.getFilters(c, id), eq(SStorage.isPublic, true)))
      .limit(1);
    if (!fileRecord) {
      throw UtilHttp.fail(404, {
        code: EErrorCode.FILE_NOT_FOUND,
        message: "File not found",
      });
    }
    return await this.open(fileRecord, range);
  }

  private async open<T extends { key: string; size: number }>(
    metadata: T,
    range?: string | null,
  ) {
    // Streamed from the provider; a missing object is a 404 [BUG-18].
    const object = await StorageManager.download(
      metadata.key,
      UtilStorage.parseRange(range, metadata.size),
    );
    if (!object) {
      throw UtilHttp.fail(404, {
        code: EErrorCode.FILE_NOT_FOUND,
        message: "File content not found",
      });
    }
    return { object, metadata };
  }

  /**
   * Only the uploader or an ADMIN/SYSTEM user may delete a file, and never
   * while another row references it (avatar, logo, …) [SEC-26]. Files
   * from before SEC-26 have no uploader: only ADMIN/SYSTEM can delete those.
   */
  async remove(c: IUserApp, id: string) {
    const file = await super.getById(c, id, {
      uploadedBy: SStorage.uploadedBy,
    });

    this.assertCanManage(c, file.uploadedBy, "delete this file");

    if (await this.isReferenced(c, id)) {
      throw UtilHttp.fail(409, {
        code: EErrorCode.FILE_IN_USE,
        message: "File is in use",
      });
    }

    // Soft delete only; the object is removed by the purge job [BUG-03].
    return await super.remove(c, id);
  }

  private assertCanManage(
    c: IUserApp,
    uploadedBy: string | null,
    action: string,
  ) {
    const privileged =
      c.session.isSuperUser || c.session.role === EUserRole.ADMIN;
    if (!privileged && uploadedBy !== c.session.userId) {
      throw UtilHttp.fail(403, {
        code: EErrorCode.FILE_NOT_YOURS,
        message: `Only the uploader or an admin can ${action}`,
      });
    }
  }

  /** Shares a file with everyone, or makes it private again (uploader or ADMIN/SYSTEM). */
  async setPublic(c: IUserApp, id: string, isPublic: boolean) {
    const file = await super.getById(c, id, {
      uploadedBy: SStorage.uploadedBy,
    });
    this.assertCanManage(c, file.uploadedBy, "change this file");
    return await super.update(c, id, { isPublic });
  }

  /**
   * Whether any row points at the file through a foreign key, in the
   * template's tables or in ones the application added.
   */
  private async isReferenced(c: IApp, id: string): Promise<boolean> {
    return await UtilDbReferences.exists(
      c.db,
      await UtilDbReferences.of(c.db, SStorage),
      id,
    );
  }

  /**
   * Hard-deletes the row and its object together: the row first, so a
   * foreign key that still holds it fails before the object is touched, and
   * a failed object delete rolls the row back for the next run.
   */
  private async purge(c: IApp, row: { id: string; key: string }, job: string) {
    try {
      await c.db.transaction(async (tx) => {
        await tx.delete(SStorage).where(eq(SStorage.id, row.id));
        await StorageManager.delete(row.key);
      });
      return true;
    } catch (err) {
      logger.warn({ err, id: row.id }, `${job}: file delete failed`);
      return false;
    }
  }

  /**
   * Job storage.purgeDeleted [FEAT-08]: for files soft-deleted before
   * `olderThan`, delete the row and its object unless another row (even a
   * soft-deleted one) still references it. A failed delete keeps both for
   * the next run.
   */
  async purgeDeleted(c: IApp, olderThan: Date) {
    const rows = await c.db
      .select({ id: SStorage.id, key: SStorage.key })
      .from(SStorage)
      .where(
        and(eq(SStorage.isDeleted, true), lt(SStorage.deletedAt, olderThan)),
      );
    const references = await UtilDbReferences.of(c.db, SStorage);
    let purged = 0;
    for (const row of rows) {
      const referenced = await UtilDbReferences.exists(
        c.db,
        references,
        row.id,
        true,
      );
      if (!referenced && (await this.purge(c, row, "storage.purgeDeleted"))) {
        purged++;
      }
    }
    return { purged };
  }

  /**
   * Job storage.cleanupPending [FEAT-08]: uploads still PENDING after
   * `olderThan` never completed; remove their object (if any) and row.
   */
  async cleanupPending(c: IApp, olderThan: Date) {
    const rows = await c.db
      .select({ id: SStorage.id, key: SStorage.key })
      .from(SStorage)
      .where(
        and(
          eq(SStorage.status, EStorageStatus.PENDING),
          lt(SStorage.createdAt, olderThan),
        ),
      );
    let removed = 0;
    for (const row of rows) {
      if (await this.purge(c, row, "storage.cleanupPending")) {
        removed++;
      }
    }
    return { removed };
  }
}

export default new ServiceStorage();
