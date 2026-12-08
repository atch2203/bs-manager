import { HashCache, hashFiles, ScannedFile } from "./instance-scanner";
import { ManifestContent, ManifestMap, ManifestMod, ManifestModel, SyncProgressReporter } from "./sync-manifest.model";
import { isContentPath } from "./sync-scope";

/** Progress reporting and cancellation for one classification run. */
export interface ClassifyContext {
    report?: SyncProgressReporter;
    signal?: AbortSignal;
}

export interface FetchableResolvers {
    matchMods(files: ScannedFile[], ctx?: ClassifyContext): Promise<{ mods: ManifestMod[]; claimedPaths: Set<string> }>;
    matchMaps(files: ScannedFile[], ctx?: ClassifyContext): Promise<{ maps: ManifestMap[]; claimedPaths: Set<string> }>;
    matchModels(files: ScannedFile[], ctx?: ClassifyContext): Promise<{ models: ManifestModel[]; claimedPaths: Set<string> }>;
}

/**
 * Split scanned files into content that can be re-downloaded (mods, maps, models)
 * and content that must be uploaded (files). Game build files are omitted.
 */
export async function classifyInstance(files: ScannedFile[], resolvers: FetchableResolvers, ctx: ClassifyContext & { cache?: HashCache } = {}): Promise<ManifestContent> {
    const contentFiles = files.filter(f => isContentPath(f.path));

    // One after another (not in parallel) so progress phases read in order
    // Resolvers see every file: a mod (e.g. BSIPA) can own files outside content roots
    const mods = await resolvers.matchMods(files, ctx);
    const maps = await resolvers.matchMaps(files, ctx);
    const models = await resolvers.matchModels(files, ctx);

    const claimed = new Set([...mods.claimedPaths, ...maps.claimedPaths, ...models.claimedPaths]);
    const toUpload = contentFiles.filter(f => !claimed.has(f.path));

    // Only uploaded files need their content hash (game files and re-downloadable content never do)
    await hashFiles(toUpload.filter(f => !f.sha256), {
        cache: ctx.cache,
        signal: ctx.signal,
        onProgress: (done, total) => ctx.report?.("hash", done, total, "bytes"),
    });

    const uploaded: ManifestContent["files"] = {};
    for (const f of toUpload) {
        uploaded[f.path] = { sha256: f.sha256, size: f.size };
    }

    return { mods: mods.mods, maps: maps.maps, models: models.models, files: uploaded };
}
