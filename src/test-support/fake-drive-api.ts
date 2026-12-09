import crypto from "crypto";
import { readFile, writeFile } from "fs/promises";
import { DriveApi, DriveFile } from "main/services/instance-sync/drive-api";

interface Node { id: string; name: string; parent: string; isFolder: boolean; content?: Buffer; modified: number }

/** In-memory Google Drive: folders, duplicate names, sha256 per file, call counting. */
export class FakeDriveApi implements DriveApi {
    public readonly nodes = new Map<string, Node>();
    public readonly calls: string[] = [];
    private seq = 0;
    private clock = 0;
    public readonly rootId: string;

    constructor() {
        this.rootId = this.add("root", "BS Manager Sync", true).id;
        this.failUploads = 0;
    }

    private add(parent: string, name: string, isFolder: boolean, content?: Buffer): Node {
        const node: Node = { id: `id${++this.seq}`, name, parent, isFolder, content, modified: ++this.clock };
        this.nodes.set(node.id, node);
        return node;
    }

    protected toFile(n: Node): DriveFile {
        return {
            id: n.id, name: n.name, isFolder: n.isFolder,
            size: n.content?.length,
            sha256: n.content ? crypto.createHash("sha256").update(n.content).digest("hex") : undefined,
            modifiedTime: new Date(Date.UTC(2026, 0, 1) + n.modified * 1000).toISOString(),
            createdTime: new Date(Date.UTC(2026, 0, 1) + Number(n.id.slice(2)) * 1000).toISOString(),
        };
    }

    /** Test helper: create a file with given content. */
    public putFile(parentId: string, name: string, content: string): string {
        return this.add(parentId, name, false, Buffer.from(content)).id;
    }

    public childrenOf(parentId: string): Node[] {
        return [...this.nodes.values()].filter(n => n.parent === parentId);
    }

    public async findChildren(parentId: string, name: string): Promise<DriveFile[]> {
        this.calls.push("findChildren");
        return this.childrenOf(parentId).filter(n => n.name === name).sort((a, b) => b.modified - a.modified).map(n => this.toFile(n));
    }
    public async listChildren(parentId: string): Promise<DriveFile[]> {
        this.calls.push("listChildren");
        return this.childrenOf(parentId).map(n => this.toFile(n));
    }
    public async createFolder(parentId: string, name: string): Promise<DriveFile> {
        this.calls.push("createFolder");
        return this.toFile(this.add(parentId, name, true));
    }
    public async upload(parentId: string, name: string, sourcePath: string, existingId?: string): Promise<DriveFile> {
        this.calls.push("upload");
        if (this.failUploads > 0) { this.failUploads--; throw new Error("upload failed"); }
        return this.write(parentId, name, await readFile(sourcePath), existingId);
    }
    public async uploadText(parentId: string, name: string, text: string, existingId?: string): Promise<DriveFile> {
        this.calls.push("uploadText");
        return this.write(parentId, name, Buffer.from(text), existingId);
    }
    /** Test helper: make the next N uploads fail. */
    public failUploads = 0;
    private write(parentId: string, name: string, content: Buffer, existingId?: string): DriveFile {
        const existing = existingId ? this.nodes.get(existingId) : undefined;
        if (existing) {
            existing.content = content;
            existing.modified = ++this.clock;
            return this.toFile(existing);
        }
        return this.toFile(this.add(parentId, name, false, content));
    }
    public async downloadTo(id: string, destPath: string): Promise<void> {
        this.calls.push("downloadTo");
        await writeFile(destPath, this.nodes.get(id).content);
    }
    public async downloadText(id: string): Promise<string> {
        this.calls.push("downloadText");
        return this.nodes.get(id).content.toString("utf-8");
    }
    public async move(id: string, fromParentId: string, toParentId: string): Promise<void> {
        this.calls.push("move");
        const n = this.nodes.get(id);
        if (n.parent !== fromParentId) { throw new Error("wrong parent"); }
        n.parent = toParentId;
    }
    public async remove(id: string): Promise<void> {
        this.calls.push("remove");
        const drop = (nodeId: string) => {
            this.childrenOf(nodeId).forEach(c => drop(c.id));
            this.nodes.delete(nodeId);
        };
        drop(id);
    }

    /** Test helper: resolve a slash path under the root to a node. */
    public at(path: string): Node | undefined {
        let parent = this.rootId;
        let node: Node | undefined;
        for (const seg of path.split("/")) {
            [node] = this.childrenOf(parent).filter(n => n.name === seg).sort((a, b) => b.modified - a.modified);
            if (!node) { return undefined; }
            parent = node.id;
        }
        return node;
    }
}
