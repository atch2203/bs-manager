import path from "path";
import { hashFile } from "main/helpers/fs.helpers";
import { MODEL_TYPE_FOLDERS } from "shared/models/models/constants";
import { MSModelType } from "shared/models/models/model-saber.model";
import { BbmFullMod, BbmModVersion } from "shared/models/mods/mod.interface";
import { ClassifyContext, FetchableResolvers } from "./content-classifier";
import { throwIfCancelled } from "./sync-errors";
import { ScannedFile } from "./instance-scanner";
import { ManifestMap, ManifestMod, ManifestModel, SyncProgressReporter } from "./sync-manifest.model";
import { toManifestPath } from "./sync-scope";
import { LookupCache } from "./lookup-cache";

const CUSTOM_LEVELS_PREFIX = "Beat Saber_Data/CustomLevels/";

/** Dependencies already bound to one version (wired in InstanceSyncService). */
export interface ResolverDeps {
    mods: {
        getInstalledMods(): Promise<BbmModVersion[]>;
        getAvailableMods(): Promise<BbmFullMod[]>;
    };
    maps: {
        hashForFolder(absFolder: string): Promise<string>;
        /** Returns the subset of hashes BeatSaver knows. */
        findOnBeatSaver(hashes: string[], opts?: { onProgress?: (done: number, total: number) => void; signal?: AbortSignal }): Promise<Set<string>>;
    };
    models: {
        existsOnModelSaber(md5: string): Promise<boolean>;
    };
    md5?(absPath: string): Promise<string>;
    /** Remembers file md5s, map hashes and BeatSaver/ModelSaber answers between syncs. */
    cache?: LookupCache;
}

/** Changes when any file of a map folder is added, removed or modified. */
function folderFingerprint(files: ScannedFile[]): string {
    return files.map(f => `${f.path}:${f.size}:${Math.trunc(f.mtimeMs)}`).sort().join("|");
}

export function createFetchableResolvers(root: string, deps: ResolverDeps, defaultReport?: SyncProgressReporter): FetchableResolvers {
    const md5Of = deps.md5 ?? ((absPath: string) => hashFile(absPath, "md5"));
    const { cache } = deps;
    const md5 = (f: ScannedFile): Promise<string> => (cache ? cache.md5(f.absPath, f.size, f.mtimeMs, () => md5Of(f.absPath)) : md5Of(f.absPath));
    const reporter = (ctx?: ClassifyContext): SyncProgressReporter => ctx?.report ?? defaultReport ?? (() => undefined);

    const matchMods = async (files: ScannedFile[], ctx?: ClassifyContext): Promise<{ mods: ManifestMod[]; claimedPaths: Set<string> }> => {
        const report = reporter(ctx);
        await cache?.load();
        // Listing installed mods reads every plugin's manifest: no count is known yet
        report("mods", 0, 0, "items");
        const installed = await deps.mods.getInstalledMods().catch((): BbmModVersion[] => []);
        const names = new Map<number, string>();
        (await deps.mods.getAvailableMods().catch((): BbmFullMod[] => [])).forEach(m => names.set(m.mod.id, m.mod.name));

        const filesByPath = new Map(files.map(f => [f.path, f]));
        const mods: ManifestMod[] = [];
        const claimedPaths = new Set<string>();

        let checked = 0;
        for (const version of installed) {
            throwIfCancelled(ctx?.signal);
            report("mods", checked++, installed.length, "items");
            const modName = names.get(version.modId);
            let integrityPassed = version.contentHashes.length > 0;
            const pathsToAdd = new Set<string>();
            for(const contentHash of version.contentHashes){
                const { path: filePath, hash } = contentHash;
                const normalizedPath = toManifestPath(filePath);
                const file = filesByPath.get(normalizedPath);
                if(claimedPaths.has(normalizedPath) || file === undefined || await md5(file) !== hash){
                    integrityPassed = false;
                    break;
                }
                pathsToAdd.add(normalizedPath);
            }
            if(integrityPassed){
                mods.push({
                    modId: version.modId,
                    versionId: version.id,
                    name: modName || "",
                    version: version.modVersion,
                    paths: [...pathsToAdd].sort(),
                });
                pathsToAdd.forEach(filePath => claimedPaths.add(filePath));
            }
        }

        report("mods", installed.length, installed.length, "items");
        await cache?.save();
        return { mods, claimedPaths };
    };

    const matchMaps = async (files: ScannedFile[], ctx?: ClassifyContext): Promise<{ maps: ManifestMap[]; claimedPaths: Set<string> }> => {
        const report = reporter(ctx);
        const filesByFolder = new Map<string, ScannedFile[]>();
        for (const f of files) {
            if (!f.path.startsWith(CUSTOM_LEVELS_PREFIX)) { continue; }
            const rest = f.path.slice(CUSTOM_LEVELS_PREFIX.length);
            const slash = rest.indexOf("/");
            if (slash <= 0) { continue; }
            const folder = rest.slice(0, slash);
            filesByFolder.set(folder, [...(filesByFolder.get(folder) ?? []), f]);
        }

        await cache?.load();
        const hashes = new Map<string, string>();
        const folders = [...filesByFolder.keys()];
        report("maps", 0, folders.length, "items");
        for (const [index, folder] of folders.entries()) {
            throwIfCancelled(ctx?.signal);
            if (index % 25 === 0) { report("maps", index, folders.length, "items"); }
            const absFolder = path.join(root, CUSTOM_LEVELS_PREFIX, folder);
            const compute = () => deps.maps.hashForFolder(absFolder).catch((): string => null);
            const hash = cache ? await cache.mapHash(absFolder, folderFingerprint(filesByFolder.get(folder)), compute) : await compute();
            if (hash) { hashes.set(folder, hash.toLowerCase()); }
        }
        report("maps", folders.length, folders.length, "items");

        // Only hashes without a recent answer are asked about. A failed lookup throws (it must not look like
        // "unknown map": that would upload every map), so only real answers are cached.
        const known = new Set<string>();
        const unanswered: string[] = [];
        for (const hash of new Set(hashes.values())) {
            const cached = cache?.answer("beatsaver", hash);
            if (cached === undefined) { unanswered.push(hash); } else if (cached) { known.add(hash); }
        }
        if (unanswered.length) {
            const found = await deps.maps.findOnBeatSaver(unanswered, { onProgress: (d, t) => report("beatsaver", d, t, "items"), signal: ctx?.signal });
            for (const hash of unanswered) {
                cache?.setAnswer("beatsaver", hash, found.has(hash));
                if (found.has(hash)) { known.add(hash); }
            }
        }
        await cache?.save();

        const maps: ManifestMap[] = [];
        const claimedPaths = new Set<string>();
        for (const [folder, hash] of hashes) {
            if (!known.has(hash)) { continue; }
            maps.push({ hash, folder });
            filesByFolder.get(folder).forEach(f => claimedPaths.add(f.path));
        }
        return { maps, claimedPaths };
    };

    const matchModels = async (files: ScannedFile[], ctx?: ClassifyContext): Promise<{ models: ManifestModel[]; claimedPaths: Set<string> }> => {
        const report = reporter(ctx);
        const typeByFolder = new Map<string, MSModelType>(
            Object.entries(MODEL_TYPE_FOLDERS).map(([type, folder]) => [`${folder}/`, type as MSModelType])
        );

        const models: ManifestModel[] = [];
        const claimedPaths = new Set<string>();
        const candidates = files.flatMap(f => {
            const slash = f.path.indexOf("/");
            const type = slash > 0 ? typeByFolder.get(f.path.slice(0, slash + 1)) : undefined;
            // Only files directly inside a model folder are models
            return type && f.path.indexOf("/", slash + 1) === -1 ? [{ f, type }] : [];
        });
        for (const [index, { f, type }] of candidates.entries()) {
            throwIfCancelled(ctx?.signal);
            report("models", index, candidates.length, "items");

            const hash = await md5(f);
            let exists = cache?.answer("modelsaber", hash);
            if (exists === undefined) {
                // An error is not an answer: not cached, and the model is uploaded this time
                exists = await deps.models.existsOnModelSaber(hash).then(answer => {
                    cache?.setAnswer("modelsaber", hash, answer);
                    return answer;
                }, () => false);
            }
            if (!exists) { continue; }

            models.push({ type, hash, file: f.path });
            claimedPaths.add(f.path);
        }
        if (candidates.length) { report("models", candidates.length, candidates.length, "items"); }
        await cache?.save();
        return { models, claimedPaths };
    };

    return { matchMods, matchMaps, matchModels };
}
