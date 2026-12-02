import { IncomingMessage } from 'http';
import { WebSocketServer } from 'ws';
import { PerfectWS, type PerfectWSConfig } from '../../PerfectWS.js';
import { WebSocketForce, WSLike } from '../../utils/WebSocketForce.js';
import { DEFAULT_HOST, DEFAULT_MAX_CONNECTIONS, DEFAULT_PASSWORD_RATE_LIMIT_MAX_ATTEMPTS, DEFAULT_PASSWORD_RATE_LIMIT_WINDOW_MS, DEFAULT_PORT, DEFAULT_REQUEST_TIMEOUT, RATE_LIMITED_CLOSE_CODE, WRONG_PASSWORD_CLOSE_CODE } from '../config.js';
import { assertFullTrustedRPCSupport } from '../utils/assertFullTrustedRPCSupport.js';
import { generateRemoteId } from '../utils/generateRemoteId.js';
import { PasswordRateLimiter } from '../utils/PasswordRateLimiter.js';
import { DEFAULT_MAX_MESSAGE_SIZE } from '../../utils/messageCodec.js';
import { errorCode, errorMessage } from '../../utils/errorMessage.js';
import { validatePassword } from '../utils/validatePassword.js';
import { waitForAuthReady } from '../utils/waitForAuthReady.js';

export type ClientHostOptions<Constructor extends typeof PerfectWS = typeof PerfectWS> = {
    id?: string;
    password?: string | string[] | ((password: any, ws: WSLike, request?: IncomingMessage) => boolean | Promise<boolean>);
    wsServer?: WebSocketServer;
    port?: number;
    host?: string;
    debugging?: boolean;
    verbose?: boolean;
    /**
     * Logs auth handshake lifecycle events (connected, rejected, disconnected,
     * unusual throws/closes) - the same lines `verbose` prints for these events,
     * without enabling verbose's full per-request tracing. Defaults to following
     * `debugging`; set explicitly to override that. `verbose: true` always forces
     * this on regardless, since these events are a subset of what verbose already logs.
     */
    logAuthFlow?: boolean;
    /** Enables PureRPC. Both peers must explicitly use PerfectWSAdvanced and opt in. */
    fullTrustedRPC?: boolean;
    /** Protocol implementation for the persistent router. Defaults to the base PerfectWS. */
    perfectWSConstructor?: Constructor;
    /** Runs after a server logs in and before it is attached. Throw to turn the connection away. Same as overriding `initializeServer`. */
    initializeServer?: (router: ReturnType<typeof PerfectWS.client>['router'], options: InitializedServer) => any | Promise<any>;
    /** Max concurrent connections (pending + attached). Defaults to 10_000. */
    maxConnections?: number;
    /**
     * How many servers can be connected at once, each with its own router in `servers`.
     * Defaults to 1: another server is turned away until the connected one leaves.
     */
    maxServers?: number;
    /** Config applied to the router of every server. */
    routerConfig?: Partial<PerfectWSConfig>;
    /** Max incoming WebSocket message size in bytes. Defaults to 30MB. */
    maxMessageSize?: number;
    /** Disabled automatically when `debugging` is true. Set to `false` to disable explicitly. */
    passwordRateLimit?: false | {
        maxAttempts?: number;
        windowMs?: number;
        /** Defaults to `request.socket.remoteAddress`, which is the proxy's IP behind nginx/Cloudflare - override to read a trusted forwarding header (e.g. `CF-Connecting-IP`) instead. */
        getClientKey?: (request?: IncomingMessage) => string | undefined;
    };
}

export type InitializedServer = {
    ws: WebSocketForce;
    serverId: string;
    request?: IncomingMessage;
}

export type BroadcastResult<Response = any> = { data: Response } | { error: { message: string; code: string } };

type RouterFor<Constructor extends typeof PerfectWS> = ReturnType<Constructor['client']>['router'];

type ServerEntry = {
    client: ReturnType<typeof PerfectWS.client>;
    ws: WebSocketForce;
};

export class ClientHost<Constructor extends typeof PerfectWS = typeof PerfectWS> {
    public REQUEST_TIME_OUT = DEFAULT_REQUEST_TIMEOUT;

    private readonly _firstClient: ReturnType<typeof PerfectWS.client>;
    private _unclaimedClient?: ReturnType<typeof PerfectWS.client>;
    private readonly _servers = new Map<string, ServerEntry>();

    private _wsServer?: WebSocketServer;
    private _lastServerId?: string;
    private _connectionCount = 0;
    private _pendingSockets = new Set<WebSocketForce>();
    private _passwordLimiter?: PasswordRateLimiter;
    private _getRateLimitKey: (request?: IncomingMessage) => string | undefined;

    public get serverId() {
        return this._lastServerId;
    }

    public constructor(private _options: ClientHostOptions<Constructor> = {}) {
        _options.id ??= generateRemoteId('client');
        _options.logAuthFlow = _options.verbose || (_options.logAuthFlow ?? _options.debugging);

        if (_options.fullTrustedRPC) {
            assertFullTrustedRPCSupport(_options.perfectWSConstructor, 'ClientHost');
        }

        this._options.host ??= DEFAULT_HOST;
        this._options.port ??= DEFAULT_PORT;
        this._options.maxConnections ??= DEFAULT_MAX_CONNECTIONS;
        this._options.maxMessageSize ??= DEFAULT_MAX_MESSAGE_SIZE;
        this._options.maxServers ??= 1;

        this._firstClient = this._unclaimedClient = this._createClient();

        this._getRateLimitKey = (typeof _options.passwordRateLimit === 'object' && _options.passwordRateLimit.getClientKey)
            || ((request) => request?.socket?.remoteAddress);

        // brute-force guard is off in debugging mode so local/dev testing isn't throttled
        if (!_options.debugging && _options.passwordRateLimit !== false) {
            this._passwordLimiter = new PasswordRateLimiter(
                _options.passwordRateLimit?.maxAttempts ?? DEFAULT_PASSWORD_RATE_LIMIT_MAX_ATTEMPTS,
                _options.passwordRateLimit?.windowMs ?? DEFAULT_PASSWORD_RATE_LIMIT_WINDOW_MS
            );
        }
    }

    /** The router of the first server. With `maxServers` above 1, use `servers` instead. */
    public get router(): RouterFor<Constructor> {
        return this._firstClient.router as RouterFor<Constructor>;
    }

    /** The router of every server that has connected, by server id. A server that left stays until `forgetServer`. */
    public get servers(): ReadonlyMap<string, RouterFor<Constructor>> {
        return new Map([...this._servers].map(([id, { client }]) => [id, client.router as RouterFor<Constructor>]));
    }

    /**
     * Calls a method on every connected server and returns each answer, or error, by server id.
     * Meant for quick requests; use a server's router from `servers` for streaming.
     */
    public async broadcast<Response = any>(method: string, data?: unknown, { timeout }: { timeout?: number } = {}) {
        const connected = [...this._servers].filter(([, server]) => this._isConnected(server));
        const results = await Promise.all(connected.map(([, { client }]) =>
            client.router.request(method, data, { timeout }).then(
                (response): BroadcastResult<Response> => ({ data: response }),
                (error): BroadcastResult<Response> => ({ error: { message: errorMessage(error), code: errorCode(error, 'unknown') } })
            )
        ));

        return Object.fromEntries(connected.map(([id], index) => [id, results[index]])) as Record<string, BroadcastResult<Response>>;
    }

    /** Closes the connection of a server and drops its router, together with any request still waiting on it. */
    public forgetServer(serverId: string) {
        const server = this._servers.get(serverId);
        if (!server) return;

        server.ws.close(1000, "Server forgotten");
        server.client.unregister();
        this._servers.delete(serverId);
    }

    private _createClient() {
        const { debugging, id, verbose, fullTrustedRPC, maxMessageSize, routerConfig } = this._options;
        const ProtocolConstructor = (this._options.perfectWSConstructor ?? PerfectWS) as Constructor;
        const client = ProtocolConstructor.client({ debugging, clientId: id });

        Object.assign(client.router.config, routerConfig);
        client.router.config.maxMessageSize = maxMessageSize!;
        if (verbose) client.router.config.verbose = true;
        if (fullTrustedRPC) client.router.config.fullTrustedRPC = true;

        return client;
    }

    private _isConnected({ ws }: ServerEntry) {
        return ws.readyState == WebSocketForce.OPEN;
    }

    private _isFull(serverId: string) {
        if (this._servers.has(serverId)) return false;

        const connected = [...this._servers.values()].filter(server => this._isConnected(server));
        return connected.length >= this._options.maxServers!;
    }

    // A new server takes over the router of one that left once `maxServers` routers exist.
    private _claimClient(serverId: string) {
        const known = this._servers.get(serverId);
        if (known) return known.client;

        if (this._servers.size >= this._options.maxServers!) {
            const [leftId, left] = [...this._servers].find(([, server]) => !this._isConnected(server))!;
            this._servers.delete(leftId);
            return left.client;
        }

        const client = this._unclaimedClient ?? this._createClient();
        this._unclaimedClient = undefined;
        return client;
    }

    public start() {
        if (this._wsServer) {
            return;
        }

        if (this._options.verbose) {
            console.log(`[PerfectWS::ClientHost] ClientHost started on ${ this._options.host }:${ this._options.port }`);
        }

        if (this._options.debugging) {
            console.log(`[PerfectWS::ClientHost] Debugging mode enabled`);
        }

        const wss = this._wsServer = (this._options.wsServer ?? new WebSocketServer({ port: this._options.port, host: this._options.host, maxPayload: this._options.maxMessageSize }));

        wss.on('error', (err) => {
            console.error('[PerfectWS::ClientHost] WS Server error:', err);
        });

        wss.addListener('connection', (ws, request) => this._onConnection(ws, request));
    }

    private async _onConnection(ws: WSLike, request?: IncomingMessage) {
        if (this._connectionCount >= this._options.maxConnections!) {
            if (this._options.verbose) console.log(`[PerfectWS::ClientHost] Connection rejected - server at max capacity (${ this._options.maxConnections })`);
            ws.close(1013, "Server is at maximum capacity");
            return;
        }

        this._connectionCount++;
        if (this._options.logAuthFlow) console.log(`[PerfectWS::ClientHost] Connection accepted` + (request?.socket?.remoteAddress ? ` (${ request.socket.remoteAddress })` : ''));

        const forceWS: WebSocketForce = new WebSocketForce(ws);
        this._pendingSockets.add(forceWS);
        forceWS.on('close', () => {
            this._connectionCount--;
            this._pendingSockets.delete(forceWS);
        });

        const { router, setServer, unregister, detachServer } = PerfectWS.client({ temp: true, debugging: this._options.debugging });
        forceWS.on('close', unregister);
        if (this._options.verbose) {
            router.config.verbose = true;
        }

        setServer(forceWS);

        try {
        const rateLimitKey = this._getRateLimitKey(request);
        if (this._passwordLimiter && rateLimitKey && this._passwordLimiter.isBlocked(rateLimitKey)) {
            if (this._options.logAuthFlow) console.log(`[PerfectWS::ClientHost] Connection rejected - too many failed password attempts (${ rateLimitKey })`);
            forceWS.close(RATE_LIMITED_CLOSE_CODE, "Too many failed attempts, try again later");
            return;
        }

        if (rateLimitKey) this._passwordLimiter?.recordAttempt(rateLimitKey);
        if (!await this._passwordValidation(forceWS, router, request)) {
            return;
        }
        if (rateLimitKey) this._passwordLimiter?.reset(rateLimitKey);

        const serverId = await this._getServerId(forceWS, router);
        if (!serverId) {
            return;
        }

        if (this._isFull(serverId)) {
            if (this._options.logAuthFlow) console.log(`[PerfectWS::ClientHost] Server rejected - ${ this._options.maxServers } already connected (${ serverId })`);
            forceWS.close(3000, "Another server is already connected");
            return;
        }

        const connected = this._servers.get(serverId);
        if (connected && this._isConnected(connected)) {
            await connected.ws.once('close');
        }

        if (forceWS.readyState != WebSocketForce.OPEN) {
            if (this._options.logAuthFlow) console.log(`[PerfectWS::ClientHost] Server disconnected during validation (${ serverId })`);
            forceWS.close(3000, "Server disconnected during validation");
            return;
        }

        try {
            const initializedServer = this.initializeServer(router, { ws: forceWS, serverId, request });
            if (initializedServer instanceof Promise) {
                await initializedServer;
            }
        } catch (err) {
            if (this._options.logAuthFlow) console.error('[PerfectWS::ClientHost] error during server initialization:', err);
            forceWS.close(3000, "Error during server initialization");
            return;
        }

        if (forceWS.readyState != WebSocketForce.OPEN) {
            if (this._options.logAuthFlow) console.log(`[PerfectWS::ClientHost] Server disconnected during initialization (${ serverId })`);
            forceWS.close(3000, "Server disconnected during initialization");
            return;
        }

        const remoteReady = waitForAuthReady(forceWS, AbortSignal.timeout(this.REQUEST_TIME_OUT));

        if (!await this._finalizeInitializeServer(router)) {
            if (this._options.logAuthFlow) console.log(`[PerfectWS::ClientHost] Server disconnected during internal initialization (${ serverId })`);
            forceWS.close(3000, "Server disconnected during internal initialization");
            return;
        }

        // Until the server reports ready, its temporary auth router may answer requests meant for the persistent one.
        if (!await remoteReady) {
            if (this._options.logAuthFlow) console.log(`[PerfectWS::ClientHost] Server did not report ready (${ serverId })`);
            forceWS.close(3000, "Server did not report ready");
            return;
        }

        if (this._isFull(serverId)) {
            forceWS.close(3000, "Another server is already connected");
            return;
        }

        detachServer();
        const client = this._claimClient(serverId);
        try {
            client.setServer(forceWS);
        } catch {
            forceWS.close(3000, 'Unable to attach authenticated server');
            return;
        }
        this._servers.set(serverId, { client, ws: forceWS });
        this._lastServerId = serverId;
        this._pendingSockets.delete(forceWS);
        if (this._options.logAuthFlow) console.log(`[PerfectWS::ClientHost] Server connected (${ serverId })`);

        forceWS.on('error', (err) => {
            if (this._options.verbose) console.error('[PerfectWS::ClientHost] Server connection error:', err);
        });

        forceWS.on('close', (event) => {
            if (this._options.logAuthFlow) console.log(
                `[PerfectWS::ClientHost] Server disconnected (${ serverId }; code=${ event.code }; reason=${ JSON.stringify(event.reason) }; clean=${ event.wasClean })`
            );
        });
        } finally {
            forceWS.off('close', unregister);
            unregister();
        }
    }

    private async _passwordValidation(forceSocket: WebSocketForce, router: ReturnType<typeof PerfectWS.client>['router'], request?: IncomingMessage) {
        try {
            const password = await router.request('___ch_password', this._options.id, { timeout: this.REQUEST_TIME_OUT, doNotWaitForConnection: true });

            const isValid = await validatePassword(password, { forceSocket, request, password: this._options.password });

            if (!isValid) {
                if (this._options.logAuthFlow) console.log(`[PerfectWS::ClientHost] Server disconnected - wrong password`);
                forceSocket.forceClose(WRONG_PASSWORD_CLOSE_CODE, "Wrong password");
                return false;
            }
        } catch (err) {
            if (this._options.logAuthFlow) console.error('[PerfectWS::ClientHost] error during password validation:', err);
            forceSocket.close(3000, "Error during password validation");
            return false;
        }

        return true;
    }

    private async _getServerId(forceSocket: WebSocketForce, router: ReturnType<typeof PerfectWS.client>['router']) {
        try {
            const serverId = await router.request('___ch_id', this._options.id, { timeout: this.REQUEST_TIME_OUT, doNotWaitForConnection: true });
            if (!serverId) {
                throw new Error("Server did not provide an ID");
            }
            return serverId;
        } catch (err) {
            if (this._options.logAuthFlow) console.error('[PerfectWS::ClientHost] error during getServerId:', err);
            forceSocket.close(3000, "Error during getServerId");
            return null;
        }
    }


    private async _finalizeInitializeServer(router: ReturnType<typeof PerfectWS.client>['router']) {
        try {
            const peerInfo: { fullTrustedRPC?: boolean; } | null = await router.request(
                '___ch_initialized', { fullTrustedRPC: !!this._options.fullTrustedRPC },
                { timeout: this.REQUEST_TIME_OUT, doNotWaitForConnection: true }
            );

            if (this._options.logAuthFlow && !!this._options.fullTrustedRPC !== !!peerInfo?.fullTrustedRPC) {
                console.log(`[PerfectWS::ClientHost] fullTrustedRPC mismatch (local=${ !!this._options.fullTrustedRPC }, server=${ !!peerInfo?.fullTrustedRPC }) - PureRPC will not work on this connection`);
            }
        } catch (err) {
            if (this._options.logAuthFlow) console.error('[PerfectWS::ClientHost] error during finalizeInitializeServer:', err);
            return false;
        }

        return true;
    }


    /**
     * Initialize the server state like with methods define in the server `initializeMethods`.
     * This is a simple PerfectWS router - does not use the perfectWSConstructor for internal initialization.
     */
    protected initializeServer(router: ReturnType<typeof PerfectWS.client>['router'], options: InitializedServer): any | Promise<any> {
        return this._options.initializeServer?.(router, options);
    }

    public stop() {
        if (this._wsServer) {
            this._wsServer.close();
            this._wsServer = undefined;
        }

        for (const pending of this._pendingSockets) {
            pending.close(3000, "ClientHost stopped");
        }
        this._pendingSockets.clear();

        for (const { client, ws } of this._servers.values()) {
            ws.close(1000, "ClientHost closed");
            client.unregister();
        }
        this._servers.clear();

        this._unclaimedClient?.unregister();
        this._unclaimedClient = undefined;

        this._passwordLimiter?.stop();
    }
}
