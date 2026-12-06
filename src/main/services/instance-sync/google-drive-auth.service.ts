import crypto from "crypto";
import log from "electron-log";
import { CustomError } from "shared/models/exceptions/custom-error.class";
import { mapDriveError } from "./drive-api.lazy";

export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const CLIENT_KEY = "instance-sync-drive-client";
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;

/** The part of google-auth-library's OAuth2Client this service uses. */
export interface OAuthClientLike {
    generateCodeVerifierAsync(): Promise<{ codeVerifier: string; codeChallenge?: string }>;
    generateAuthUrl(opts: Record<string, unknown>): string;
    getToken(opts: { code: string; codeVerifier: string }): Promise<{ tokens: { refresh_token?: string | null; scope?: string | null } }>;
    setCredentials(credentials: { refresh_token?: string | null }): void;
    on(event: "tokens", listener: (tokens: { refresh_token?: string | null }) => void): unknown;
    revokeToken(token: string): Promise<unknown>;
}

export interface DriveAuthDeps {
    config: { get<T>(key: string): T; set(key: string, value: unknown): void };
    /** Encrypted storage for the refresh token (Electron safeStorage in production). */
    secureStore: { available(): boolean; save(data: string): Promise<void>; load(): Promise<string | null>; clear(): Promise<void> };
    openExternal(url: string): Promise<void>;
    createOAuthClient(clientId: string, clientSecret: string, redirectUri: string): OAuthClientLike;
    /** A one-shot http://127.0.0.1:<port> listener for the OAuth redirect. */
    startLoopback(): Promise<{
        redirectUri: string;
        waitForCallback(timeoutMs: number): Promise<{ code?: string; state?: string; error?: string }>;
        close(): void;
        /** Stop waiting (user cancelled): waitForCallback rejects. */
        cancel?(): void;
    }>;
    fetchAccount(client: OAuthClientLike): Promise<{ accountId: string; email: string }>;
    /** OAuth client compiled into this build, used when the user has not set one. */
    builtInClient?: { clientId: string; clientSecret: string } | null;
}

export interface DriveAuthStatus {
    configured: boolean;
    signedIn: boolean;
    clientId?: string;
    email?: string;
    accountId?: string;
    /** Tokens are stored without OS encryption (Linux without a keyring). */
    insecureStorage: boolean;
    /** The client in use is the one built into this app (not one set in settings). */
    usingBuiltInClient: boolean;
}

interface SavedAuth {
    refreshToken: string;
    accountId: string;
    email: string;
    clientId: string;
}

/**
 * Google sign-in for the Drive sync target: installed-app OAuth (system browser, loopback redirect, PKCE),
 * scope drive.file, using the user's own OAuth client (ID + secret pasted in settings).
 */
export class GoogleDriveAuthService {
    private pendingSignIn: { cancel(): void } | null = null;

    constructor(private readonly deps: DriveAuthDeps) {}

    /** Give up on a sign-in waiting for the browser. */
    public cancelSignIn(): void {
        this.pendingSignIn?.cancel();
    }

    private configuredClient(): { clientId: string; clientSecret: string } | null {
        const c = this.deps.config.get<{ clientId: string; clientSecret: string }>(CLIENT_KEY);
        return c?.clientId && c?.clientSecret ? c : null;
    }

    private client(): { clientId: string; clientSecret: string } | null {
        const builtIn = this.deps.builtInClient;
        return this.configuredClient() ?? (builtIn?.clientId && builtIn?.clientSecret ? builtIn : null);
    }

    private async saved(): Promise<SavedAuth | null> {
        const raw = await this.deps.secureStore.load().catch((): null => null);
        try {
            return raw ? JSON.parse(raw) : null;
        } catch {
            return null;
        }
    }

    /** Configured OAuth client ID, if any. */
    public currentClientId(): string | undefined {
        return this.client()?.clientId;
    }

    public async getStatus(): Promise<DriveAuthStatus> {
        const client = this.client();
        const saved = client ? await this.saved() : null;
        const signedIn = !!saved && saved.clientId === client?.clientId;
        return {
            configured: !!client,
            signedIn,
            clientId: client?.clientId,
            email: signedIn ? saved.email : undefined,
            accountId: signedIn ? saved.accountId : undefined,
            insecureStorage: !this.deps.secureStore.available(),
            usingBuiltInClient: !!client && !this.configuredClient(),
        };
    }

    /**
     * Set the OAuth client; empty values go back to the built-in client.
     * A different client cannot use the old sign-in, so it is forgotten.
     */
    public setClient(clientId: string, clientSecret: string): Promise<void> {
        const previous = this.client();
        const own = clientId.trim() && clientSecret.trim() ? { clientId: clientId.trim(), clientSecret: clientSecret.trim() } : null;
        this.deps.config.set(CLIENT_KEY, own);
        return previous?.clientId !== this.client()?.clientId ? this.deps.secureStore.clear() : Promise.resolve();
    }

    public async signIn(): Promise<DriveAuthStatus> {
        const client = this.client();
        if (!client) {
            throw new CustomError("Set the Google OAuth client ID and secret first", "sync-drive-not-configured");
        }
        const loopback = await this.deps.startLoopback();
        let cancelled = false;
        this.pendingSignIn = { cancel: () => { cancelled = true; loopback.cancel?.(); } };
        try {
            const oauth = this.deps.createOAuthClient(client.clientId, client.clientSecret, loopback.redirectUri);
            const { codeVerifier, codeChallenge } = await oauth.generateCodeVerifierAsync();
            const state = crypto.randomBytes(16).toString("hex");
            const url = oauth.generateAuthUrl({
                access_type: "offline",
                prompt: "consent",
                scope: [DRIVE_FILE_SCOPE],
                code_challenge: codeChallenge,
                code_challenge_method: "S256",
                state,
            });
            await this.deps.openExternal(url);

            const callback = await loopback.waitForCallback(SIGN_IN_TIMEOUT_MS).catch(() => {
                throw cancelled
                    ? new CustomError("Google sign-in cancelled", "sync-drive-auth-cancelled")
                    : new CustomError("Google sign-in was not completed in time", "sync-drive-auth-timeout");
            });
            if (callback.error) {
                throw new CustomError(`Google sign-in failed: ${callback.error}`, "sync-drive-auth", callback.error);
            }
            if (!callback.code || callback.state !== state) {
                throw new CustomError("Google sign-in returned an unexpected response", "sync-drive-auth");
            }

            const { tokens } = await oauth.getToken({ code: callback.code, codeVerifier }).catch(e => { throw mapDriveError(e); });
            if (!tokens.refresh_token) {
                throw new CustomError("Google did not return a refresh token", "sync-drive-auth");
            }
            if (tokens.scope && !tokens.scope.split(" ").includes(DRIVE_FILE_SCOPE)) {
                throw new CustomError("Google Drive access was not granted", "sync-drive-scope");
            }
            oauth.setCredentials(tokens);
            const account = await this.deps.fetchAccount(oauth).catch(e => { throw mapDriveError(e); });
            await this.deps.secureStore.save(JSON.stringify({ refreshToken: tokens.refresh_token, ...account, clientId: client.clientId } satisfies SavedAuth));
            return this.getStatus();
        } finally {
            this.pendingSignIn = null;
            loopback.close();
        }
    }

    public async signOut(): Promise<void> {
        const client = this.client();
        const saved = await this.saved();
        if (client && saved) {
            const oauth = this.deps.createOAuthClient(client.clientId, client.clientSecret, "http://127.0.0.1");
            // Never log the error itself: its message contains the revoke URL with the token
            await oauth.revokeToken(saved.refreshToken).catch(e => log.warn("Could not revoke Google token", (e as { code?: string })?.code ?? "unknown"));
        }
        await this.deps.secureStore.clear();
    }

    /** An OAuth client ready for Drive calls; refreshed tokens are persisted. */
    public async getAuthorizedClient(): Promise<{ client: OAuthClientLike; accountId: string; email: string; clientId: string }> {
        const client = this.client();
        if (!client) {
            throw new CustomError("Google Drive is not set up", "sync-drive-not-configured");
        }
        const saved = await this.saved();
        if (!saved || saved.clientId !== client.clientId) {
            throw new CustomError("Sign in to Google Drive", "sync-drive-auth");
        }
        const oauth = this.deps.createOAuthClient(client.clientId, client.clientSecret, "http://127.0.0.1");
        oauth.setCredentials({ refresh_token: saved.refreshToken });
        oauth.on("tokens", tokens => {
            if (tokens.refresh_token && tokens.refresh_token !== saved.refreshToken) {
                saved.refreshToken = tokens.refresh_token;
                this.deps.secureStore.save(JSON.stringify(saved)).catch(e => log.warn("Could not save refreshed Google token", e));
            }
        });
        return { client: oauth, accountId: saved.accountId, email: saved.email, clientId: client.clientId };
    }
}
