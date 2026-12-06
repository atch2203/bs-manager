import { mkdir, readdir, readFile, realpath, stat, writeFile } from "fs/promises";
import path from "path";
import { hashFile } from "main/helpers/fs.helpers";
import { isInScope, toManifestPath } from "./sync-scope";

export interface ScannedFile {
    /** Manifest path (forward slashes, relative to the instance root) */
    path: string;
    absPath: string;
    size: number;
    mtimeMs: number;
    sha256: string;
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

export async function scanInstance(root: string, opts: { extraExcludes?: string[]; cache?: HashCache }): Promise<ScannedFile[]> {
    const result: ScannedFile[] = [];
    const visitedDirs = new Set<string>();

    const walk = async (absDir: string, relDir: string): Promise<void> => {
        const real = await realpath(absDir);
        if (visitedDirs.has(real)) {
            return;
        }
        visitedDirs.add(real);

        const entries = await readdir(absDir, { withFileTypes: true });
        for (const entry of entries) {
            const absPath = path.join(absDir, entry.name);
            const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
            const manifestPath = toManifestPath(relPath);

            // stat follows symlinks/junctions, so linked folders are scanned as regular folders
            const st = await stat(absPath).catch((): null => null);
            if (!st) {
                continue;
            }

            if (st.isDirectory()) {
                if (isInScope(`${manifestPath}/`, opts.extraExcludes)) {
                    await walk(absPath, manifestPath);
                }
                continue;
            }

            if (!st.isFile() || !isInScope(manifestPath, opts.extraExcludes)) {
                continue;
            }

            let sha256 = opts.cache?.get(absPath, st.size, st.mtimeMs);
            if (!sha256) {
                sha256 = await hashFile(absPath, "sha256");
                opts.cache?.set(absPath, st.size, st.mtimeMs, sha256);
            }

            result.push({ path: manifestPath, absPath, size: st.size, mtimeMs: st.mtimeMs, sha256 });
        }
    };

    await walk(root, "");
    // Plain code-unit order (not localeCompare) so manifests sort identically on every OS
    return result.sort((a, b) => {
        if (a.path === b.path) { return 0; }
        return a.path < b.path ? -1 : 1;
    });
}
