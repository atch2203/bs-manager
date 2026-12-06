import { mkdir } from "fs/promises";
import path from "path";
import { DriveApi, DriveFile } from "./drive-api";
import { SYNC_README } from "./folder-sync-store";
import { RemoteStillSyncingError } from "./sync-errors";
import { InstanceIndex, InstanceIndexEntry, ManifestFileEntry, SyncManifest } from "./sync-manifest.model";
import { SyncStore } from "./sync-store.interface";

const MANIFEST_FILE = "manifest.json";
const INDEX_FILE = "instances.json";
const README_FILE = "README.txt";
const CONFLICT_COPIES = "conflict-copies";

/**
 * Sync store in a Google Drive folder, with the same layout as FolderSyncStore:
 * instances.json, <id>/manifest.json, <id>/files/<path>, <id>/history/<revision>/..., <id>/README.txt.
 * Drive allows duplicate names: the newest file of a name is the real one, older ones are conflict copies.
 */
export class GoogleDriveSyncStore implements SyncStore {
    /** Folder path (relative to root, "/"-joined) -> folder id. */
    private readonly folderIds = new Map<string, string>();

    constructor(private readonly drive: DriveApi, private readonly rootId: string) {
        this.folderIds.set("", rootId);
    }

    /** Folder id for `segments` under the root; created when `create`, else null when missing. */
    private async folder(segments: string[], create: boolean): Promise<string | null> {
        let parent = this.rootId;
        for (let i = 0; i < segments.length; i++) {
            const key = segments.slice(0, i + 1).join("/");
            let id = this.folderIds.get(key);
            if (!id) {
                const [existing] = (await this.drive.findChildren(parent, segments[i])).filter(f => f.isFolder);
                id = existing?.id;
                if (!id) {
                    if (!create) { return null; }
                    id = await this.drive.createFolder(parent, segments[i]);
                }
                this.folderIds.set(key, id);
            }
            parent = id;
        }
        return parent;
    }

    /** Newest non-folder file named `name` in the folder at `segments`, plus that folder's id. */
    private async file(segments: string[], name: string): Promise<{ folderId: string | null; file: DriveFile | null }> {
        const folderId = await this.folder(segments, false);
        if (!folderId) { return { folderId, file: null }; }
        const [file] = (await this.drive.findChildren(folderId, name)).filter(f => !f.isFolder);
        return { folderId, file: file ?? null };
    }

    private splitPath(instanceId: string, base: string[], manifestPath: string): { dir: string[]; name: string } {
        const parts = manifestPath.split("/");
        return { dir: [instanceId, ...base, ...parts.slice(0, -1)], name: parts[parts.length - 1] };
    }

    private async readJson<T>(segments: string[], name: string): Promise<T | null> {
        const { file } = await this.file(segments, name);
        if (!file) { return null; }
        const text = await this.drive.downloadText(file.id);
        try {
            return JSON.parse(text);
        } catch {
            throw new RemoteStillSyncingError([[...segments, name].join("/")]);
        }
    }

    private async writeJson(segments: string[], name: string, data: unknown): Promise<void> {
        const folderId = await this.folder(segments, true);
        const [existing] = (await this.drive.findChildren(folderId, name)).filter(f => !f.isFolder);
        await this.drive.uploadText(folderId, name, JSON.stringify(data, null, 2), existing?.id);
    }

    public async readIndex(): Promise<InstanceIndex> {
        return (await this.readJson<InstanceIndex>([], INDEX_FILE)) ?? {};
    }

    public async writeIndexEntry(entry: InstanceIndexEntry): Promise<void> {
        const index = await this.readIndex();
        index[entry.instanceId] = entry;
        await this.writeJson([], INDEX_FILE, index);
    }

    public readManifest(instanceId: string): Promise<SyncManifest | null> {
        return this.readJson<SyncManifest>([instanceId], MANIFEST_FILE);
    }

    public readHistoryManifest(instanceId: string, revision: string): Promise<SyncManifest | null> {
        return this.readJson<SyncManifest>([instanceId, "history", revision], MANIFEST_FILE);
    }

    public writeManifest(manifest: SyncManifest): Promise<void> {
        return this.writeJson([manifest.instanceId], MANIFEST_FILE, manifest);
    }

    public async readFileTo(instanceId: string, manifestPath: string, destAbsPath: string): Promise<void> {
        const { dir, name } = this.splitPath(instanceId, ["files"], manifestPath);
        const { file } = await this.file(dir, name);
        if (!file) {
            throw new RemoteStillSyncingError([manifestPath]);
        }
        await mkdir(path.dirname(destAbsPath), { recursive: true });
        await this.drive.downloadTo(file.id, destAbsPath);
    }

    public async writeFile(instanceId: string, manifestPath: string, sourceAbsPath: string): Promise<void> {
        const { dir, name } = this.splitPath(instanceId, ["files"], manifestPath);
        const folderId = await this.folder(dir, true);
        const [existing] = (await this.drive.findChildren(folderId, name)).filter(f => !f.isFolder);
        await this.drive.upload(folderId, name, sourceAbsPath, existing?.id);
    }

    public async hasFile(instanceId: string, manifestPath: string, expected: ManifestFileEntry): Promise<boolean> {
        const { dir, name } = this.splitPath(instanceId, ["files"], manifestPath);
        const { file } = await this.file(dir, name);
        return !!file && file.size === expected.size && file.sha256 === expected.sha256;
    }

    public async removeFile(instanceId: string, manifestPath: string): Promise<void> {
        const { dir, name } = this.splitPath(instanceId, ["files"], manifestPath);
        const { file } = await this.file(dir, name);
        if (file) { await this.drive.remove(file.id); }
    }

    public async archiveToHistory(instanceId: string, revision: string, paths: string[], manifest: SyncManifest): Promise<void> {
        for (const manifestPath of paths) {
            const from = this.splitPath(instanceId, ["files"], manifestPath);
            const { folderId, file } = await this.file(from.dir, from.name);
            if (!file) { continue; }
            const to = this.splitPath(instanceId, ["history", revision], manifestPath);
            await this.drive.move(file.id, folderId, await this.folder(to.dir, true));
        }
        await this.writeJson([instanceId, "history", revision], MANIFEST_FILE, manifest);
    }

    public async pruneHistory(instanceId: string, keep: number): Promise<void> {
        const historyId = await this.folder([instanceId, "history"], false);
        if (!historyId) { return; }
        const revisions = await Promise.all((await this.drive.listChildren(historyId))
            .filter(f => f.isFolder && f.name !== CONFLICT_COPIES)
            .map(async f => {
                const m = await this.readHistoryManifest(instanceId, f.name).catch((): null => null);
                return { id: f.id, name: f.name, time: Date.parse(m?.createdAt ?? f.modifiedTime) };
            }));
        revisions.sort((a, b) => b.time - a.time);
        for (const old of revisions.slice(keep)) {
            await this.drive.remove(old.id);
            this.folderIds.delete([instanceId, "history", old.name].join("/"));
        }
    }

    public async ensureReadme(instanceId: string): Promise<void> {
        const { file } = await this.file([instanceId], README_FILE);
        if (file) { return; }
        await this.drive.uploadText(await this.folder([instanceId], true), README_FILE, SYNC_README);
    }

    /** Older duplicates of a JSON file in a folder (the newest one is the real file). */
    private async duplicates(segments: string[], name: string): Promise<{ folderId: string; copies: DriveFile[] }> {
        const folderId = await this.folder(segments, false);
        if (!folderId) { return { folderId, copies: [] }; }
        const files = (await this.drive.findChildren(folderId, name)).filter(f => !f.isFolder);
        return { folderId, copies: files.slice(1) };
    }

    public async findConflictCopies(instanceId?: string): Promise<string[]> {
        const label = (f: DriveFile) => `${f.name} (${f.id})`;
        const copies = (await this.duplicates([], INDEX_FILE)).copies.map(label);
        if (instanceId) {
            copies.push(...(await this.duplicates([instanceId], MANIFEST_FILE)).copies.map(label));
        }
        return copies;
    }

    public async archiveConflictCopies(instanceId: string): Promise<void> {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        for (const [segments, name] of [[[], INDEX_FILE], [[instanceId], MANIFEST_FILE]] as [string[], string][]) {
            const { folderId, copies } = await this.duplicates(segments, name);
            if (!copies.length) { continue; }
            const dest = await this.folder([instanceId, "history", CONFLICT_COPIES, stamp], true);
            for (const copy of copies) {
                await this.drive.move(copy.id, folderId, dest);
            }
        }
    }
}
