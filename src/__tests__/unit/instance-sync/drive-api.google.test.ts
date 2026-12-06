import { escapeDriveQueryValue } from "main/services/instance-sync/drive-api.google";

describe("Drive query escaping", () => {
    it("escapes quotes and backslashes", () => {
        expect(escapeDriveQueryValue("1a (Don't Stop)")).toBe("1a (Don\\'t Stop)");
        expect(escapeDriveQueryValue("a\\b")).toBe("a\\\\b");
        expect(escapeDriveQueryValue("it's a\\'trap")).toBe("it\\'s a\\\\\\'trap");
    });
});
