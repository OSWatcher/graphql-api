import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
    createRateLimit,
    getClientIp,
    TRUSTED_PROXIES,
} from "../src/rate-limit.js";

describe("rate limiting behind a reverse proxy", () => {
    let server: http.Server;
    let url: string;
    const app = express();
    app.set("trust proxy", TRUSTED_PROXIES);
    app.use(createRateLimit(2, 60_000), (_req, res) => {
        res.end();
    });

    beforeEach(async () => {
        // /raw stands for a WebSocket upgrade: Express never sees the request
        server = http.createServer((req, res) =>
            req.url === "/raw"
                ? res.end(getClientIp(app, req))
                : app(req, res),
        );
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(() => {
        server.closeAllConnections();
        server.close();
    });

    const get = (path: string, forwardedFor: string) =>
        fetch(url + path, { headers: { "X-Forwarded-For": forwardedFor } });

    it("counts each visitor separately", async () => {
        const statuses = [];
        for (const ip of ["1.1.1.1", "1.1.1.1", "1.1.1.1", "2.2.2.2"]) {
            statuses.push((await get("/", ip)).status);
        }
        expect(statuses).toEqual([200, 200, 429, 200]);
    });

    it("ignores addresses the visitor put in the header", async () => {
        // The proxy appends the real address to whatever the visitor sent
        const response = await get("/raw", "6.6.6.6, 3.3.3.3");
        expect(await response.text()).toBe("3.3.3.3");
    });
});
