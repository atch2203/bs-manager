import { driveTarget, parseTarget } from "main/services/instance-sync/sync-target";

describe("sync targets", () => {
    it("treats plain paths as folders", () => {
        expect(parseTarget("/home/me/OneDrive/BSM")).toEqual({ kind: "folder", path: "/home/me/OneDrive/BSM" });
        expect(parseTarget("C:\\Users\\me\\Dropbox\\BSM")).toEqual({ kind: "folder", path: "C:\\Users\\me\\Dropbox\\BSM" });
    });

    it("parses Google Drive targets", () => {
        expect(parseTarget("gdrive://1234567890/1AbC_dEf-gh")).toEqual({ kind: "gdrive", accountId: "1234567890", rootId: "1AbC_dEf-gh" });
    });

    it("builds Google Drive targets", () => {
        expect(driveTarget("1234567890", "1AbC_dEf-gh")).toBe("gdrive://1234567890/1AbC_dEf-gh");
    });

    it.each(["gdrive://", "gdrive://acc", "gdrive://acc/", "gdrive://a/b/c", "gdrive://a b/c"])("rejects malformed Drive target %s", target => {
        expect(() => parseTarget(target)).toThrow(expect.objectContaining({ code: "sync-invalid-target" }));
    });
});
