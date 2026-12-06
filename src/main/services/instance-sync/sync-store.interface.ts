import { InstanceIndex, InstanceIndexEntry, ManifestFileEntry, SyncManifest } from "./sync-manifest.model";

/**
 * Remote side of a sync. One implementation per transport (folder, Google Drive, zip).
 * All `path` arguments are manifest paths (forward slashes, relative to the instance).
 */
export interface SyncStore {
    readIndex(): Promise<InstanceIndex>;
    writeIndexEntry(entry: InstanceIndexEntry): Promise<void>;

    /** null when absent; rejects with RemoteStillSyncingError when present but unreadable (partially synced). */
    readManifest(instanceId: string): Promise<SyncManifest | null>;
    /** Manifest of an earlier revision kept in history/<revision>/; null when absent. */
    readHistoryManifest(instanceId: string, revision: string): Promise<SyncManifest | null>;
    /** Must be atomic: readers never see a partially written manifest. */
    writeManifest(manifest: SyncManifest): Promise<void>;

    /** Copy an uploaded file to a local absolute path. */
    readFileTo(instanceId: string, path: string, destAbsPath: string): Promise<void>;
    /** Upload a local absolute path as an instance file. */
    writeFile(instanceId: string, path: string, sourceAbsPath: string): Promise<void>;
    /** True only if the file exists remotely with the expected size and sha256. */
    hasFile(instanceId: string, path: string, expected: ManifestFileEntry): Promise<boolean>;
    removeFile(instanceId: string, path: string): Promise<void>;

    /** Move files to history/<revision>/ and store that revision's manifest there. */
    archiveToHistory(instanceId: string, revision: string, paths: string[], manifest: SyncManifest): Promise<void>;

    ensureReadme(instanceId: string): Promise<void>;
    /** Conflict copies created by third-party sync clients, as absolute paths or ids. */
    findConflictCopies(instanceId?: string): Promise<string[]>;
    /** Move conflict copies into history/conflict-copies/<timestamp>/ once the user resolved the conflict. */
    archiveConflictCopies(instanceId: string): Promise<void>;
    /** Delete all but the `keep` newest revisions in history/ (conflict-copies is left alone). */
    pruneHistory(instanceId: string, keep: number): Promise<void>;
}
