import { ManifestContent } from "./sync-manifest.model";

export type ConflictItemKind = "mod" | "map" | "model" | "file";
export type ConflictChange = "added" | "removed" | "changed";

export interface ConflictItem {
    kind: ConflictItemKind;
    key: string;
    label: string;
    local?: ConflictChange;
    remote?: ConflictChange;
    localDetail?: string;
    remoteDetail?: string;
}

export interface ConflictReport {
    /** False when the last common sync point is unknown: everything that differs is listed in `both`. */
    hasBase: boolean;
    both: ConflictItem[];
    localOnly: ConflictItem[];
    remoteOnly: ConflictItem[];
    /** When the synced copy was last pushed, and whether it was by this PC. */
    remoteChangedAt?: string;
    remoteChangedByThisPc?: boolean;
    /** When this PC last synced. */
    localLastSyncedAt?: string;
    /** Conflict copies left by the sync client (file names). */
    conflictCopies?: string[];
}

/** One comparable entry: `value` decides equality, `detail` is shown to the user. */
interface Entry {
    kind: ConflictItemKind;
    label: string;
    value: string;
    detail: string;
}

function entries(content: ManifestContent): Map<string, Entry> {
    const map = new Map<string, Entry>();
    for (const m of content.mods) {
        map.set(`mod:${m.modId}`, { kind: "mod", label: m.name || `mod ${m.modId}`, value: String(m.versionId), detail: m.version });
    }
    for (const m of content.maps) {
        map.set(`map:${m.hash}`, { kind: "map", label: m.folder, value: m.hash, detail: m.hash });
    }
    for (const m of content.models) {
        map.set(`model:${m.file}`, { kind: "model", label: m.file, value: m.hash, detail: m.hash });
    }
    for (const [p, f] of Object.entries(content.files)) {
        map.set(`file:${p}`, { kind: "file", label: p, value: f.sha256, detail: f.sha256.slice(0, 8) });
    }
    return map;
}

function changeFrom(before: Entry | undefined, after: Entry | undefined): ConflictChange | undefined {
    if (!before && after) { return "added"; }
    if (before && !after) { return "removed"; }
    if (before && after && before.value !== after.value) { return "changed"; }
    return undefined;
}

function item(key: string, local: Entry | undefined, remote: Entry | undefined, localChange?: ConflictChange, remoteChange?: ConflictChange): ConflictItem {
    const any = local ?? remote;
    const result: ConflictItem = { kind: any.kind, key, label: any.label };
    if (localChange) { result.local = localChange; }
    if (remoteChange) { result.remote = remoteChange; }
    if (local) { result.localDetail = local.detail; }
    if (remote) { result.remoteDetail = remote.detail; }
    return result;
}

/** Without a base: how one side differs from the other. */
function sideChange(side: Entry | undefined, other: Entry | undefined): ConflictChange {
    if (!side) { return "removed"; }
    return other ? "changed" : "added";
}

/** Information-only view of what differs between this PC and the sync folder, relative to their last common sync. */
export function buildConflictReport(base: ManifestContent | null, local: ManifestContent, remote: ManifestContent): ConflictReport {
    const baseEntries = base ? entries(base) : null;
    const localEntries = entries(local);
    const remoteEntries = entries(remote);
    const keys = [...new Set([...(baseEntries?.keys() ?? []), ...localEntries.keys(), ...remoteEntries.keys()])].sort();

    const report: ConflictReport = { hasBase: !!baseEntries, both: [], localOnly: [], remoteOnly: [] };

    for (const key of keys) {
        const l = localEntries.get(key);
        const r = remoteEntries.get(key);

        if (!baseEntries) {
            if (l?.value === r?.value) { continue; }
            report.both.push(item(key, l, r, sideChange(l, r), sideChange(r, l)));
            continue;
        }

        const b = baseEntries.get(key);
        const localChange = changeFrom(b, l);
        const remoteChange = changeFrom(b, r);
        if (!localChange && !remoteChange) { continue; }
        if (localChange && remoteChange) {
            if (l?.value === r?.value) { continue; } // same end result on both sides
            report.both.push(item(key, l, r, localChange, remoteChange));
        } else if (localChange) {
            report.localOnly.push(item(key, l, r, localChange));
        } else {
            report.remoteOnly.push(item(key, l, r, undefined, remoteChange));
        }
    }
    return report;
}
