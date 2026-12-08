import { createFetchableResolvers, ResolverDeps } from "main/services/instance-sync/fetchable-resolvers";
import { ScannedFile } from "main/services/instance-sync/instance-scanner";
import { BbmFullMod, BbmModVersion } from "shared/models/mods/mod.interface";
import { MSModelType } from "shared/models/models/model-saber.model";

const ROOT = "/bs";
const file = (p: string): ScannedFile => ({ path: p, absPath: `${ROOT}/${p}`, size: 1, mtimeMs: 0, sha256: `sha-${p}` });

const modVersion = (id: number, modId: number, contentHashes: { path: string; hash: string }[]) =>
    ({ id, modId, modVersion: "1.0.0", contentHashes } as unknown as BbmModVersion);

function deps(overrides: Partial<{ mods: Partial<ResolverDeps["mods"]>; maps: Partial<ResolverDeps["maps"]>; models: Partial<ResolverDeps["models"]>; md5: ResolverDeps["md5"] }> = {}): ResolverDeps {
    return {
        mods: {
            getInstalledMods: async () => [],
            getAvailableMods: async () => [],
            ...overrides.mods,
        },
        maps: {
            hashForFolder: async () => "unknown",
            findOnBeatSaver: async () => new Set<string>(),
            ...overrides.maps,
        },
        models: {
            existsOnModelSaber: async () => false,
            ...overrides.models,
        },
        md5: overrides.md5 ?? (async (abs: string) => `md5:${abs}`),
    };
}

describe("fetchable resolvers", () => {
    describe("mods", () => {
        const songCore = modVersion(20, 2, [
            { path: "Plugins/SongCore.dll", hash: "md5:/bs/Plugins/SongCore.dll" },
            { path: "Libs/SongCoreLib.dll", hash: "md5:/bs/Libs/SongCoreLib.dll" },
        ]);
        const available = [{ mod: { id: 2, name: "SongCore" }, version: songCore }] as unknown as BbmFullMod[];

        it("claims a mod whose content hashes all match", async () => {
            const r = createFetchableResolvers(ROOT, deps({ mods: { getInstalledMods: async () => [songCore], getAvailableMods: async () => available } }));

            const result = await r.matchMods([file("Plugins/SongCore.dll"), file("Libs/SongCoreLib.dll"), file("UserData/x.json")]);

            expect(result.mods).toEqual([{ modId: 2, versionId: 20, name: "SongCore", version: "1.0.0", paths: ["Libs/SongCoreLib.dll", "Plugins/SongCore.dll"] }]);
            expect([...result.claimedPaths].sort()).toEqual(["Libs/SongCoreLib.dll", "Plugins/SongCore.dll"]);
        });

        it("does not claim a mod with one edited file", async () => {
            const r = createFetchableResolvers(ROOT, deps({
                mods: { getInstalledMods: async () => [songCore] },
                md5: async abs => (abs.endsWith("SongCoreLib.dll") ? "edited" : `md5:${abs}`),
            }));

            const result = await r.matchMods([file("Plugins/SongCore.dll"), file("Libs/SongCoreLib.dll")]);

            expect(result.mods).toEqual([]);
            expect(result.claimedPaths.size).toBe(0);
        });

        it("does not claim a mod with a missing file", async () => {
            const r = createFetchableResolvers(ROOT, deps({ mods: { getInstalledMods: async () => [songCore] } }));

            const result = await r.matchMods([file("Plugins/SongCore.dll")]);

            expect(result.mods).toEqual([]);
        });
    });

    describe("maps", () => {
        const mapFiles = [
            file("Beat Saber_Data/CustomLevels/1a2b (Song - Mapper)/info.dat"),
            file("Beat Saber_Data/CustomLevels/1a2b (Song - Mapper)/song.ogg"),
        ];

        it("claims a BeatSaver map folder", async () => {
            const r = createFetchableResolvers(ROOT, deps({ maps: { hashForFolder: async () => "abc", findOnBeatSaver: async () => new Set(["abc"]) } }));

            const result = await r.matchMaps(mapFiles);

            expect(result.maps).toEqual([{ hash: "abc", folder: "1a2b (Song - Mapper)" }]);
            expect(result.claimedPaths.size).toBe(2);
        });

        it("does not claim an unknown map", async () => {
            const r = createFetchableResolvers(ROOT, deps({ maps: { hashForFolder: async () => "abc", findOnBeatSaver: async () => new Set() } }));

            expect((await r.matchMaps(mapFiles)).maps).toEqual([]);
        });

        it("fails instead of uploading every map when BeatSaver cannot be reached", async () => {
            const offline = Object.assign(new Error("offline"), { code: "sync-upstream-unreachable" });
            const r = createFetchableResolvers(ROOT, deps({ maps: { hashForFolder: async () => "abc", findOnBeatSaver: () => Promise.reject(offline) } }));

            await expect(r.matchMaps(mapFiles)).rejects.toMatchObject({ code: "sync-upstream-unreachable" });
        });
    });

    describe("models", () => {
        it("claims a ModelSaber model", async () => {
            const r = createFetchableResolvers(ROOT, deps({ models: { existsOnModelSaber: async md5 => md5 === "md5:/bs/CustomSabers/x.saber" } }));

            const result = await r.matchModels([file("CustomSabers/x.saber"), file("CustomSabers/y.saber")]);

            expect(result.models).toEqual([{ type: MSModelType.Saber, hash: "md5:/bs/CustomSabers/x.saber", file: "CustomSabers/x.saber" }]);
            expect([...result.claimedPaths]).toEqual(["CustomSabers/x.saber"]);
        });

        it("does not claim when ModelSaber lookup fails", async () => {
            const r = createFetchableResolvers(ROOT, deps({ models: { existsOnModelSaber: () => Promise.reject(new Error("offline")) } }));

            expect((await r.matchModels([file("CustomSabers/x.saber")])).models).toEqual([]);
        });
    });

    it("reports maps checked", async () => {
        const events: [string, number, number][] = [];
        const r = createFetchableResolvers(ROOT, deps({ maps: { hashForFolder: async () => "abc", findOnBeatSaver: async () => new Set(["abc"]) } }), (phase, d, t) => events.push([phase, d, t]));

        await r.matchMaps([file("Beat Saber_Data/CustomLevels/A/info.dat"), file("Beat Saber_Data/CustomLevels/B/info.dat")]);

        expect(events.filter(e => e[0] === "maps").at(-1)).toEqual(["maps", 2, 2]);
    });
});
