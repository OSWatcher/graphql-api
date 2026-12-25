import { IncomingMessage } from "http";
import { Express, Request, Response } from "express";

/**
 * Reverse proxies whose X-Forwarded-For header is believed: anything on a
 * private or loopback address, such as Traefik on the Docker network.
 */
export const TRUSTED_PROXIES = "loopback, uniquelocal";

/** Client address of a WebSocket upgrade, resolved like Express's `req.ip`. */
export const getClientIp = (
    app: Express,
    request: IncomingMessage,
): string | undefined =>
    // Express does the same to every request it handles
    Object.setPrototypeOf(request, app.request).ip;

// Simple in-memory rate limiter
const rateLimiter = new Map<string, { count: number; resetTime: number }>();

// Forget expired clients, or the map would keep every address ever seen
setInterval(() => {
    const now = Date.now();
    for (const [key, { resetTime }] of rateLimiter) {
        if (now > resetTime) rateLimiter.delete(key);
    }
}, 60_000).unref();

export const createRateLimit = (maxRequests: number, windowMs: number) => {
    return (req: Request, res: Response, next: Function) => {
        const now = Date.now();
        const key = req.ip ?? "unknown";

        const clientData = rateLimiter.get(key);

        // Reset window if expired
        if (!clientData || now > clientData.resetTime) {
            rateLimiter.set(key, { count: 1, resetTime: now + windowMs });
            return next();
        }

        // Check if limit exceeded
        if (clientData.count >= maxRequests) {
            return res.status(429).json({
                error: "Too many requests. Please try again later.",
                retryAfter: Math.ceil((clientData.resetTime - now) / 1000),
            });
        }

        // Increment count
        clientData.count++;
        next();
    };
};
