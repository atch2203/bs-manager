import { mkdtemp, rm } from "fs/promises";
import os from "os";
import path from "path";
import { KNOWN_TTL_MS, LookupCache, UNKNOWN_TTL_MS } from "main/services/instance-sync/lookup-cache";
import { createFetchableResolvers, ResolverDeps } from "main/services/instance-sync/fetchable-resolvers";
import { ScannedFile } from "main/services/instance-sync/instance-scanner";

describe("LookupCache", () => {
    let dir: string;
    let now: number;
    beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), "bsm-lookup-")); now = 1_000_000; });
    afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

    it("keeps known answers for a week and unknown ones for a day, across restarts", async () => {
        const file = path.join(dir, "lookup.json");
        const first = new LookupCache(file, () => now);
        await first.load();
        first.setAnswer("beatsaver", "known", true);
        first.setAnswer("beatsaver", "unknown", false);
        await first.save();

        const second = new LookupCache(file, () => now);
        await second.load();
        expect(second.answer("beatsaver", "known")).toBe(true);
        expect(second.answer("beatsaver", "unknown")).toBe(false);

        now += UNKNOWN_TTL_MS;
        expect(second.answer("beatsaver", "unknown")).toBeUndefined();
        expect(second.answer("beatsaver", "known")).toBe(true);
        now += KNOWN_TTL_MS;
        expect(second.answer("beatsaver", "known")).toBeUndefined();
    });

    it("reuses an md5 only while size and mtime are unchanged", async () => {
        const cache = new LookupCache(null);
        const compute = jest.fn(async () => "abc");

        await cache.md5("/a", 1, 10, compute);
        await cache.md5("/a", 1, 10, compute);
        expect(compute).toHaveBeenCalledTimes(1);
        await cache.md5("/a", 1, 11, compute);
        expect(compute).toHaveBeenCalledTimes(2);
    });
});

describe("resolvers with a lookup cache", () => {
    const ROOT = "/bs";
    const file = (p: string, mtimeMs = 0): ScannedFile => ({ path: p, absPath: `${ROOT}/${p}`, size: 1, mtimeMs });

    it("a second classification reads no map and asks BeatSaver and ModelSaber nothing", async () => {
        const hashForFolder = jest.fn(async (folder: string) => `hash-${path.basename(folder)}`);
        const findOnBeatSaver = jest.fn(async (hashes: string[]) => new Set(hashes.filter(h => h === "hash-a")));
        const existsOnModelSaber = jest.fn(async () => true);
        const deps: ResolverDeps = {
            mods: { getInstalledMods: async () => [], getAvailableMods: async () => [] },
            maps: { hashForFolder, findOnBeatSaver },
            models: { existsOnModelSaber },
            md5: async abs => `md5:${abs}`,
            cache: new LookupCache(null),
        };
        const files = [file("Beat Saber_Data/CustomLevels/a/info.dat"), file("Beat Saber_Data/CustomLevels/b/info.dat"), file("CustomSabers/x.saber")];

        const first = createFetchableResolvers(ROOT, deps);
        expect((await first.matchMaps(files)).maps.map(m => m.folder)).toEqual(["a"]);
        expect((await first.matchModels(files)).models).toHaveLength(1);
        const second = createFetchableResolvers(ROOT, deps);
        expect((await second.matchMaps(files)).maps.map(m => m.folder)).toEqual(["a"]);
        expect((await second.matchModels(files)).models).toHaveLength(1);

        expect(hashForFolder).toHaveBeenCalledTimes(2);
        expect(findOnBeatSaver).toHaveBeenCalledTimes(1);
        expect(existsOnModelSaber).toHaveBeenCalledTimes(1);

        // An edited map is hashed again (its hash is then still answered from the cache)
        await createFetchableResolvers(ROOT, deps).matchMaps([file("Beat Saber_Data/CustomLevels/a/info.dat", 5), files[1]]);
        expect(hashForFolder).toHaveBeenCalledTimes(3);
    });

    it("does not cache a failed ModelSaber lookup", async () => {
        const existsOnModelSaber = jest.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(true);
        const deps: ResolverDeps = {
            mods: { getInstalledMods: async () => [], getAvailableMods: async () => [] },
            maps: { hashForFolder: async () => null, findOnBeatSaver: async () => new Set<string>() },
            models: { existsOnModelSaber },
            md5: async abs => `md5:${abs}`,
            cache: new LookupCache(null),
        };
        const files = [file("CustomSabers/x.saber")];

        expect((await createFetchableResolvers(ROOT, deps).matchModels(files)).models).toHaveLength(0);
        expect((await createFetchableResolvers(ROOT, deps).matchModels(files)).models).toHaveLength(1);
    });
});
