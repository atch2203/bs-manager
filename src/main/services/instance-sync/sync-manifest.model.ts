import { MSModelType } from "shared/models/models/model-saber.model";

export const SYNC_MANIFEST_SCHEMA_VERSION = 1;

export interface ManifestFileEntry {
    sha256: string;
    size: number;
}

export interface ManifestGame {
    version: string;
    store: "steam" | "oculus";
    steamManifest?: string;
    oculusBinaryId?: string;
}

export interface ManifestMod {
    modId: number;
    versionId: number;
    name: string;
    version: string;
    /** Manifest paths of the mod's files (from BeatMods contentHashes) */
    paths: string[];
}

export interface ManifestMap {
    hash: string;
    /** Folder name directly under Beat Saber_Data/CustomLevels */
    folder: string;
}

export interface ManifestModel {
    type: MSModelType;
    /** ModelSaber md5 hash */
    hash: string;
    /** Manifest path of the model file */
    file: string;
}

export interface SyncManifest {
    schemaVersion: typeof SYNC_MANIFEST_SCHEMA_VERSION;
    instanceId: string;
    name: string;
    revision: string;
    parentRevision: string | null;
    createdAt: string;
    createdBy: string;
    game: ManifestGame;
    mods: ManifestMod[];
    maps: ManifestMap[];
    models: ManifestModel[];
    /** Uploaded files, keyed by manifest path (forward slashes) */
    files: Record<string, ManifestFileEntry>;
    /**
     * Replay folders this revision includes (e.g. "UserData/BeatLeader/Replays/"); other replay folders were
     * left out, so pulls leave them alone. Absent in manifests from before the option: every replay folder.
     */
    keepReplays?: string[];
}

export type ManifestContent = Pick<SyncManifest, "mods" | "maps" | "models" | "files">;

export interface InstanceIndexEntry {
    instanceId: string;
    name: string;
    gameVersion: string;
    revision: string;
    updatedAt: string;
}

export type InstanceIndex = Record<string, InstanceIndexEntry>;

export type SyncStatus = "in-sync" | "local-changed" | "remote-changed" | "conflict" | "remote-syncing";

/** What happens around a launch from the BS Manager window. */
export type LaunchSyncMode = "ask" | "auto" | "off";

/** What the version page needs to know about a version's sync link. */
export type SyncInfo =
    | { linked: false }
    | {
          linked: true;
          /** null when the status could not be read (see errorCode). */
          status: SyncStatus | null;
          errorCode?: string;
          name?: string;
          storeTarget: string;
          launchMode: LaunchSyncMode;
          lastSyncedAt?: string;
          /** User-added excluded paths (defaults are always excluded). */
          extraExcludes: string[];
          /** Replay folders synced for this instance (others are left out). */
          keepReplays: string[];
      };

/** Progress of one phase of a sync operation (sent as Progression.extra). */
export interface SyncPhaseProgress {
    phase: "mods" | "maps" | "beatsaver" | "models" | "hash" | "remote" | "upload" | "download" | "zip" | "mod-installs" | "map-downloads" | "model-downloads";
    done: number;
    total: number;
    unit: "bytes" | "items";
}

export type SyncProgressReporter = (phase: SyncPhaseProgress["phase"], done: number, total: number, unit: SyncPhaseProgress["unit"]) => void;
