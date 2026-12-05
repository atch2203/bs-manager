import { isContentPath, isInScope, toManifestPath } from "main/services/instance-sync/sync-scope";

describe("sync scope", () => {
    it("converts OS paths to forward-slash manifest paths", () => {
        expect(toManifestPath("UserData\\BeatLeader\\x.bsor")).toBe("UserData/BeatLeader/x.bsor");
        expect(toManifestPath("UserData/BeatLeader/x.bsor")).toBe("UserData/BeatLeader/x.bsor");
    });

    it("excludes default paths", () => {
        expect(isInScope("Logs/_latest.log")).toBe(false);
        expect(isInScope("IPA/Pending/Plugins/a.dll")).toBe(false);
        expect(isInScope("IPA/Backups/x")).toBe(false);
        expect(isInScope("metadata.config")).toBe(false);
        expect(isInScope("UserData/foo.json")).toBe(true);
    });

    it("applies extra excludes", () => {
        expect(isInScope("UserData/Big/cache.bin", ["UserData/Big/"])).toBe(false);
        expect(isInScope("UserData/Other.json", ["UserData/Big/"])).toBe(true);
    });

    it("identifies content paths", () => {
        expect(isContentPath("Plugins/SongCore.dll")).toBe(true);
        expect(isContentPath("Beat Saber_Data/Managed/Main.dll")).toBe(false);
        expect(isContentPath("CustomSabers/a.saber")).toBe(true);
        expect(isContentPath("Beat Saber_Data/CustomLevels/m/info.dat")).toBe(true);
        expect(isContentPath("PluginsExtra/a.dll")).toBe(false);
    });
});
