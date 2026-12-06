import crypto from "crypto";
import { ScannedFile } from "./instance-scanner";
import { SyncStatus } from "./sync-manifest.model";
import { isContentPath } from "./sync-scope";
import { InstanceSyncState } from "./sync-state.repository";

/** Hash of every in-scope content file (path + sha256), independent of order. Game build files are ignored. */
export function fingerprint(files: ScannedFile[]): string {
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
