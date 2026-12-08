import crypto from "crypto";
import { ScannedFile } from "./instance-scanner";
import { SyncStatus } from "./sync-manifest.model";
import { isContentPath } from "./sync-scope";
import { InstanceSyncState } from "./sync-state.repository";

/**
 * Identity of the local content: path + size + modification time of every in-scope content file
 * (no file is read, so status checks stay fast on big instances). Game build files are ignored.
 */
export function fingerprint(files: ScannedFile[]): string {
    const lines = files
        .filter(f => isContentPath(f.path))
        .map(f => `${f.path}\0${f.size}\0${Math.trunc(f.mtimeMs)}\n`)
        .sort();
    return FINGERPRINT_PREFIX + crypto.createHash("sha256").update(lines.join("")).digest("hex");
}

/** Marks size+mtime fingerprints; older states stored a content-hash fingerprint (see legacyFingerprint). */
export const FINGERPRINT_PREFIX = "v2:";

/** The fingerprint format before 1.6.0-sync.2 (path + sha256): `files` must be hashed. */
export function legacyFingerprint(files: ScannedFile[]): string {
    const lines = files
        .filter(f => isContentPath(f.path))
        .map(f => `${f.path}\0${f.sha256}\n`)
        .sort();
    return crypto.createHash("sha256").update(lines.join("")).digest("hex");
}

export function computeSyncStatus(args: {
    localFingerprint: string;
    state: InstanceSyncState | null;
    remoteRevision: string | null;
    conflictCopies: string[];
}): SyncStatus {
    const {localFingerprint, state, remoteRevision, conflictCopies} = args;
    const localChanged = (state === null && localFingerprint !== null) || (state !== null && localFingerprint !== state.lastSyncedFingerprint);
    const remoteChanged = (state === null && remoteRevision !== null) || (state !== null && remoteRevision !== state.lastSyncedRevision);
    if((localChanged && remoteChanged) || conflictCopies.length > 0){
        return "conflict"
    }
    if(localChanged){
        return "local-changed";
    }
    if(remoteChanged){
        return "remote-changed";
    }
    return "in-sync";
}
