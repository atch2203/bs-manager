import { DRIVE_FILE_SCOPE, DriveAuthDeps, GoogleDriveAuthService, OAuthClientLike } from "main/services/instance-sync/google-drive-auth.service";

jest.mock("electron-log", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// eslint-disable-next-line import/first
import log from "electron-log";

function setup(opts: { callback?: { code?: string; state?: string; error?: string } | "timeout" | "never"; secure?: boolean } = {}) {
    const config = new Map<string, unknown>();
    let saved: string | null = null;
    const listeners: ((t: { refresh_token?: string }) => void)[] = [];
    const authUrls: Record<string, unknown>[] = [];
    const client: jest.Mocked<OAuthClientLike> = {
        generateCodeVerifierAsync: jest.fn().mockResolvedValue({ codeVerifier: "verifier", codeChallenge: "challenge" }),
        generateAuthUrl: jest.fn((o: Record<string, unknown>) => { authUrls.push(o); return "https://accounts.google.com/auth"; }),
        getToken: jest.fn().mockResolvedValue({ tokens: { refresh_token: "refresh-1", access_token: "a", scope: "https://www.googleapis.com/auth/drive.file" } }),
        setCredentials: jest.fn(),
        on: jest.fn((_e: "tokens", cb: (t: { refresh_token?: string }) => void) => { listeners.push(cb); }),
        revokeToken: jest.fn().mockResolvedValue({}),
    };
    let expectedState: string;
    let cancelLoopback: (() => void) | undefined;
    const deps: DriveAuthDeps = {
        config: { get: <T>(k: string) => config.get(k) as T, set: (k: string, v: unknown) => { config.set(k, v); } },
        secureStore: {
            available: () => opts.secure ?? true,
            save: async (s: string) => { saved = s; },
            load: async () => saved,
            clear: async () => { saved = null; },
        },
        openExternal: jest.fn().mockResolvedValue(undefined),
        createOAuthClient: jest.fn(() => client),
        startLoopback: jest.fn(async () => ({
            redirectUri: "http://127.0.0.1:5555",
            waitForCallback: async () => {
                if (opts.callback === "timeout") { throw Object.assign(new Error("timeout"), { code: "sync-drive-auth-timeout" }); }
                if (opts.callback === "never") { return new Promise<never>((_resolve, reject) => { cancelLoopback = () => reject(new Error("cancelled")); }); }
                return opts.callback ?? { code: "code-1", state: expectedState };
            },
            close: jest.fn(),
            cancel: () => cancelLoopback?.(),
        })),
        fetchAccount: jest.fn().mockResolvedValue({ accountId: "acc-1", email: "me@example.com" }),
    };
    const service = new GoogleDriveAuthService(deps);
    const origUrl = client.generateAuthUrl;
    client.generateAuthUrl = jest.fn((o: Record<string, unknown>) => { expectedState = o.state as string; return origUrl(o); }) as never;
    return { service, deps, client, authUrls, getSaved: () => saved, listeners };
}

describe("GoogleDriveAuthService", () => {
    it("is not configured until a client is set", async () => {
        const { service } = setup();

        expect(await service.getStatus()).toMatchObject({ configured: false, signedIn: false });
        await expect(service.signIn()).rejects.toMatchObject({ code: "sync-drive-not-configured" });
    });

    it("signs in with PKCE, state and the drive.file scope, then stores the refresh token", async () => {
        const { service, deps, client, authUrls, getSaved } = setup();
        service.setClient("client-id", "client-secret");

        await service.signIn();

        expect(deps.createOAuthClient).toHaveBeenCalledWith("client-id", "client-secret", "http://127.0.0.1:5555");
        expect(authUrls[0]).toMatchObject({ access_type: "offline", scope: [DRIVE_FILE_SCOPE], code_challenge: "challenge", code_challenge_method: "S256" });
        expect(typeof authUrls[0].state).toBe("string");
        expect(deps.openExternal).toHaveBeenCalledWith("https://accounts.google.com/auth");
        expect(client.getToken).toHaveBeenCalledWith({ code: "code-1", codeVerifier: "verifier" });
        expect(JSON.parse(getSaved())).toMatchObject({ refreshToken: "refresh-1", accountId: "acc-1", email: "me@example.com" });
        expect(await service.getStatus()).toMatchObject({ configured: true, signedIn: true, email: "me@example.com", accountId: "acc-1", clientId: "client-id", insecureStorage: false });
    });

    it("rejects a callback with the wrong state", async () => {
        const { service, getSaved } = setup({ callback: { code: "c", state: "forged" } });
        service.setClient("id", "secret");

        await expect(service.signIn()).rejects.toMatchObject({ code: "sync-drive-auth" });
        expect(getSaved()).toBeNull();
    });

    it("reports a denied consent", async () => {
        const { service } = setup({ callback: { error: "access_denied" } });
        service.setClient("id", "secret");

        await expect(service.signIn()).rejects.toMatchObject({ code: "sync-drive-auth" });
    });

    it("times out when the browser flow is not finished", async () => {
        const { service } = setup({ callback: "timeout" });
        service.setClient("id", "secret");

        await expect(service.signIn()).rejects.toMatchObject({ code: "sync-drive-auth-timeout" });
    });

    it("signs out by revoking and forgetting the token", async () => {
        const { service, client, getSaved } = setup();
        service.setClient("id", "secret");
        await service.signIn();

        await service.signOut();

        expect(client.revokeToken).toHaveBeenCalledWith("refresh-1");
        expect(getSaved()).toBeNull();
    });

    it("gives an authorized client and persists rotated refresh tokens", async () => {
        const { service, client, getSaved, listeners } = setup();
        service.setClient("id", "secret");
        await service.signIn();

        const authorized = await service.getAuthorizedClient();

        expect(authorized).toMatchObject({ accountId: "acc-1", email: "me@example.com", clientId: "id" });
        expect(client.setCredentials).toHaveBeenLastCalledWith({ refresh_token: "refresh-1" });
        listeners.forEach(l => l({ refresh_token: "refresh-2" }));
        await new Promise(resolve => { setTimeout(resolve, 0); });
        expect(JSON.parse(getSaved()).refreshToken).toBe("refresh-2");
    });

    it("asks to sign in when there is no token", async () => {
        const { service } = setup();
        service.setClient("id", "secret");

        await expect(service.getAuthorizedClient()).rejects.toMatchObject({ code: "sync-drive-auth" });
    });

    it("forgets the sign-in when the client changes", async () => {
        const { service, getSaved } = setup();
        service.setClient("id", "secret");
        await service.signIn();

        service.setClient("other-id", "other-secret");

        expect(getSaved()).toBeNull();
    });

    it("reports insecure token storage", async () => {
        const { service } = setup({ secure: false });

        expect((await service.getStatus()).insecureStorage).toBe(true);
    });

    it("never writes the token to the log when revoking fails offline (I3)", async () => {
        const { service, client } = setup();
        service.setClient("id", "secret");
        await service.signIn();
        client.revokeToken.mockRejectedValue(new Error("request to https://oauth2.googleapis.com/revoke?token=refresh-1 failed, reason: getaddrinfo ENOTFOUND"));

        await service.signOut();

        expect(JSON.stringify((log.warn as jest.Mock).mock.calls)).not.toContain("refresh-1");
    });

    it.each([
        [{ message: "invalid_client" }, "sync-drive-bad-client"],
        [{ message: "unauthorized_client" }, "sync-drive-bad-client"],
        [{ code: "ENOTFOUND" }, "sync-drive-unavailable"],
    ])("explains a failed token exchange %o as %s", async (error, code) => {
        const { service, client } = setup();
        service.setClient("id", "secret");
        client.getToken.mockRejectedValue(error);

        await expect(service.signIn()).rejects.toMatchObject({ code });
    });

    it("explains that the Drive API is not enabled in the Cloud project", async () => {
        const { service, deps } = setup();
        service.setClient("id", "secret");
        (deps.fetchAccount as jest.Mock).mockRejectedValue({ response: { status: 403, data: { error: { errors: [{ reason: "accessNotConfigured" }] } } }, message: "Google Drive API has not been used in project" });

        await expect(service.signIn()).rejects.toMatchObject({ code: "sync-drive-api-disabled" });
    });

    it("refuses a sign-in where the Drive permission was not granted", async () => {
        const { service, client } = setup();
        service.setClient("id", "secret");
        client.getToken.mockResolvedValue({ tokens: { refresh_token: "r", scope: "openid" } });

        await expect(service.signIn()).rejects.toMatchObject({ code: "sync-drive-scope" });
    });

    it("can cancel a pending sign-in", async () => {
        const { service } = setup({ callback: "never" });
        service.setClient("id", "secret");

        const pending = service.signIn();
        await new Promise(resolve => { setTimeout(resolve, 0); });
        service.cancelSignIn();

        await expect(pending).rejects.toMatchObject({ code: "sync-drive-auth-cancelled" });
    });

    it("uses the built-in client when none is configured, and a configured one over it", async () => {
        const { deps } = setup();
        const service = new GoogleDriveAuthService({ ...deps, builtInClient: { clientId: "builtin-id", clientSecret: "builtin-secret" } });

        expect(await service.getStatus()).toMatchObject({ configured: true, clientId: "builtin-id", usingBuiltInClient: true });
        await service.setClient("own-id", "own-secret");
        expect(await service.getStatus()).toMatchObject({ clientId: "own-id", usingBuiltInClient: false });
        await service.setClient("", "");
        expect(await service.getStatus()).toMatchObject({ clientId: "builtin-id", usingBuiltInClient: true });
    });
});
