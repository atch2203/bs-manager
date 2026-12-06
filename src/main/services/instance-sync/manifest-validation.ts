import { CustomError } from "shared/models/exceptions/custom-error.class";
import { MODEL_TYPE_FOLDERS } from "shared/models/models/constants";
import { SyncManifest } from "./sync-manifest.model";
import { isContentPath, isInScope } from "./sync-scope";

const MODEL_FOLDERS = new Set<string>(Object.values(MODEL_TYPE_FOLDERS));
const WINDOWS_ILLEGAL_CHARS = new Set(["<", ">", ":", "\"", "|", "?", "*"]);
const hasIllegalWindowsChar = (seg: string) => [...seg].some(c => WINDOWS_ILLEGAL_CHARS.has(c) || c.charCodeAt(0) < 32);
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Relative, forward-slash path with no empty, "." or ".." segments. */
function isSafeRelative(p: string): boolean {
    if (!p || p.startsWith("/") || p.includes("\\") || /^[a-zA-Z]:/.test(p)) {
        return false;
    }
    return p.split("/").every(seg => seg !== "" && seg !== "." && seg !== "..");
}

function isSafeSegment(name: string): boolean {
    return !!name && !name.includes("/") && !name.includes("\\") && name !== "." && name !== "..";
}

/**
 * Reject a remote manifest that would write outside the instance, outside sync scope,
 * or (on Windows) to names the filesystem cannot hold. Throws before anything is touched.
 */
export function validateRemoteManifest(remote: SyncManifest, platform: NodeJS.Platform = process.platform): void {
    const invalid: string[] = [];

    for (const p of Object.keys(remote.files)) {
        if (!isSafeRelative(p) || !isContentPath(p) || !isInScope(p)) { invalid.push(p); }
    }
    for (const map of remote.maps) {
        if (!isSafeSegment(map.folder)) { invalid.push(`map:${map.folder}`); }
    }
    for (const model of remote.models) {
        const segments = model.file.split("/");
        if (!isSafeRelative(model.file) || segments.length !== 2 || !MODEL_FOLDERS.has(segments[0])) { invalid.push(model.file); }
    }
    for (const mod of remote.mods) {
        for (const p of mod.paths ?? []) {
            if (!isSafeRelative(p)) { invalid.push(p); }
        }
    }
    if (invalid.length) {
        throw new CustomError("Remote manifest contains unsafe paths", "sync-invalid-manifest", invalid);
    }

    if (platform !== "win32") {
        return;
    }

    const targets = [...Object.keys(remote.files), ...remote.models.map(m => m.file), ...remote.maps.map(m => `Beat Saber_Data/CustomLevels/${m.folder}`)];
    const incompatible: string[] = [];
    const seen = new Map<string, string>();
    for (const p of targets) {
        const bad = p.split("/").some(seg => hasIllegalWindowsChar(seg) || /[. ]$/.test(seg) || WINDOWS_RESERVED.test(seg));
        if (bad) { incompatible.push(p); }
        const folded = p.toLowerCase();
        if (seen.has(folded) && seen.get(folded) !== p) { incompatible.push(p); }
        seen.set(folded, p);
    }
    if (incompatible.length) {
        throw new CustomError("Remote manifest has names this OS cannot store", "sync-incompatible-names", incompatible);
    }
}
