import { CustomError } from "shared/models/exceptions/custom-error.class";
import { DriveApi, DriveFile } from "./drive-api";

type Connect = () => Promise<{ api: DriveApi; accountId: string; email: string }>;

const NETWORK_CODES = new Set(["ENOTFOUND", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH"]);

/** Turn Google/network errors into sync error codes the UI explains; sync errors pass through. */
export function mapDriveError(error: unknown): Error {
    const e = error as {
        code?: string | number; message?: string; errors?: { reason?: string }[];
        response?: { status?: number; data?: { error?: { errors?: { reason?: string }[] } | string } };
    };
    if (typeof e?.code === "string" && e.code.startsWith("sync-")) {
        return error as Error;
    }
    const status = e?.response?.status;
    const data = e?.response?.data;
    const reason = (typeof data?.error === "object" ? data.error.errors?.[0]?.reason : undefined) ?? e?.errors?.[0]?.reason;
    const text = `${e?.message ?? ""} ${typeof data?.error === "string" ? data.error : ""}`;
    // Never include the raw message in the error data: it can contain URLs with tokens
    const fail = (message: string, code: string) => new CustomError(message, code, { status, reason });

    if (/invalid_client|unauthorized_client/.test(text)) { return fail("Google rejected the OAuth client ID/secret", "sync-drive-bad-client"); }
    if (status === 401 || /invalid_grant|invalid_token/.test(text)) { return fail("Google Drive sign-in expired", "sync-drive-auth"); }
    if (reason === "accessNotConfigured" || /has not been used in project|is disabled/.test(text)) { return fail("The Google Drive API is not enabled for this OAuth client's project", "sync-drive-api-disabled"); }
    if (reason === "storageQuotaExceeded") { return fail("Google Drive is full", "sync-drive-quota"); }
    if (status === 429 || reason === "userRateLimitExceeded" || reason === "rateLimitExceeded") { return fail("Google Drive is rate limiting requests", "sync-drive-rate-limit"); }
    if (status === 404) { return fail("The Google Drive sync folder cannot be found", "sync-store-unavailable"); }
    if ((status && status >= 500) || (typeof e?.code === "string" && NETWORK_CODES.has(e.code))) {
        return fail("Google Drive cannot be reached", "sync-drive-unavailable");
    }
    return fail("Google Drive returned an error", "sync-drive-error");
}

/**
 * DriveApi that signs in on first use and checks the target's Google account,
 * so a Drive store can be created synchronously like a folder store.
 */
export class LazyDriveApi implements DriveApi {
    private connected: Promise<DriveApi> | null = null;

    constructor(private readonly targetAccountId: string, private readonly connect: Connect) {}

    private api(): Promise<DriveApi> {
        this.connected ??= this.connect().then(({ api, accountId, email }) => {
            if (accountId !== this.targetAccountId) {
                throw new CustomError("This sync instance belongs to another Google account", "sync-drive-account-mismatch", { signedInAs: email });
            }
            return api;
        }).catch(e => {
            this.connected = null;
            throw mapDriveError(e);
        });
        return this.connected;
    }

    private async call<T>(fn: (api: DriveApi) => Promise<T>): Promise<T> {
        const api = await this.api();
        try {
            return await fn(api);
        } catch (e) {
            throw mapDriveError(e);
        }
    }

    public findChildren(parentId: string, name: string): Promise<DriveFile[]> { return this.call(a => a.findChildren(parentId, name)); }
    public listChildren(parentId: string): Promise<DriveFile[]> { return this.call(a => a.listChildren(parentId)); }
    public listAll(): Promise<DriveFile[]> { return this.call(a => a.listAll()); }
    public createFolder(parentId: string, name: string): Promise<DriveFile> { return this.call(a => a.createFolder(parentId, name)); }
    public upload(parentId: string, name: string, sourcePath: string, existingId?: string): Promise<DriveFile> { return this.call(a => a.upload(parentId, name, sourcePath, existingId)); }
    public uploadText(parentId: string, name: string, text: string, existingId?: string): Promise<DriveFile> { return this.call(a => a.uploadText(parentId, name, text, existingId)); }
    public downloadTo(id: string, destPath: string): Promise<void> { return this.call(a => a.downloadTo(id, destPath)); }
    public downloadText(id: string): Promise<string> { return this.call(a => a.downloadText(id)); }
    public move(id: string, fromParentId: string, toParentId: string): Promise<void> { return this.call(a => a.move(id, fromParentId, toParentId)); }
    public remove(id: string): Promise<void> { return this.call(a => a.remove(id)); }
}
