import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { treaty } from "@elysiajs/eden";
import { Elysia } from "elysia";
import {
  testHeaders,
  test_user,
  test_db,
} from "@/common/tests/TestManager.test";
import DbManager from "@/infrastructure/database/DbManager";
import WsManager from "@/infrastructure/websocket/WsManager";
import ServiceNotification from "../services/ServiceNotification";
import { RouterNotification } from "./RouterNotification";
import { RouterAuth } from "@f/auth/routers/RouterAuth";
import { SNotification } from "../schemas/SNotification";

const api = treaty(RouterNotification);

/**
 * Bun's WebSocket constructor takes `{ headers }` (Bun.WebSocketOptions),
 * but with the default DOM lib TypeScript only sees the browser overload;
 * the guard names the runtime constructor's real signature (no cast).
 */
type TBunWebSocketCtor = new (
  url: string,
  options: Bun.WebSocketOptions,
) => WebSocket;
const isBunWebSocketCtor = (ctor: unknown): ctor is TBunWebSocketCtor =>
  typeof ctor === "function";
const openWebSocket = (url: string, headers: Record<string, string>) => {
  const ctor: unknown = globalThis.WebSocket;
  if (!isBunWebSocketCtor(ctor)) {
    throw new Error("WebSocket is not available");
  }
  return new ctor(url, { headers });
};

describe("RouterNotification", () => {
  let wsUrl: string;
  let serverApp: ReturnType<typeof createApp>;
  let stopApp: () => void;

  const createApp = () =>
    new Elysia().use(RouterNotification).use(RouterAuth).listen(0);

  beforeAll(() => {
    const app = createApp();
    serverApp = app;
    wsUrl = `ws://localhost:${app.server?.port}/notifications/live`;
    stopApp = () => app.stop();
  });

  afterAll(() => {
    if (stopApp) {
      stopApp();
    }
  });

  it("Get empty notifications list initially", async () => {
    const headers = await testHeaders();

    const res = await api.notifications.get({
      headers,
      query: { page: 1, limit: 10 },
    });

    expect(res.status).toBe(200);
    expect(res.data?.data).toHaveLength(0);
    expect(res.data?.meta.total).toBe(0);
  });

  it("Get list of seeded notifications", async () => {
    const headers = await testHeaders();

    await test_db.insert(SNotification).values({
      userId: test_user.id,
      event: "test.event",
      payload: { message: "Hello World" },
    });

    const res = await api.notifications.get({
      headers,
      query: { page: 1, limit: 10 },
    });

    expect(res.status).toBe(200);
    expect(res.data?.data.length).toBeGreaterThanOrEqual(1);
    expect(res.data?.data[0].event).toBe("test.event");
    expect(res.data?.data[0].isRead).toBe(false);
  });

  it("Filter unread notifications", async () => {
    const headers = await testHeaders();

    await test_db.insert(SNotification).values([
      {
        userId: test_user.id,
        event: "unread.event",
        isRead: false,
      },
      {
        userId: test_user.id,
        event: "read.event",
        isRead: true,
        readAt: new Date(),
      },
    ]);

    const res = await api.notifications.get({
      headers,
      query: { page: 1, limit: 10, unreadOnly: true },
    });

    expect(res.status).toBe(200);
    expect(res.data?.data.every((n) => !n.isRead)).toBe(true);
  });

  it("Mark a notification as read", async () => {
    const headers = await testHeaders();

    const [notif] = await test_db
      .insert(SNotification)
      .values({
        userId: test_user.id,
        event: "mark.read.test",
      })
      .returning();

    const patchRes = await api
      .notifications({ id: notif.id })
      .read.patch({}, { headers });

    expect(patchRes.status).toBe(200);
    expect(patchRes.data).toStrictEqual({ success: true });

    const checkRes = await api.notifications.get({
      headers,
      query: { page: 1, limit: 10 },
    });

    const updatedNotif = checkRes.data?.data.find((n) => n.id === notif.id);
    expect(updatedNotif?.isRead).toBe(true);
    expect(updatedNotif?.readAt).not.toBeNull();
  });

  it("Mark all notifications as read", async () => {
    const headers = await testHeaders();

    await test_db.insert(SNotification).values([
      { userId: test_user.id, event: "bulk.1" },
      { userId: test_user.id, event: "bulk.2" },
    ]);

    const patchRes = await api.notifications["read-all"].patch({}, { headers });
    expect(patchRes.status).toBe(200);
    expect(patchRes.data).toStrictEqual({ success: true });

    const checkRes = await api.notifications.get({
      headers,
      query: { page: 1, limit: 10, unreadOnly: true },
    });
    expect(checkRes.data?.meta.total).toBe(0);
  });

  it("Connect to WebSocket and respond to ping", async () => {
    const headers = await testHeaders();

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("WS timeout")), 2000);

      const ws = openWebSocket(wsUrl, headers);

      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data as string);
        if (msg.event === "connected") {
          ws.send(JSON.stringify({ event: "ping" }));
        } else if (msg.event === "pong") {
          clearTimeout(timeout);
          ws.close();
          resolve();
        }
      };

      ws.onerror = () => {
        clearTimeout(timeout);
        reject(new Error("WebSocket error"));
      };
    });
  });

  it("a created notification reaches the open socket of its user", async () => {
    const server = serverApp.server;
    if (!server) {
      throw new Error("The test server is not running");
    }
    WsManager.init(server);
    const ws = openWebSocket(wsUrl, await testHeaders());
    try {
      const received = await new Promise<unknown>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("No notification arrived")),
          3000,
        );
        ws.onmessage = (e) => {
          const msg = JSON.parse(e.data as string);
          if (msg.event === "connected") {
            ServiceNotification.create(
              {
                db: DbManager.get(),
                nowDatetime: new Date(),
              },
              { event: "invoice.paid", to: [test_user.id] },
            ).catch(reject);
          } else {
            clearTimeout(timeout);
            resolve(msg);
          }
        };
      });
      expect(received).toMatchObject({
        event: "notification.created",
        payload: { event: "invoice.paid", payload: {}, isRead: false },
      });
    } finally {
      ws.close();
      WsManager.closeAll();
    }
  });

  it("Unauthenticated WebSocket connection is rejected", async () => {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("WS rejection timeout")),
        2000,
      );

      const ws = new WebSocket(wsUrl);

      ws.onclose = (e) => {
        clearTimeout(timeout);
        expect(e.code).not.toBe(1000);
        resolve();
      };

      ws.onerror = () => {
        clearTimeout(timeout);
        resolve();
      };
    });
  });

  it("WebSocket disconnection on logout (code 1008)", async () => {
    const headers = await testHeaders();

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("WS logout disconnection timeout")),
        3000,
      );

      const ws = openWebSocket(wsUrl, headers);

      let receivedTerminated = false;

      ws.onmessage = async (e) => {
        const msg = JSON.parse(e.data as string);
        if (msg.event === "connected") {
          const authApi = treaty(serverApp);
          const logoutRes = await authApi.auth.logout.post({}, { headers });
          expect(logoutRes.status).toBe(200);
        } else if (msg.event === "session_terminated") {
          receivedTerminated = true;
        }
      };

      ws.onclose = (e) => {
        clearTimeout(timeout);
        expect(e.code).toBe(1008);
        expect(receivedTerminated).toBe(true);
        resolve();
      };

      ws.onerror = () => {
        clearTimeout(timeout);
        reject(new Error("Unexpected WebSocket error"));
      };
    });
  });
});
