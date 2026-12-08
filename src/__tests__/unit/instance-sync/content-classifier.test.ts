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

    it("hashes only the files it uploads", async () => {
        const tmp = await import("fs/promises").then(fs => fs.mkdtemp(require("path").join(require("os").tmpdir(), "bsm-classify-")));
        const fs = await import("fs/promises");
        const pathMod = await import("path");
        const make = async (rel: string, content: string): Promise<ScannedFile> => {
            const abs = pathMod.join(tmp, rel.replace(/\//g, "_"));
            await fs.writeFile(abs, content);
            return { path: rel, absPath: abs, size: content.length, mtimeMs: 0 };
        };
        const upload = await make("UserData/cfg.json", "cfg");
        const map = await make("Beat Saber_Data/CustomLevels/M/song.ogg", "audio");
        const game = await make("Beat Saber_Data/Managed/Main.dll", "game");
        const resolvers: FetchableResolvers = {
            ...noneClaimed,
            matchMaps: async () => ({ maps: [{ hash: "h", folder: "M" }], claimedPaths: new Set([map.path]) }),
        };

        const result = await classifyInstance([upload, map, game], resolvers);

        expect(result.files["UserData/cfg.json"].sha256).toHaveLength(64);
        expect(map.sha256).toBeUndefined();
        expect(game.sha256).toBeUndefined();
        await fs.rm(tmp, { recursive: true, force: true });
    });
});
