import { Elysia, t } from "elysia";
import Context from "@/app/Context";
import ServiceStorage from "../services/ServiceStorage";
import { SStorage } from "../schemas/SStorage";
import { UtilStorage, type TStorageEnv } from "../utils/UtilStorage";
import { UtilRouter, VId, VQuery, VString } from "bedest-core";

/**
 * The storage routes for `env`: the upload schema embeds the allowlist and
 * size limit, so the router is built from the environment explicitly
 * (createRouter / tests) instead of reading it at import [QLT-01].
 */
export const createRouterStorage = (env: TStorageEnv) =>
  new Elysia({
    prefix: "/storage",
    tags: ["Storage"],
  })
    .use(Context.User())
    .post(
      "/upload",
      async ({ body, userRuntime }) => {
        const res = await ServiceStorage.upload(userRuntime, body.file, {
          isPublic: body.isPublic,
        });
        return res;
      },
      {
        body: t.Object({
          // The shared allowlist and size limit [SEC-10].
          file: t.File({
            maxSize: UtilStorage.maxBytes(env),
            type: UtilStorage.allowedTypes(env),
          }),
          // Served without a session at /public/files/:id (default: private).
          isPublic: t.Optional(t.BooleanString()),
        }),
        response: t.Object({
          id: VId,
          key: VString,
        }),
        audit: { entity: "storage" },
      },
    )
    .get(
      "/",
      async ({ query, userRuntime }) => {
        const res = await ServiceStorage.getAll(userRuntime, query, {
          id: SStorage.id,
          name: SStorage.name,
          mimeType: SStorage.mimeType,
          size: SStorage.size,
          isPublic: SStorage.isPublic,
          createdAt: SStorage.createdAt,
        });
        return res;
      },
      {
        query: VQuery,
        response: UtilRouter.defPaginatedSchema(
          t.Object({
            id: VId,
            name: VString,
            mimeType: VString,
            size: t.Number(),
            isPublic: t.Boolean(),
            createdAt: t.Date(),
          }),
        ),
      },
    )
    .patch(
      "/:id",
      async ({ params, body, userRuntime }) => {
        return await ServiceStorage.setPublic(
          userRuntime,
          params.id,
          body.isPublic,
        );
      },
      {
        params: t.Object({ id: VId }),
        body: t.Object({ isPublic: t.Boolean() }),
        response: t.Object({ success: t.Boolean() }),
        audit: { entity: "storage", action: "VISIBILITY_CHANGED" },
      },
    )
    .delete(
      "/:id",
      async ({ params, userRuntime }) => {
        return await ServiceStorage.remove(userRuntime, params.id);
      },
      {
        params: t.Object({ id: VId }),
        audit: { entity: "storage" },
      },
    )
    .get(
      "/:id/download",
      async ({ params, request, userRuntime }) => {
        const { object, metadata } = await ServiceStorage.get(
          userRuntime,
          params.id,
          request.headers.get("range"),
        );
        return UtilStorage.fileResponse(object, metadata, "attachment");
      },
      { params: t.Object({ id: VId }) },
    )
    .get(
      "/:id/view",
      async ({ params, request, userRuntime }) => {
        const { object, metadata } = await ServiceStorage.get(
          userRuntime,
          params.id,
          request.headers.get("range"),
        );
        // Inline only for inline-safe types; always nosniff + sandbox [SEC-10].
        return UtilStorage.fileResponse(object, metadata, "inline");
      },
      { params: t.Object({ id: VId }) },
    );
