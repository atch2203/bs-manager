import { classifyInstance, FetchableResolvers } from "main/services/instance-sync/content-classifier";
import { ScannedFile } from "main/services/instance-sync/instance-scanner";

const file = (p: string, sha256 = `sha-${p}`, size = 10): ScannedFile => ({ path: p, absPath: `/root/${p}`, size, mtimeMs: 0, sha256 });

const noneClaimed: FetchableResolvers = {
    matchMods: async () => ({ mods: [], claimedPaths: new Set() }),
    matchMaps: async () => ({ maps: [], claimedPaths: new Set() }),
    matchModels: async () => ({ models: [], claimedPaths: new Set() }),
};

describe("classifyInstance", () => {
    it("uploads unclaimed content files", async () => {
        const result = await classifyInstance([file("UserData/cfg.json", "abc", 42)], noneClaimed);

        expect(result.files["UserData/cfg.json"]).toEqual({ sha256: "abc", size: 42 });
    });

    it("references claimed files instead of uploading them", async () => {
        const resolvers: FetchableResolvers = {
            ...noneClaimed,
            matchMods: async () => ({
                mods: [{ modId: 1, versionId: 2, name: "SongCore", version: "3.0.0", paths: [] }],
                claimedPaths: new Set(["Plugins/SongCore.dll"]),
            }),
        };

        const result = await classifyInstance([file("Plugins/SongCore.dll")], resolvers);

        expect(result.mods).toHaveLength(1);
        expect(result.files["Plugins/SongCore.dll"]).toBeUndefined();
    });

    it("omits game build files", async () => {
        const result = await classifyInstance([file("Beat Saber_Data/Managed/Main.dll")], noneClaimed);

        expect(result.files).toEqual({});
        expect(result.mods).toEqual([]);
        expect(result.maps).toEqual([]);
        expect(result.models).toEqual([]);
    });
});
