import { ManifestContent, ManifestMap, ManifestMod, ManifestModel, SyncManifest } from "./sync-manifest.model";

export interface PullPlan {
    writeFiles: string[];
    deleteFiles: string[];
    installMods: ManifestMod[];
    uninstallModIds: number[];
    downloadMaps: ManifestMap[];
    /** Folder names under Beat Saber_Data/CustomLevels */
    deleteMapFolders: string[];
    downloadModels: ManifestModel[];
    deleteModelFiles: string[];
}

const CUSTOM_LEVELS_PREFIX = "Beat Saber_Data/CustomLevels/";

/** True if `manifestPath` belongs to anything the remote manifest describes. */
export function remoteClaims(remote: SyncManifest, manifestPath: string): boolean {
    if (manifestPath in remote.files) { return true; }
    if (remote.mods.some(m => m.paths?.includes(manifestPath))) { return true; }
    if (remote.models.some(m => m.file === manifestPath)) { return true; }
    return remote.maps.some(m => manifestPath.startsWith(`${CUSTOM_LEVELS_PREFIX}${m.folder}/`));
}

export function diffForPull(local: ManifestContent, remote: SyncManifest): PullPlan {
    const localModVersions = new Set(local.mods.map(m => m.versionId));
    const remoteModIds = new Set(remote.mods.map(m => m.modId));
    const localMapHashes = new Set(local.maps.map(m => m.hash));
    const remoteMapHashes = new Set(remote.maps.map(m => m.hash));
    const modelKey = (m: ManifestModel) => `${m.file}\0${m.hash}`;
    const localModels = new Set(local.models.map(modelKey));
    const remoteModels = new Set(remote.models.map(modelKey));

    return {
        writeFiles: Object.entries(remote.files)
            .filter(([p, e]) => local.files[p]?.sha256 !== e.sha256)
            .map(([p]) => p),
        // Only delete what the remote claims in no category: a local file may be a remote map/mod/model
        // that this side failed to recognise (e.g. BeatSaver or BeatMods unreachable)
        deleteFiles: Object.keys(local.files).filter(p => !remoteClaims(remote, p)),
        installMods: remote.mods.filter(m => !localModVersions.has(m.versionId)),
        // A mod whose version changes is reinstalled, never uninstalled (that would remove the new version)
        uninstallModIds: local.mods.filter(m => !remoteModIds.has(m.modId)).map(m => m.modId),
        downloadMaps: remote.maps.filter(m => !localMapHashes.has(m.hash)),
        deleteMapFolders: local.maps.filter(m => !remoteMapHashes.has(m.hash)).map(m => m.folder),
        downloadModels: remote.models.filter(m => !localModels.has(modelKey(m))),
        deleteModelFiles: local.models.filter(m => !remoteModels.has(modelKey(m))).map(m => m.file),
    };
}
