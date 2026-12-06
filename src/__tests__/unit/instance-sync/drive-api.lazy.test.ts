import { LazyDriveApi, mapDriveError } from "main/services/instance-sync/drive-api.lazy";
import { FakeDriveApi } from "test-support/fake-drive-api";

describe("LazyDriveApi", () => {
    it("connects once, on first use", async () => {
        const fake = new FakeDriveApi();
        const connect = jest.fn(async () => ({ api: fake, accountId: "acc", email: "me@x" }));
        const api = new LazyDriveApi("acc", connect);

        await api.listChildren(fake.rootId);
        await api.listChildren(fake.rootId);

        expect(connect).toHaveBeenCalledTimes(1);
    });

    it("refuses a target that belongs to another Google account", async () => {
        const api = new LazyDriveApi("owner", async () => ({ api: new FakeDriveApi(), accountId: "someone-else", email: "else@x" }));

        await expect(api.listChildren("x")).rejects.toMatchObject({ code: "sync-drive-account-mismatch" });
    });
});

describe("mapDriveError", () => {
    it.each([
        [{ response: { status: 401 } }, "sync-drive-auth"],
        [{ message: "invalid_grant" }, "sync-drive-auth"],
        [{ code: "ENOTFOUND" }, "sync-drive-unavailable"],
        [{ code: "ECONNRESET" }, "sync-drive-unavailable"],
        [{ code: "ETIMEDOUT" }, "sync-drive-unavailable"],
        [{ response: { status: 503 } }, "sync-drive-unavailable"],
        [{ response: { status: 404 } }, "sync-store-unavailable"],
        [{ message: "unauthorized_client" }, "sync-drive-bad-client"],
        [{ response: { status: 403, data: { error: { errors: [{ reason: "storageQuotaExceeded" }] } } } }, "sync-drive-quota"],
        [{ response: { status: 403, data: { error: { errors: [{ reason: "accessNotConfigured" }] } } } }, "sync-drive-api-disabled"],
        [{ response: { status: 429 } }, "sync-drive-rate-limit"],
    ])("maps %o to %s", (error, code) => {
        expect(mapDriveError(error)).toMatchObject({ code });
    });

    it("keeps sync errors as they are", () => {
        const e = Object.assign(new Error("x"), { code: "sync-remote-still-syncing" });
        expect(mapDriveError(e)).toBe(e);
    });
});
