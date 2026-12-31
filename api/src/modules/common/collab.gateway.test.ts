import http from "http";
import net, { AddressInfo } from "net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { COLLAB_PATH, initCollabGateway } from "./collab.gateway";

const connection = { handleMessage: vi.fn(), handleClose: vi.fn() };
const handleConnection = vi.fn();

let server: http.Server;
let gateway: ReturnType<typeof initCollabGateway>;
let port: number;

const open = async (path = `${COLLAB_PATH}?file=a.md`) => {
  const client = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((resolve, reject) => {
    client.once("open", resolve);
    client.once("error", reject);
  });
  return client;
};

const openRaw = async (host: string) => {
  const socket = net.connect(port, "127.0.0.1");
  socket.on("error", () => {});
  socket.write(
    [
      `GET ${COLLAB_PATH} HTTP/1.1`,
      `Host: ${host}`,
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Version: 13",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      "\r\n",
    ].join("\r\n"),
  );
  await new Promise((resolve) => socket.once("data", resolve));
  return socket;
};

beforeEach(async () => {
  vi.clearAllMocks();
  handleConnection.mockReturnValue(connection);
  server = http.createServer();
  gateway = initCollabGateway(server, { handleConnection } as never);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  gateway.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

describe("collaboration gateway", () => {
  it("hands messages and the request to the document server", async () => {
    const client = await open();
    client.send(Buffer.from([1, 2, 3]));

    await vi.waitFor(() =>
      expect(connection.handleMessage).toHaveBeenCalledTimes(1),
    );
    expect([...connection.handleMessage.mock.calls[0][0]]).toEqual([1, 2, 3]);
    expect(handleConnection.mock.calls[0][1].url).toContain("?file=a.md");
    client.terminate();
  });

  it("survives a malformed frame and keeps serving others", async () => {
    const bad = await openRaw("localhost");
    // Unmasked client frames are invalid.
    bad.write(Buffer.from([0x82, 0x01, 0x00]));
    await new Promise((resolve) => bad.once("close", resolve));

    const next = await open();
    expect(next.readyState).toBe(WebSocket.OPEN);
    next.terminate();
  });

  it("survives a request with an unusable host header", async () => {
    const bad = await openRaw("not a host");
    await new Promise((resolve) => {
      bad.once("close", resolve);
      bad.end();
    });

    expect(handleConnection).not.toHaveBeenCalled();
    const next = await open();
    expect(next.readyState).toBe(WebSocket.OPEN);
    next.terminate();
  });

  it("asks editors to reconnect when the server stops", async () => {
    const client = await open();
    const closed = new Promise((resolve) => client.once("close", resolve));
    gateway.close();
    expect(await closed).toBe(1012);
  });
});
