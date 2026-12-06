import { ScannedFile } from "./instance-scanner";
import { ManifestContent, ManifestMap, ManifestMod, ManifestModel } from "./sync-manifest.model";
import { isContentPath } from "./sync-scope";

export interface FetchableResolvers {
    matchMods(files: ScannedFile[]): Promise<{ mods: ManifestMod[]; claimedPaths: Set<string> }>;
    matchMaps(files: ScannedFile[]): Promise<{ maps: ManifestMap[]; claimedPaths: Set<string> }>;
    matchModels(files: ScannedFile[]): Promise<{ models: ManifestModel[]; claimedPaths: Set<string> }>;
}

/**
 * Split scanned files into content that can be re-downloaded (mods, maps, models)
 * and content that must be uploaded (files). Game build files are omitted.
 */
export async function classifyInstance(files: ScannedFile[], resolvers: FetchableResolvers): Promise<ManifestContent> {
    const contentFiles = files.filter(f => isContentPath(f.path));

    const [mods, maps, models] = await Promise.all([
        // Resolvers see every file: a mod (e.g. BSIPA) can own files outside content roots
        resolvers.matchMods(files),
        resolvers.matchMaps(files),
        resolvers.matchModels(files),
    ]);

    const claimed = new Set([...mods.claimedPaths, ...maps.claimedPaths, ...models.claimedPaths]);

    const uploaded: ManifestContent["files"] = {};
    for (const f of contentFiles) {
        if (!claimed.has(f.path)) {
            uploaded[f.path] = { sha256: f.sha256, size: f.size };
        }
    }

    return { mods: mods.mods, maps: maps.maps, models: models.models, files: uploaded };
}
