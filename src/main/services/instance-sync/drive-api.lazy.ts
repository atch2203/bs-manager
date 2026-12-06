import { CustomError } from "shared/models/exceptions/custom-error.class";
import { DriveApi, DriveFile } from "./drive-api";

type Connect = () => Promise<{ api: DriveApi; accountId: string; email: string }>;

const NETWORK_CODES = new Set(["ENOTFOUND", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH"]);

/** Turn Google/network errors into sync error codes the UI already explains; sync errors pass through. */
export function mapDriveError(error: unknown): Error {
    const e = error as { code?: string | number; message?: string; response?: { status?: number } };
    if (typeof e?.code === "string" && e.code.startsWith("sync-")) {
        return error as Error;
    }
    const status = e?.response?.status;
    if (status === 401 || /invalid_grant|invalid_token|unauthorized/i.test(e?.message ?? "")) {
        return new CustomError("Google Drive sign-in expired", "sync-drive-auth", e?.message);
    }
    if (status === 404 || (status && status >= 500) || (typeof e?.code === "string" && NETWORK_CODES.has(e.code))) {
        return new CustomError("Google Drive cannot be reached", "sync-store-unavailable", e?.message ?? String(e?.code ?? status));
    }
    return CustomError.fromError(error as Error, "sync-drive-error");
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
    public createFolder(parentId: string, name: string): Promise<string> { return this.call(a => a.createFolder(parentId, name)); }
    public upload(parentId: string, name: string, sourcePath: string, existingId?: string): Promise<string> { return this.call(a => a.upload(parentId, name, sourcePath, existingId)); }
    public uploadText(parentId: string, name: string, text: string, existingId?: string): Promise<string> { return this.call(a => a.uploadText(parentId, name, text, existingId)); }
    public downloadTo(id: string, destPath: string): Promise<void> { return this.call(a => a.downloadTo(id, destPath)); }
    public downloadText(id: string): Promise<string> { return this.call(a => a.downloadText(id)); }
    public move(id: string, fromParentId: string, toParentId: string): Promise<void> { return this.call(a => a.move(id, fromParentId, toParentId)); }
    public remove(id: string): Promise<void> { return this.call(a => a.remove(id)); }
}
