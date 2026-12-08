import { isBuiltInLevel, isContentPath, isInScope, isSynced, replayFolderOf, toManifestPath } from "main/services/instance-sync/sync-scope";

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

describe("replay folders and built-in levels", () => {
    it("finds replay folders of any leaderboard mod under UserData", () => {
        expect(replayFolderOf("UserData/BeatLeader/Replays/a.bsor")).toBe("UserData/BeatLeader/Replays/");
        expect(replayFolderOf("UserData/SomeNewBoard/replay/x/y.dat")).toBe("UserData/SomeNewBoard/replay/");
        expect(replayFolderOf("UserData/ScoreSaber/Replays/")).toBe("UserData/ScoreSaber/Replays/");
        expect(replayFolderOf("UserData/Mod/Replays")).toBeNull(); // a file named Replays
        expect(replayFolderOf("CustomSabers/Replays/a.saber")).toBeNull();
    });

    it("leaves replays out unless their folder is kept", () => {
        const file = "UserData/BeatLeader/Replays/a.bsor";
        expect(isSynced(file)).toBe(false);
        expect(isSynced("UserData/BeatLeader/Replays/")).toBe(false);
        expect(isSynced(file, { keepReplays: ["UserData/BeatLeader/Replays/"] })).toBe(true);
        expect(isSynced("UserData/LocalLeaderboard/Replays/b.bsor", { keepReplays: ["UserData/BeatLeader/Replays/"] })).toBe(false);
        expect(isSynced(file, { keepReplays: "all" })).toBe(true);
        expect(isSynced("UserData/BeatLeader/settings.json")).toBe(true);
    });

    it("never syncs built-in levels copied into CustomLevels", () => {
        expect(isBuiltInLevel("Beat Saber_Data/CustomLevels/Jaroslav Beck - Magic (Built in)/song.egg")).toBe(true);
        expect(isSynced("Beat Saber_Data/CustomLevels/Jaroslav Beck - Magic (Built in)/")).toBe(false);
        expect(isSynced("Beat Saber_Data/CustomLevels/1a2b (Magic - Someone)/song.egg")).toBe(true);
    });
});
