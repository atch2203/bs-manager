import { mkdir, readdir, readFile, realpath, stat, writeFile } from "fs/promises";
import path from "path";
import { hashFile } from "main/helpers/fs.helpers";
import { throwIfCancelled } from "./sync-errors";
import { isSynced, replayFolderOf, SyncScope, toManifestPath } from "./sync-scope";

export interface ScannedFile {
    /** Manifest path (forward slashes, relative to the instance root) */
    path: string;
    absPath: string;
    size: number;
    mtimeMs: number;
    /** Filled by hashFiles, only for files whose content must be known (uploaded files). */
    sha256?: string;
}

export interface HashCache {
    get(absPath: string, size: number, mtimeMs: number): string | undefined;
    set(absPath: string, size: number, mtimeMs: number, sha256: string): void;
}

export async function createJsonHashCache(filePath: string): Promise<HashCache & { save(): Promise<void> }> {
    let entries: Record<string, { size: number; mtimeMs: number; sha256: string }> = {};
    try {
        entries = JSON.parse(await readFile(filePath, "utf-8"));
    } catch {
        entries = {};
    }

    return {
        get: (absPath, size, mtimeMs) => {
            const entry = entries[absPath];
            return entry && entry.size === size && entry.mtimeMs === mtimeMs ? entry.sha256 : undefined;
        },
        set: (absPath, size, mtimeMs, sha256) => {
            entries[absPath] = { size, mtimeMs, sha256 };
        },
        save: async () => {
            await mkdir(path.dirname(filePath), { recursive: true });
            await writeFile(filePath, JSON.stringify(entries));
        },
    };
}

const PENDING_DIR = "IPA/Pending";

/** Collect in-scope files without reading them. */
async function walkFiles(
    absDir: string,
    relDir: string,
    scope: SyncScope,
    visitedDirs: Set<string>,
    onFile: (file: ScannedFile) => void,
): Promise<void> {
    const real = await realpath(absDir);
    if (visitedDirs.has(real)) {
        return;
    }
    visitedDirs.add(real);

    const entries = await readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
        const absPath = path.join(absDir, entry.name);
        const manifestPath = toManifestPath(relDir ? `${relDir}/${entry.name}` : entry.name);

        // stat follows symlinks/junctions, so linked folders are scanned as regular folders
        const st = await stat(absPath).catch((): null => null);
        if (!st) {
            continue;
        }

        if (st.isDirectory()) {
            if (isSynced(`${manifestPath}/`, scope)) {
                await walkFiles(absPath, manifestPath, scope, visitedDirs, onFile);
            }
            continue;
        }

        if (st.isFile() && isSynced(manifestPath, scope)) {
            onFile({ path: manifestPath, absPath, size: st.size, mtimeMs: st.mtimeMs });
        }
    }
}

/**
 * List the instance as the game will see it after its next launch: files waiting in IPA/Pending
 * (mods installed but not yet moved by IPA) are reported at their final path and win over installed copies.
 * Nothing is read: use hashFiles for the files whose content matters.
 */
export async function scanInstance(root: string, opts: SyncScope): Promise<ScannedFile[]> {
    const byPath = new Map<string, ScannedFile>();

    await walkFiles(root, "", opts, new Set(), file => byPath.set(file.path, file));

    const pendingRoot = path.join(root, ...PENDING_DIR.split("/"));
    if (await stat(pendingRoot).then(st => st.isDirectory()).catch(() => false)) {
        await walkFiles(pendingRoot, "", opts, new Set(), file => byPath.set(file.path, file));
    }

    // Plain code-unit order (not localeCompare) so manifests sort identically on every OS
    return [...byPath.values()].sort((a, b) => {
        if (a.path === b.path) { return 0; }
        return a.path < b.path ? -1 : 1;
    });
}

export interface ReplayFolder {
    /** Manifest folder path, e.g. "UserData/BeatLeader/Replays/" */
    path: string;
    files: number;
    bytes: number;
}

/** Replay folders of the instance (kept or not), with their size, largest first. */
export async function findReplayFolders(root: string, scope: SyncScope = {}): Promise<ReplayFolder[]> {
    const userData = path.join(root, "UserData");
    if (!(await stat(userData).then(st => st.isDirectory()).catch(() => false))) {
        return [];
    }
    const folders = new Map<string, ReplayFolder>();
    await walkFiles(userData, "UserData", { ...scope, keepReplays: "all" }, new Set(), file => {
        const folder = replayFolderOf(file.path);
        if (!folder) { return; }
        const entry = folders.get(folder) ?? { path: folder, files: 0, bytes: 0 };
        entry.files++;
        entry.bytes += file.size;
        folders.set(folder, entry);
    });
    return [...folders.values()].sort((a, b) => b.bytes - a.bytes);
}

/** Fill sha256 of `files` (cache first), reporting bytes done/total. */
export async function hashFiles(
    files: ScannedFile[],
    opts: { cache?: HashCache; onProgress?: (bytesDone: number, bytesTotal: number) => void; signal?: AbortSignal },
): Promise<void> {
    const bytesTotal = files.reduce((sum, f) => sum + f.size, 0);
    let bytesDone = 0;
    let lastReported = 0;
    opts.onProgress?.(0, bytesTotal);
    for (const f of files) {
        throwIfCancelled(opts.signal);
        let sha256 = opts.cache?.get(f.absPath, f.size, f.mtimeMs);
        if (!sha256) {
            sha256 = await hashFile(f.absPath, "sha256");
            opts.cache?.set(f.absPath, f.size, f.mtimeMs, sha256);
        }
        f.sha256 = sha256;
        bytesDone += f.size;
        // Throttled: about 200 updates per run
        if (bytesDone - lastReported >= bytesTotal / 200) {
            lastReported = bytesDone;
            opts.onProgress?.(bytesDone, bytesTotal);
        }
    }
    opts.onProgress?.(bytesDone, bytesTotal);
}
