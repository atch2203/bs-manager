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
    /** A push writes the manifest last, and Drive never shows a file before its upload completed. */
    public readonly manifestImpliesFiles = true;

    /** Folder path (relative to root, "/"-joined) -> folder id. */
    private readonly folderIds = new Map<string, string>();
    /**
     * Folder id -> its children, listed once per store (a store lives for one sync operation).
     * Kept up to date by this store's own writes, moves and removals, so lookups cost one listing per folder.
     */
    private readonly listings = new Map<string, Promise<DriveFile[]>>();
    /** One listing of everything (listAll) fills `listings` for every folder; null until done, or when unsupported. */
    private bulk: Promise<boolean> | null = null;
    /** Folder lookups and creations run one at a time, so parallel uploads never create the same folder twice. */
    private folderLock: Promise<unknown> = Promise.resolve();

    constructor(private readonly drive: DriveApi, private readonly rootId: string) {
        this.folderIds.set("", rootId);
    }

    /** Group a listAll result by parent. Folders outside the sync root are listed too but never looked up. */
    private loadAll(): Promise<boolean> {
        if (!this.bulk) {
            const listAll = this.drive.listAll?.bind(this.drive);
            this.bulk = !listAll ? Promise.resolve(false) : listAll().then(all => {
                const byParent = new Map<string, DriveFile[]>();
                for (const f of all) {
                    for (const parent of f.parents ?? []) {
                        byParent.set(parent, [...(byParent.get(parent) ?? []), f]);
                    }
                }
                for (const f of all.filter(file => file.isFolder)) {
                    if (!this.listings.has(f.id)) { this.listings.set(f.id, Promise.resolve(byParent.get(f.id) ?? [])); }
                }
                if (!this.listings.has(this.rootId)) { this.listings.set(this.rootId, Promise.resolve(byParent.get(this.rootId) ?? [])); }
                return true;
            }).catch(() => false); // fall back to listing folder by folder
        }
        return this.bulk;
    }

    private async children(folderId: string): Promise<DriveFile[]> {
        await this.loadAll();
        let listing = this.listings.get(folderId);
        if (!listing) {
            listing = this.drive.listChildren(folderId);
            this.listings.set(folderId, listing);
            listing.catch(() => this.listings.delete(folderId));
        }
        return listing;
    }

    /**
     * Children named `name` (Drive allows duplicate names). Files: newest first (latest write wins).
     * Folders: oldest created first, so every PC settles on the same folder when duplicates exist.
     */
    private async named(folderId: string, name: string, folders: boolean): Promise<DriveFile[]> {
        const matches = (await this.children(folderId)).filter(f => f.name === name && f.isFolder === folders);
        return folders
            ? matches.sort((a, b) => Date.parse(a.createdTime ?? a.modifiedTime) - Date.parse(b.createdTime ?? b.modifiedTime))
            : matches.sort((a, b) => Date.parse(b.modifiedTime) - Date.parse(a.modifiedTime));
    }

    // Chained (not read-then-set) so parallel uploads into one folder never drop each other's entries
    private async remember(folderId: string, file: DriveFile): Promise<void> {
        const listing = this.listings.get(folderId);
        if (!listing) { return; }
        const updated = listing.then(files => [...files.filter(f => f.id !== file.id), file]);
        this.listings.set(folderId, updated);
        await updated;
    }

    private async forget(folderId: string, fileId: string): Promise<void> {
        const listing = this.listings.get(folderId);
        if (!listing) { return; }
        const updated = listing.then(files => files.filter(f => f.id !== fileId));
        this.listings.set(folderId, updated);
        await updated;
    }

    /** Folder id for `segments` under the root; created when `create`, else null when missing. */
    private folder(segments: string[], create: boolean): Promise<string | null> {
        const run = this.folderLock.then(() => this.folderNow(segments, create));
        this.folderLock = run.catch((): void => undefined);
        return run;
    }

    private async folderNow(segments: string[], create: boolean): Promise<string | null> {
        let parent = this.rootId;
        for (let i = 0; i < segments.length; i++) {
            const key = segments.slice(0, i + 1).join("/");
            let id = this.folderIds.get(key);
            if (!id) {
                const [existing] = await this.named(parent, segments[i], true);
                id = existing?.id;
                if (!id) {
                    if (!create) { return null; }
                    const created = await this.drive.createFolder(parent, segments[i]);
                    await this.remember(parent, created);
                    this.listings.set(created.id, Promise.resolve([]));
                    id = created.id;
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
        const [file] = await this.named(folderId, name, false);
        return { folderId, file: file ?? null };
    }

    private async put(segments: string[], name: string, upload: (folderId: string, existingId?: string) => Promise<DriveFile>): Promise<void> {
        const folderId = await this.folder(segments, true);
        const [existing] = await this.named(folderId, name, false);
        await this.remember(folderId, await upload(folderId, existing?.id));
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

    private writeJson(segments: string[], name: string, data: unknown): Promise<void> {
        return this.put(segments, name, (folderId, existingId) => this.drive.uploadText(folderId, name, JSON.stringify(data, null, 2), existingId));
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

    /** The copy matching `expected`: files/<path>, else history/<revision>/<path> (null when neither). */
    private async locate(instanceId: string, manifestPath: string, expected: ManifestFileEntry, revision?: string): Promise<DriveFile | null> {
        const matches = (f: DriveFile | null) => !!f && f.size === expected.size && f.sha256 === expected.sha256;
        const primary = this.splitPath(instanceId, ["files"], manifestPath);
        const { file } = await this.file(primary.dir, primary.name);
        if (matches(file)) { return file; }
        if (revision) {
            const archived = this.splitPath(instanceId, ["history", revision], manifestPath);
            const { file: old } = await this.file(archived.dir, archived.name);
            if (matches(old)) { return old; }
        }
        return null;
    }

    public async readFileTo(instanceId: string, manifestPath: string, destAbsPath: string, opts?: { expected: ManifestFileEntry; revision: string }): Promise<void> {
        let source: DriveFile | null;
        if (opts) {
            source = await this.locate(instanceId, manifestPath, opts.expected, opts.revision);
        } else {
            const { dir, name } = this.splitPath(instanceId, ["files"], manifestPath);
            source = (await this.file(dir, name)).file;
        }
        if (!source) {
            throw new RemoteStillSyncingError([manifestPath]);
        }
        await mkdir(path.dirname(destAbsPath), { recursive: true });
        await this.drive.downloadTo(source.id, destAbsPath);
    }

    public writeFile(instanceId: string, manifestPath: string, sourceAbsPath: string): Promise<void> {
        const { dir, name } = this.splitPath(instanceId, ["files"], manifestPath);
        return this.put(dir, name, (folderId, existingId) => this.drive.upload(folderId, name, sourceAbsPath, existingId));
    }

    public async hasFile(instanceId: string, manifestPath: string, expected: ManifestFileEntry, revision?: string): Promise<boolean> {
        return !!(await this.locate(instanceId, manifestPath, expected, revision));
    }

    public async removeFile(instanceId: string, manifestPath: string): Promise<void> {
        const { dir, name } = this.splitPath(instanceId, ["files"], manifestPath);
        const { folderId, file } = await this.file(dir, name);
        if (file) {
            await this.drive.remove(file.id);
            await this.forget(folderId, file.id);
        }
    }

    public async archiveToHistory(instanceId: string, revision: string, paths: string[], manifest: SyncManifest): Promise<void> {
        for (const manifestPath of paths) {
            const from = this.splitPath(instanceId, ["files"], manifestPath);
            const { folderId, file } = await this.file(from.dir, from.name);
            if (!file) { continue; }
            const to = this.splitPath(instanceId, ["history", revision], manifestPath);
            const destId = await this.folder(to.dir, true);
            await this.drive.move(file.id, folderId, destId);
            await this.forget(folderId, file.id);
            await this.remember(destId, file);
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
        await this.put([instanceId], README_FILE, folderId => this.drive.uploadText(folderId, README_FILE, SYNC_README));
    }

    /** Older duplicates of a JSON file in a folder (the newest one is the real file). */
    private async duplicates(segments: string[], name: string): Promise<{ folderId: string; copies: DriveFile[] }> {
        const folderId = await this.folder(segments, false);
        if (!folderId) { return { folderId, copies: [] }; }
        // Fresh listing: duplicates come from other PCs, not from this store's own writes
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
                await this.forget(folderId, copy.id);
            }
        }
    }
}
