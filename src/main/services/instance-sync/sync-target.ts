import { CustomError } from "shared/models/exceptions/custom-error.class";

export type SyncTarget =
    | { kind: "folder"; path: string }
    | { kind: "gdrive"; accountId: string; rootId: string };

const DRIVE_PREFIX = "gdrive://";
const DRIVE_ID = /^[A-Za-z0-9_-]+$/;

/** Folder paths are stored as-is; Google Drive targets as gdrive://<accountId>/<rootFolderId>. */
export function parseTarget(target: string): SyncTarget {
    if (!target.startsWith(DRIVE_PREFIX)) {
        return { kind: "folder", path: target };
    }
    const parts = target.slice(DRIVE_PREFIX.length).split("/");
    if (parts.length !== 2 || !parts.every(p => DRIVE_ID.test(p))) {
        throw new CustomError(`Invalid Google Drive sync target: ${target}`, "sync-invalid-target");
    }
    return { kind: "gdrive", accountId: parts[0], rootId: parts[1] };
}

export function driveTarget(accountId: string, rootId: string): string {
    return `${DRIVE_PREFIX}${accountId}/${rootId}`;
}
