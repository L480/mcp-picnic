import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import express, { Request, Response, NextFunction } from "express"
import cors from "cors"
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js"
import {
  mcpAuthRouter,
  getOAuthProtectedResourceMetadataUrl,
} from "@modelcontextprotocol/sdk/server/auth/router.js"
// Pulls in the `Request.auth` type augmentation from the SDK's bearer-auth middleware.
import "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js"
import { BaseTransportServer } from "./base.js"
import { TransportError, ErrorCode, ErrorUtils } from "../types/errors.js"
import { createRateLimitMiddleware, normalizeIp, RateLimitConfig } from "../utils/rate-limiter.js"
import { StaticTokenOAuthProvider } from "./oauth-provider.js"
import { randomUUID, timingSafeEqual } from "crypto"
import { TrustProxySetting } from "../utils/trust-proxy.js"

/**
 * Configuration options for the HTTP server
 */
export interface StreamableHttpServerOptions {
  port?: number
  host?: string
  authToken?: string
  authHeaderName?: string
  /**
   * Wrap `authToken` in an OAuth 2.1 flow so OAuth-only clients (such as
   * Claude's custom connectors) can authenticate. Defaults to `true` when an
   * `authToken` is provided.
   */
  oauthEnabled?: boolean
  /**
   * Public base URL the server is reachable at (e.g. `https://picnic.example.com`).
   * Used as the OAuth issuer; must be HTTPS unless the host is localhost.
   */
  publicUrl?: string
  /**
   * Path to a file where the OAuth provider persists registered clients and
   * issued tokens, so Claude's custom connector stays authenticated across
   * server restarts. Omit to keep OAuth state in memory only (the client will
   * have to redo the OAuth flow whenever the process restarts).
   */
  oauthStateFile?: string
  corsOptions?: cors.CorsOptions
  rateLimitConfig?: RateLimitConfig
  /**
   * Express `trust proxy` setting. Set this when running behind a reverse proxy so `req.ip`
   * (used for rate limiting and logging) comes from `X-Forwarded-For`. Unset trusts no proxy.
   */
  trustProxy?: TrustProxySetting
  requestTimeoutMs?: number
  maxRequestSizeBytes?: number
  enableRequestLogging?: boolean
  maxConcurrentSessions?: number
  /**
   * How long an idle MCP session is kept alive before it is cleaned up.
   * Refreshed on every request the session receives. Defaults to `0`, which
   * disables idle expiry entirely and keeps sessions open indefinitely
   * (until the client disconnects or the process restarts). Set to a
   * positive number of milliseconds to expire idle sessions instead.
   */
  sessionTimeoutMs?: number
}

/**
 * Class to handle HTTP server setup and configuration using the official MCP StreamableHTTP transport
 */
export class StreamableHttpServer extends BaseTransportServer {
  private app: express.Application
  // @ts-expect-error - This property will be initialized in the start() method
  private server: import("http").Server
  private port: number
  private host: string
  private options: StreamableHttpServerOptions
  private rateLimiter?: ReturnType<typeof createRateLimitMiddleware>
  private transports: Record<string, StreamableHTTPServerTransport> = {}
  private sessionTimeouts = new Map<string, NodeJS.Timeout>()
  private oauthProvider?: StaticTokenOAuthProvider
  private resourceMetadataUrl?: string
  /** Client IP that created each session, used to bind session rate-limit buckets. */
  private sessionClientIps = new Map<string, string>()

  /**
   * Create a new HTTP server for MCP over HTTP
   *
   * @param options Configuration options
   */
  constructor(options: StreamableHttpServerOptions = {}) {
    super()
    this.options = {
      port: 3000,
      host: "localhost",
      authHeaderName: "x-mcp-token",
      oauthEnabled: true,
      corsOptions: { origin: "*" },
      rateLimitConfig: { windowMs: 15 * 60 * 1000, maxRequests: 100, skipPaths: ["/health"] },
      requestTimeoutMs: 10000,
      maxRequestSizeBytes: 1024 * 1024 * 10, // 10MB
      enableRequestLogging: true,
      maxConcurrentSessions: 100,
      sessionTimeoutMs: 0, // disabled: sessions stay open indefinitely by default
      ...options,
    }
    // A custom rate limit config that omits `skipPaths` keeps the default /health exemption;
    // an explicit list (even an empty one) is honoured.
    if (this.options.rateLimitConfig && this.options.rateLimitConfig.skipPaths === undefined) {
      this.options.rateLimitConfig = { ...this.options.rateLimitConfig, skipPaths: ["/health"] }
    }
    this.app = express()
    if (this.options.trustProxy !== undefined) {
      this.app.set("trust proxy", this.options.trustProxy)
    }

    this.port = this.options.port!
    this.host = this.options.host!

    // Set up middleware
    this.setupMiddleware()

    // Set up routes
    this.setupRoutes()
  }

  /**
   * Set up middleware for the Express app
   */
  private setupMiddleware(): void {
    // Request logging middleware
    if (this.options.enableRequestLogging) {
      this.app.use((req: Request, res: Response, next: NextFunction) => {
        const start = Date.now()
        console.error(`[${new Date().toISOString()}] ${req.method} ${req.url} - ${req.ip}`)

        res.on("finish", () => {
          const duration = Date.now() - start
          console.error(
            `[${new Date().toISOString()}] ${req.method} ${req.url} - ${res.statusCode} - ${duration}ms`,
          )
        })
        next()
      })
    }

    // Rate limiting middleware
    if (this.options.rateLimitConfig) {
      this.rateLimiter = createRateLimitMiddleware({
        ...this.options.rateLimitConfig,
        resolveSessionId: (req: Request) => this.resolveRateLimitSession(req),
      })
      this.app.use(this.rateLimiter.middleware)
    }

    // Configure CORS early so the OAuth discovery endpoints and preflight
    // requests from browser-based clients are handled before auth kicks in.
    this.app.use(
      cors(
        this.options.corsOptions || {
          origin: "*",
          methods: ["GET", "POST", "DELETE"],
          allowedHeaders: ["Content-Type", "MCP-Session-ID", "Authorization"],
          exposedHeaders: ["MCP-Session-ID", "WWW-Authenticate"],
        },
      ),
    )

    // Mount the OAuth 2.1 authorization server (public discovery, registration,
    // authorize and token endpoints) so OAuth-only clients such as Claude's
    // custom connectors can obtain a bearer token from the shared secret.
    this.setupOAuth()

    // Authentication for everything except the public endpoints above.
    if (this.options.authToken) {
      this.app.use((req: Request, res: Response, next: NextFunction) => {
        if (req.path === "/health") {
          return next()
        }

        // 1. Backwards-compatible shared-token auth (custom header or raw
        //    bearer token equal to the shared secret).
        if (this.hasValidStaticToken(req)) {
          return next()
        }

        // 2. OAuth-issued bearer token (used by Claude's custom connectors).
        const authInfo = this.getOAuthAuthInfo(req)
        if (authInfo) {
          req.auth = authInfo
          return next()
        }

        // Advertise where to discover OAuth so compatible clients can start the
        // flow, per RFC 9728 (OAuth 2.0 Protected Resource Metadata).
        if (this.resourceMetadataUrl) {
          res.setHeader(
            "WWW-Authenticate",
            `Bearer resource_metadata="${this.resourceMetadataUrl}"`,
          )
        }

        return res.status(401).json({
          error: "Unauthorized",
          message: "Missing or invalid authentication token. Provide a valid auth header.",
        })
      })
    }

    // Request timeout middleware
    this.app.use((req: Request, res: Response, next: NextFunction) => {
      const timeout = setTimeout(() => {
        if (!res.headersSent) {
          const error = new TransportError(ErrorCode.TRANSPORT_TIMEOUT, "Request timeout", {
            timeoutMs: this.options.requestTimeoutMs,
          })
          res.status(408).json({
            jsonrpc: "2.0",
            error: error.toMCPError(),
            id: null,
          })
        }
      }, this.options.requestTimeoutMs)

      res.on("finish", () => clearTimeout(timeout))
      res.on("close", () => clearTimeout(timeout))
      next()
    })

    // Configure JSON body parsing with size limit
    this.app.use(
      express.json({
        limit: this.options.maxRequestSizeBytes,
        verify: (req: any, res: Response, buf: Buffer) => {
          if (buf.length > this.options.maxRequestSizeBytes!) {
            const error = new TransportError(ErrorCode.INVALID_REQUEST, "Request body too large", {
              maxSize: this.options.maxRequestSizeBytes,
              actualSize: buf.length,
            })
            throw error
          }
        },
      }),
    )

    // Global error handler for middleware
    this.app.use((error: any, req: Request, res: Response, next: NextFunction) => {
      ErrorUtils.logError(error, "HTTP Middleware")

      if (res.headersSent) {
        return next(error)
      }

      if (ErrorUtils.isMCPError(error)) {
        return res.status(error.statusCode).json({
          jsonrpc: "2.0",
          error: error.toMCPError(),
          id: null,
        })
      }

      // Handle specific Express errors
      if (error.type === "entity.too.large") {
        const transportError = new TransportError(
          ErrorCode.INVALID_REQUEST,
          "Request body too large",
        )
        return res.status(413).json({
          jsonrpc: "2.0",
          error: transportError.toMCPError(),
          id: null,
        })
      }

      // Generic error response
      const genericError = new TransportError(ErrorCode.INTERNAL_ERROR, "Internal server error")
      res.status(500).json({
        jsonrpc: "2.0",
        error: genericError.toMCPError(),
        id: null,
      })
    })
  }

  /**
   * True when no auth token is configured, or the request carries a valid shared
   * token or OAuth-issued access token.
   */
  private isAuthorized(req: Request): boolean {
    if (!this.options.authToken) {
      return true
    }

    return this.hasValidStaticToken(req) || this.getOAuthAuthInfo(req) !== undefined
  }

  /**
   * Bearer token from the `Authorization` header, if present.
   */
  private getBearerToken(req: Request): string | undefined {
    const authorizationHeader = req.header("authorization")
    return typeof authorizationHeader === "string" && authorizationHeader.startsWith("Bearer ")
      ? authorizationHeader.slice(7)
      : undefined
  }

  /**
   * True when the request carries the shared `authToken`, either in the custom
   * auth header or as a raw bearer token.
   */
  private hasValidStaticToken(req: Request): boolean {
    const headerName = this.options.authHeaderName ?? "x-mcp-token"
    const bearerToken = this.getBearerToken(req)
    return (
      this.compareAuthTokens(req.header(headerName)) ||
      (bearerToken !== undefined && this.compareAuthTokens(bearerToken))
    )
  }

  /**
   * Auth info for a valid OAuth-issued bearer token, or `undefined` when OAuth is
   * disabled or the token is unknown or expired.
   */
  private getOAuthAuthInfo(req: Request) {
    const bearerToken = this.getBearerToken(req)
    if (!this.oauthProvider || bearerToken === undefined) {
      return undefined
    }
    return this.oauthProvider.getValidAccessToken(bearerToken)
  }

  /**
   * Session to rate-limit a request under, or `undefined` to limit it by client IP. A session
   * bucket is used only for a live session, on an authorized request, from the client IP that
   * created it, so nobody else can drain (or borrow) a session's quota with its ID.
   */
  private resolveRateLimitSession(req: Request): string | undefined {
    const sessionId = req.header("mcp-session-id")
    if (!sessionId || !this.getTransport(sessionId) || !this.isAuthorized(req)) {
      return undefined
    }

    const ownerIp = this.sessionClientIps.get(sessionId)
    return ownerIp !== undefined && req.ip !== undefined && ownerIp === normalizeIp(req.ip)
      ? sessionId
      : undefined
  }

  private compareAuthTokens(token: string | undefined): boolean {
    if (!this.options.authToken || typeof token !== "string") {
      return false
    }

    const provided = Buffer.from(token)
    const expected = Buffer.from(this.options.authToken)
    if (provided.length !== expected.length) {
      return false
    }

    return timingSafeEqual(provided, expected)
  }

  /**
   * Determine the public base URL used as the OAuth issuer. Prefers an
   * explicitly configured `publicUrl`, otherwise derives one from the
   * configured host and port (useful for local development).
   */
  private resolvePublicBaseUrl(): string {
    if (this.options.publicUrl) {
      return this.options.publicUrl.replace(/\/+$/, "")
    }
    return `http://${this.host}:${this.port}`
  }

  /**
   * Mount the OAuth 2.1 authorization server that wraps the shared token. This
   * lets OAuth-only clients (notably Claude's custom connectors, which offer no
   * field for a static bearer token) authenticate: the user proves knowledge of
   * `authToken` on a login page and receives a standard OAuth bearer token.
   *
   * Skipped when there is no shared token or when OAuth is disabled. If a valid
   * HTTPS issuer URL cannot be formed, OAuth is disabled with an actionable log
   * message while the shared-token auth continues to work.
   */
  private setupOAuth(): void {
    if (!this.options.authToken || this.options.oauthEnabled === false) {
      return
    }

    const baseUrl = this.resolvePublicBaseUrl()

    try {
      const issuerUrl = new URL(baseUrl)
      const resourceServerUrl = new URL("/mcp", issuerUrl)
      const authorizeEndpoint = new URL("/authorize", issuerUrl).href

      const provider = new StaticTokenOAuthProvider({
        authToken: this.options.authToken,
        authorizeEndpoint,
        resource: resourceServerUrl.href,
        serverName: "MCP Picnic",
        stateFile: this.options.oauthStateFile,
      })

      this.app.use(
        mcpAuthRouter({
          provider,
          issuerUrl,
          baseUrl: issuerUrl,
          resourceServerUrl,
          resourceName: "MCP Picnic",
        }),
      )

      this.oauthProvider = provider
      this.resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceServerUrl)

      console.error(`OAuth authorization server enabled (issuer: ${issuerUrl.href})`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(
        `OAuth authorization server disabled: ${message}. ` +
          `Set HTTP_PUBLIC_URL to a public HTTPS URL to enable OAuth for clients such as Claude connectors. ` +
          `Shared-token authentication remains available.`,
      )
    }
  }

  /**
   * Set up the routes for MCP over HTTP
   */
  private setupRoutes(): void {
    // Handle all MCP requests (POST, GET, DELETE). Served both at "/mcp" and at
    // the root "/" so the connector works whether the configured server URL
    // includes the /mcp path or not (Claude posts to the exact configured URL).
    this.app.all(["/mcp", "/"], async (req: Request, res: Response) => {
      try {
        await this.handleMCPRequest(req, res)
      } catch (error) {
        ErrorUtils.logError(error, "MCP Request Handler")
        if (!res.headersSent) {
          // Use the error's own status code (e.g. 404 for an expired session)
          // instead of always answering 500 - clients rely on the specific
          // code to decide whether to retry, re-initialize, or give up.
          const statusCode = ErrorUtils.isMCPError(error) ? error.statusCode : 500
          const errorResponse = ErrorUtils.createSafeErrorResponse(error)
          res.status(statusCode).json({
            jsonrpc: "2.0",
            error: errorResponse,
            id: null,
          })
        }
      }
    })

    // Add a health check endpoint
    this.app.get("/health", (_req: Request, res: Response) => {
      try {
        const stats = this.rateLimiter?.limiter.getStats()
        res.status(200).json({
          status: "ok",
          timestamp: new Date().toISOString(),
          sessions: {
            active: this.getActiveSessions().length,
            max: this.getMaxSessions(),
          },
          rateLimit: stats || null,
        })
      } catch (error) {
        ErrorUtils.logError(error, "Health Check")
        res.status(500).json({
          status: "error",
          message: "Health check failed",
        })
      }
    })

    // Add session management endpoint
    this.app.get("/sessions", (req: Request, res: Response) => {
      try {
        const sessions = this.getActiveSessions().map((sessionId) => ({
          id: sessionId,
          createdAt: new Date().toISOString(), // Would need to track this
        }))

        res.status(200).json({
          sessions,
          total: sessions.length,
          max: this.getMaxSessions(),
        })
      } catch (error) {
        ErrorUtils.logError(error, "Session List")
        res.status(500).json({
          error: "Failed to retrieve sessions",
        })
      }
    })

    // Add session cleanup endpoint (for debugging/admin)
    this.app.delete(
      "/sessions/:sessionId",
      (req: Request<{ sessionId: string }>, res: Response) => {
        const { sessionId } = req.params
        this.cleanupSession(sessionId)
        res.status(204).send()
      },
    )
  }

  /**
   * Handle MCP requests with enhanced error handling
   */
  private async handleMCPRequest(req: Request, res: Response): Promise<void> {
    const { method } = req

    switch (method) {
      case "POST":
        await this.handlePostRequest(req, res)
        break
      case "GET":
        await this.handleGetRequest(req, res)
        break
      case "DELETE":
        await this.handleDeleteRequest(req, res)
        break
      default:
        res.setHeader("Allow", "POST, GET, DELETE")
        res.status(405).json({ error: "Method Not Allowed" })
    }
  }

  /**
   * Handle POST requests (main MCP communication)
   */
  private async handlePostRequest(req: Request, res: Response): Promise<void> {
    const sessionId = req.header("mcp-session-id")
    const isInitialize = isInitializeRequest(req.body)

    if (isInitialize) {
      // Session creation stays IP-limited even when the request carried a live session ID (and
      // was charged to that session), so a client can't mint sessions on session quota.
      if (
        this.rateLimiter &&
        res.locals.rateLimitSessionId !== undefined &&
        !this.rateLimiter.enforceIpLimit(req, res)
      ) {
        return
      }
      const transport = await this.createNewSession(req.ip)
      await transport.handleRequest(req, res, req.body)
    } else {
      if (!sessionId) {
        throw new TransportError(
          ErrorCode.TRANSPORT_INVALID_SESSION,
          "Missing mcp-session-id header",
        )
      }
      const transport = this.getTransport(sessionId)
      if (!transport) {
        // A 404 (rather than 400) tells spec-compliant MCP clients, including
        // Claude's connector, that the session is gone and they should silently
        // re-initialize a new one instead of surfacing a hard "disconnected"
        // error that requires the user to manually reconnect the integration.
        throw new TransportError(
          ErrorCode.TRANSPORT_SESSION_EXPIRED,
          "Session not found or expired",
        )
      }
      this.refreshSessionTimeout(sessionId)
      await transport.handleRequest(req, res, req.body)
    }
  }

  /**
   * Handle GET requests (server-sent events)
   */
  private async handleGetRequest(req: Request, res: Response): Promise<void> {
    const sessionId = req.header("mcp-session-id")

    if (!sessionId) {
      throw new TransportError(ErrorCode.TRANSPORT_INVALID_SESSION, "Missing mcp-session-id header")
    }

    const transport = this.getTransport(sessionId)
    if (!transport) {
      throw new TransportError(ErrorCode.TRANSPORT_SESSION_EXPIRED, "Session not found or expired")
    }

    this.refreshSessionTimeout(sessionId)
    await transport.handleRequest(req, res)
  }

  /**
   * Handle DELETE requests (session termination)
   */
  private async handleDeleteRequest(req: Request, res: Response): Promise<void> {
    const sessionId = req.header("mcp-session-id")

    if (!sessionId) {
      throw new TransportError(ErrorCode.TRANSPORT_INVALID_SESSION, "Missing mcp-session-id header")
    }

    const transport = this.getTransport(sessionId)
    if (!transport) {
      throw new TransportError(ErrorCode.TRANSPORT_SESSION_EXPIRED, "Session not found or expired")
    }

    await transport.handleRequest(req, res, req.body)

    this.cleanupSession(sessionId)
  }

  /**
   * Start the HTTP server
   *
   * @returns Promise that resolves when the server is started
   */
  public async start(): Promise<void> {
    // Load resources based on available tokens

    return new Promise((resolve) => {
      this.server = this.app.listen(this.port, () => {
        console.error(`MCP StreamableHTTP server running on http://${this.host}:${this.port}/mcp`)
        resolve()
      })

      // Handle server errors
      this.server.on("error", (err: Error) => {
        console.error(`Server error: ${err.message}`)
      })
    })
  }

  /**
   * Stop the HTTP server
   *
   * @returns Promise that resolves when the server is stopped
   */
  public async stop(): Promise<void> {
    console.error("Stopping HTTP server...")

    // Clean up all sessions
    const sessionIds = this.getActiveSessions()
    console.error(`Cleaning up ${sessionIds.length} active sessions...`)

    await Promise.allSettled(
      sessionIds.map(async (sessionId) => {
        try {
          this.cleanupSession(sessionId)
        } catch (error) {
          ErrorUtils.logError(error, `Session ${sessionId} cleanup`)
        }
      }),
    )

    // Clean up rate limiter
    if (this.rateLimiter) {
      this.rateLimiter.limiter.destroy()
      this.rateLimiter.ipLimiter.destroy()
    }

    // Close the HTTP server
    if (this.server) {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error("Server shutdown timed out"))
        }, 10000) // 10 second timeout

        this.server.close((err?: Error) => {
          clearTimeout(timeout)
          if (err) {
            reject(err)
          } else {
            resolve()
          }
        })
      })
    }

    console.error("HTTP server stopped successfully")
  }

  /**
   * @param clientIp IP of the client creating the session; binds the session's rate-limit bucket
   */
  public async createNewSession(clientIp?: string): Promise<StreamableHTTPServerTransport> {
    if (Object.keys(this.transports).length >= this.options.maxConcurrentSessions!) {
      throw new TransportError(ErrorCode.SESSION_LIMIT_EXCEEDED, "Max concurrent sessions reached")
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        this.transports[sid] = transport
        if (clientIp) {
          this.sessionClientIps.set(sid, normalizeIp(clientIp))
        }
        this.setupSessionTimeout(sid)
        this.emit("session-created", sid)
      },
    })

    transport.onclose = () => {
      if (transport.sessionId) {
        this.cleanupSession(transport.sessionId)
      }
    }

    // Create and connect a new MCP server instance for this session
    const server = this.createConfiguredServer()
    await server.connect(transport)

    return transport
  }

  public getTransport(sessionId: string): StreamableHTTPServerTransport | undefined {
    // Own-property check so IDs like "constructor" don't resolve to Object.prototype members.
    return Object.hasOwn(this.transports, sessionId) ? this.transports[sessionId] : undefined
  }

  public cleanupSession(sessionId: string): void {
    const transport = this.getTransport(sessionId)
    if (transport) {
      delete this.transports[sessionId]
      this.sessionClientIps.delete(sessionId)
      const timeout = this.sessionTimeouts.get(sessionId)
      if (timeout) {
        clearTimeout(timeout)
        this.sessionTimeouts.delete(sessionId)
      }
      transport.close()
      this.emit("session-ended", sessionId)
    }
  }

  private setupSessionTimeout(sessionId: string): void {
    // A timeout of 0 (or less) disables idle expiry: the session stays open
    // until the client disconnects or the process restarts.
    if (!this.options.sessionTimeoutMs || this.options.sessionTimeoutMs <= 0) {
      return
    }
    const timeout = setTimeout(() => {
      this.cleanupSession(sessionId)
    }, this.options.sessionTimeoutMs)
    this.sessionTimeouts.set(sessionId, timeout)
  }

  public refreshSessionTimeout(sessionId: string): void {
    const timeout = this.sessionTimeouts.get(sessionId)
    if (timeout) {
      timeout.refresh()
    }
  }

  public getActiveSessions() {
    return Object.keys(this.transports)
  }

  public getMaxSessions() {
    return this.options.maxConcurrentSessions
  }
}
