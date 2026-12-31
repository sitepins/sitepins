import express from "express";
import http from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const remote = vi.hoisted(() => ({ url: "", username: "x", password: "y" }));

vi.mock("@/middlewares/rateLimiters", () => ({
  agentGitLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("./agent.auth", () => ({
  AgentAuthError: class extends Error {},
  GIT_READ_TOKEN_PREFIX: "git_",
  authenticateGitReadToken: vi.fn(),
  authenticateRequest: async () => ({ user_id: "u1" }),
}));
vi.mock("./agent.git", () => ({ gitRemoteFor: async () => remote }));
vi.mock("./agent.service", () => ({
  resolveProject: async () => ({ project_id: "p1" }),
}));

import { gitProxyRouter } from "./git-proxy";

let api: http.Server;
let host: http.Server;
let onHost: http.RequestListener;

const listen = async (server: http.Server) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const stop = (server: http.Server) => {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
};

let url: string;

beforeEach(async () => {
  host = http.createServer((req, res) => onHost(req, res));
  remote.url = await listen(host);
  api = http.createServer(express().use("/git", gitProxyRouter));
  url = `${await listen(api)}/git/p1.git/info/refs?service=git-upload-pack`;
});

afterEach(async () => {
  await Promise.all([stop(api), stop(host)]);
});

describe("git clone proxy", () => {
  it("passes the host's response through unchanged", async () => {
    const body = Buffer.from([0, 255, 13, 10, 200]);
    onHost = (_req, res) => res.end(body);
    const response = await fetch(url);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(body);
  });

  it("ends the download when the host drops the connection", async () => {
    onHost = (_req, res) => {
      res.write("partial");
      setTimeout(() => res.destroy(), 20);
    };
    const response = await fetch(url);
    await expect(response.text()).rejects.toThrow();
  });

  it("stops reading from the host when the client leaves", async () => {
    const closed = new Promise<void>((resolve) => {
      onHost = (_req, res) => {
        const timer = setInterval(() => res.write("data"), 5);
        res.on("close", () => {
          clearInterval(timer);
          resolve();
        });
      };
    });
    const controller = new AbortController();
    await fetch(url, { signal: controller.signal });
    controller.abort();
    await closed;
  });

  it("answers 502 when the host can't be reached", async () => {
    await stop(host);
    expect((await fetch(url)).status).toBe(502);
  });
});
