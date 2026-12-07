import path from "path";
import { hashFile } from "main/helpers/fs.helpers";
import { MODEL_TYPE_FOLDERS } from "shared/models/models/constants";
import { MSModelType } from "shared/models/models/model-saber.model";
import { BbmFullMod, BbmModVersion } from "shared/models/mods/mod.interface";
import { FetchableResolvers } from "./content-classifier";
import { ScannedFile } from "./instance-scanner";
import { ManifestMap, ManifestMod, ManifestModel } from "./sync-manifest.model";
import { toManifestPath } from "./sync-scope";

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
        findOnBeatSaver(hashes: string[]): Promise<Set<string>>;
    };
    models: {
        existsOnModelSaber(md5: string): Promise<boolean>;
    };
    md5?(absPath: string): Promise<string>;
}

export function createFetchableResolvers(root: string, deps: ResolverDeps): FetchableResolvers {
    const md5 = deps.md5 ?? ((absPath: string) => hashFile(absPath, "md5"));

    const matchMods = async (files: ScannedFile[]): Promise<{ mods: ManifestMod[]; claimedPaths: Set<string> }> => {
        const installed = await deps.mods.getInstalledMods().catch((): BbmModVersion[] => []);
        const names = new Map<number, string>();
        (await deps.mods.getAvailableMods().catch((): BbmFullMod[] => [])).forEach(m => names.set(m.mod.id, m.mod.name));

        const filesByPath = new Map(files.map(f => [f.path, f]));
        const mods: ManifestMod[] = [];
        const claimedPaths = new Set<string>();

        for (const version of installed) {
            const modName = names.get(version.modId);
            let integrityPassed = version.contentHashes.length > 0;
            const pathsToAdd = new Set<string>();
            for(const contentHash of version.contentHashes){
                const { path: filePath, hash } = contentHash;
                const normalizedPath = toManifestPath(filePath);
                const file = filesByPath.get(normalizedPath);
                if(claimedPaths.has(normalizedPath) || file === undefined || await md5(file.absPath) !== hash){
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

        return { mods, claimedPaths };
    };

    const matchMaps = async (files: ScannedFile[]): Promise<{ maps: ManifestMap[]; claimedPaths: Set<string> }> => {
        const filesByFolder = new Map<string, ScannedFile[]>();
        for (const f of files) {
            if (!f.path.startsWith(CUSTOM_LEVELS_PREFIX)) { continue; }
            const rest = f.path.slice(CUSTOM_LEVELS_PREFIX.length);
            const slash = rest.indexOf("/");
            if (slash <= 0) { continue; }
            const folder = rest.slice(0, slash);
            filesByFolder.set(folder, [...(filesByFolder.get(folder) ?? []), f]);
        }

        const hashes = new Map<string, string>();
        for (const folder of filesByFolder.keys()) {
            const hash = await deps.maps.hashForFolder(path.join(root, CUSTOM_LEVELS_PREFIX, folder)).catch((): string => null);
            if (hash) { hashes.set(folder, hash.toLowerCase()); }
        }

        // A failed lookup must not look like "unknown map": that would upload every map
        const known = await deps.maps.findOnBeatSaver([...hashes.values()]);

        const maps: ManifestMap[] = [];
        const claimedPaths = new Set<string>();
        for (const [folder, hash] of hashes) {
            if (!known.has(hash)) { continue; }
            maps.push({ hash, folder });
            filesByFolder.get(folder).forEach(f => claimedPaths.add(f.path));
        }
        return { maps, claimedPaths };
    };

    const matchModels = async (files: ScannedFile[]): Promise<{ models: ManifestModel[]; claimedPaths: Set<string> }> => {
        const typeByFolder = new Map<string, MSModelType>(
            Object.entries(MODEL_TYPE_FOLDERS).map(([type, folder]) => [`${folder}/`, type as MSModelType])
        );

        const models: ManifestModel[] = [];
        const claimedPaths = new Set<string>();
        for (const f of files) {
            const slash = f.path.indexOf("/");
            const type = slash > 0 ? typeByFolder.get(f.path.slice(0, slash + 1)) : undefined;
            // Only files directly inside a model folder are models
            if (!type || f.path.indexOf("/", slash + 1) !== -1) { continue; }

            const hash = await md5(f.absPath);
            const exists = await deps.models.existsOnModelSaber(hash).catch(() => false);
            if (!exists) { continue; }

            models.push({ type, hash, file: f.path });
            claimedPaths.add(f.path);
        }
        return { models, claimedPaths };
    };

    return { matchMods, matchMaps, matchModels };
}
