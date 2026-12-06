import { Dirent } from "fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "fs/promises";
import path from "path";
import { hashFile } from "main/helpers/fs.helpers";
import { InstanceIndex, InstanceIndexEntry, ManifestFileEntry, SyncManifest } from "./sync-manifest.model";
import { HashCache } from "./instance-scanner";
import { RemoteStillSyncingError } from "./sync-errors";
import { SyncStore } from "./sync-store.interface";

const MANIFEST_FILE = "manifest.json";
const INDEX_FILE = "instances.json";
const README_FILE = "README.txt";

export const SYNC_README = `This folder is a Beat Saber instance synced by BS Manager.

files/      Files that cannot be re-downloaded (mod configs, replays, playlists,
            discontinued or edited mods, maps and models not on BeatSaver/ModelSaber).
            They are stored at their real paths inside the game folder, so you can
            copy them back by hand without BS Manager.
history/    (sync folders only, not in exported zips) Previous versions of files that
            were overwritten or removed, grouped by revision, with that revision's manifest.json.
manifest.json  Full description of the instance: game version, BeatMods mods,
            BeatSaver maps and ModelSaber models (re-downloaded on pull), and the
            files above with their sha256 hashes.
`;

/** Matches sync-client conflict copies, e.g. "manifest (conflicted copy).json", "manifest-DESKTOP-ABC.json". */
function isConflictCopy(fileName: string, base: "manifest" | "instances"): boolean {
    return fileName.startsWith(base) && fileName.endsWith(".json") && fileName !== `${base}.json`;
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true });
    const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.tmp`);
    await writeFile(tmp, JSON.stringify(data, null, 2));
    await rename(tmp, filePath);
}

async function readJson<T>(filePath: string): Promise<T | null> {
    let raw: string;
    try {
        raw = await readFile(filePath, "utf-8");
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
            return null;
        }
        throw e;
    }
    try {
        return JSON.parse(raw);
    } catch {
        // A sync client is still writing it
        throw new RemoteStillSyncingError([filePath]);
    }
}

export class FolderSyncStore implements SyncStore {
    constructor(private readonly rootPath: string, private readonly opts: { hashCache?: HashCache } = {}) {}

    private instanceDir(instanceId: string): string {
        return path.join(this.rootPath, instanceId);
    }

    private filePath(instanceId: string, manifestPath: string): string {
        return path.join(this.instanceDir(instanceId), "files", ...manifestPath.split("/"));
    }

    public async readIndex(): Promise<InstanceIndex> {
        return (await readJson<InstanceIndex>(path.join(this.rootPath, INDEX_FILE))) ?? {};
    }

    public async writeIndexEntry(entry: InstanceIndexEntry): Promise<void> {
        const index = await this.readIndex();
        index[entry.instanceId] = entry;
        await writeJsonAtomic(path.join(this.rootPath, INDEX_FILE), index);
    }

    public readManifest(instanceId: string): Promise<SyncManifest | null> {
        return readJson<SyncManifest>(path.join(this.instanceDir(instanceId), MANIFEST_FILE));
    }

    public readHistoryManifest(instanceId: string, revision: string): Promise<SyncManifest | null> {
        return readJson<SyncManifest>(path.join(this.instanceDir(instanceId), "history", revision, MANIFEST_FILE));
    }

    public writeManifest(manifest: SyncManifest): Promise<void> {
        return writeJsonAtomic(path.join(this.instanceDir(manifest.instanceId), MANIFEST_FILE), manifest);
    }

    private historyPath(instanceId: string, revision: string, manifestPath: string): string {
        return path.join(this.instanceDir(instanceId), "history", revision, ...manifestPath.split("/"));
    }

    private async matches(p: string, expected: ManifestFileEntry): Promise<boolean> {
        const st = await stat(p).catch((): null => null);
        if (!st?.isFile() || st.size !== expected.size) {
            return false;
        }
        let sha256 = this.opts.hashCache?.get(p, st.size, st.mtimeMs);
        if (!sha256) {
            sha256 = await hashFile(p, "sha256");
            this.opts.hashCache?.set(p, st.size, st.mtimeMs, sha256);
        }
        return sha256 === expected.sha256;
    }

    /** Where the copy matching `expected` lives: files/, else history/<revision>/ (null when neither). */
    private async locate(instanceId: string, manifestPath: string, expected: ManifestFileEntry, revision?: string): Promise<string | null> {
        const primary = this.filePath(instanceId, manifestPath);
        if (await this.matches(primary, expected)) {
            return primary;
        }
        if (revision) {
            const archived = this.historyPath(instanceId, revision, manifestPath);
            if (await this.matches(archived, expected)) {
                return archived;
            }
        }
        return null;
    }

    public async readFileTo(instanceId: string, manifestPath: string, destAbsPath: string, opts?: { expected: ManifestFileEntry; revision: string }): Promise<void> {
        const source = opts ? await this.locate(instanceId, manifestPath, opts.expected, opts.revision) : this.filePath(instanceId, manifestPath);
        if (!source) {
            throw new RemoteStillSyncingError([manifestPath]);
        }
        await mkdir(path.dirname(destAbsPath), { recursive: true });
        await copyFile(source, destAbsPath);
    }

    public async writeFile(instanceId: string, manifestPath: string, sourceAbsPath: string): Promise<void> {
        const dest = this.filePath(instanceId, manifestPath);
        await mkdir(path.dirname(dest), { recursive: true });
        await copyFile(sourceAbsPath, dest);
    }

    public async hasFile(instanceId: string, manifestPath: string, expected: ManifestFileEntry, revision?: string): Promise<boolean> {
        return !!(await this.locate(instanceId, manifestPath, expected, revision));
    }

    public async removeFile(instanceId: string, manifestPath: string): Promise<void> {
        await rm(this.filePath(instanceId, manifestPath), { force: true });
    }

    public async archiveToHistory(instanceId: string, revision: string, paths: string[], manifest: SyncManifest): Promise<void> {
        const historyDir = path.join(this.instanceDir(instanceId), "history", revision);
        for (const manifestPath of paths) {
            const from = this.filePath(instanceId, manifestPath);
            const to = path.join(historyDir, ...manifestPath.split("/"));
            await mkdir(path.dirname(to), { recursive: true });
            await rename(from, to).catch(e => {
                if ((e as NodeJS.ErrnoException).code !== "ENOENT") { throw e; }
            });
        }
        await writeJsonAtomic(path.join(historyDir, MANIFEST_FILE), manifest);
    }

    public async ensureReadme(instanceId: string): Promise<void> {
        const readme = path.join(this.instanceDir(instanceId), README_FILE);
        if (await stat(readme).catch((): null => null)) {
            return;
        }
        await mkdir(path.dirname(readme), { recursive: true });
        await writeFile(readme, SYNC_README);
    }

    public async archiveConflictCopies(instanceId: string): Promise<void> {
        const copies = await this.findConflictCopies(instanceId);
        if (!copies.length) {
            return;
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const dest = path.join(this.instanceDir(instanceId), "history", "conflict-copies", stamp);
        await mkdir(dest, { recursive: true });
        for (const copyPath of copies) {
            await rename(copyPath, path.join(dest, path.basename(copyPath)));
        }
    }

    public async pruneHistory(instanceId: string, keep: number): Promise<void> {
        const historyDir = path.join(this.instanceDir(instanceId), "history");
        const entries = await readdir(historyDir, { withFileTypes: true }).catch((): Dirent[] => []);
        const revisions = await Promise.all(entries
            .filter(e => e.isDirectory() && e.name !== "conflict-copies")
            .map(async e => {
                const manifest = await this.readHistoryManifest(instanceId, e.name).catch((): null => null);
                const time = manifest?.createdAt ? Date.parse(manifest.createdAt) : (await stat(path.join(historyDir, e.name))).mtimeMs;
                return { name: e.name, time };
            }));
        revisions.sort((a, b) => b.time - a.time);
        for (const old of revisions.slice(keep)) {
            await rm(path.join(historyDir, old.name), { recursive: true, force: true });
        }
    }

    public async findConflictCopies(instanceId?: string): Promise<string[]> {
        const list = async (dir: string, base: "manifest" | "instances") =>
            (await readdir(dir).catch((): string[] => [])).filter(f => isConflictCopy(f, base)).map(f => path.join(dir, f));

        const copies = await list(this.rootPath, "instances");
        if (instanceId) {
            copies.push(...(await list(this.instanceDir(instanceId), "manifest")));
        }
        return copies;
    }
}
