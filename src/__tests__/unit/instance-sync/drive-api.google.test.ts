import { escapeDriveQueryValue, toDriveFile } from "main/services/instance-sync/drive-api.google";

describe("Drive query escaping", () => {
    it("escapes quotes and backslashes", () => {
        expect(escapeDriveQueryValue("1a (Don't Stop)")).toBe("1a (Don\\'t Stop)");
        expect(escapeDriveQueryValue("a\\b")).toBe("a\\\\b");
        expect(escapeDriveQueryValue("it's a\\'trap")).toBe("it\\'s a\\\\\\'trap");
    });
});

describe("Drive file mapping (I4)", () => {
    it("prefers the sha256 BS Manager stored with the content", () => {
        expect(toDriveFile({ id: "1", name: "a", size: "3", appProperties: { bsmSha256: "ours" }, sha256Checksum: "drive", modifiedTime: "t" }).sha256).toBe("ours");
        expect(toDriveFile({ id: "1", name: "a", size: "3", sha256Checksum: "drive", modifiedTime: "t" }).sha256).toBe("drive");
        expect(toDriveFile({ id: "1", name: "a", size: "3", modifiedTime: "t" }).sha256).toBeUndefined();
    });
});
