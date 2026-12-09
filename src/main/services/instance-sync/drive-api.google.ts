import crypto from "crypto";
import { createReadStream, createWriteStream } from "fs";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
// eslint-disable-next-line camelcase -- name exported by @googleapis/drive
import { drive, drive_v3 as DriveV3 } from "@googleapis/drive";
import type { OAuth2Client } from "google-auth-library";
import { DriveApi, DriveFile } from "./drive-api";

const FOLDER_MIME = "application/vnd.google-apps.folder";
const FILE_FIELDS = "id,name,mimeType,size,sha256Checksum,modifiedTime,createdTime,appProperties";
/** sha256 written by BS Manager with the content (Drive may fill sha256Checksum later). */
const SHA_PROPERTY = "bsmSha256";
/** Metadata requests must not hang a launch on a stalled connection. Uploads/downloads have no limit. */
const METADATA_TIMEOUT_MS = 30_000;
const ROOT_FOLDER_NAME = "BS Manager Sync";
const ROOT_TAG = { key: "bsmSyncRoot", value: "1" };

/** Drive query string literal: backslashes and single quotes must be escaped. */
export function escapeDriveQueryValue(value: string): string {
    return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export function toDriveFile(f: DriveV3.Schema$File): DriveFile {
    return {
        id: f.id,
        name: f.name,
        isFolder: f.mimeType === FOLDER_MIME,
        size: f.size != null ? Number(f.size) : undefined,
        sha256: f.appProperties?.[SHA_PROPERTY] ?? f.sha256Checksum ?? undefined,
        modifiedTime: f.modifiedTime,
        createdTime: f.createdTime ?? undefined,
        parents: f.parents ?? undefined,
    };
}

function sha256OfFile(p: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash("sha256");
        createReadStream(p).on("data", d => hash.update(d)).on("error", reject).on("end", () => resolve(hash.digest("hex")));
    });
}

/** DriveApi over @googleapis/drive. Deleting moves to Drive's trash (recoverable for 30 days). */
export class GoogleDriveApi implements DriveApi {
    private readonly api: DriveV3.Drive;

    constructor(auth: OAuth2Client) {
        this.api = drive({ version: "v3", auth });
    }

    private async list(q: string, orderBy?: string, fields = FILE_FIELDS): Promise<DriveFile[]> {
        const files: DriveFile[] = [];
        let pageToken: string | undefined;
        do {
            const res = await this.api.files.list({ q, orderBy, pageToken, pageSize: 1000, spaces: "drive", fields: `nextPageToken,files(${fields})` }, { timeout: METADATA_TIMEOUT_MS });
            files.push(...(res.data.files ?? []).map(toDriveFile));
            pageToken = res.data.nextPageToken ?? undefined;
        } while (pageToken);
        return files;
    }

    public findChildren(parentId: string, name: string): Promise<DriveFile[]> {
        return this.list(`'${escapeDriveQueryValue(parentId)}' in parents and name = '${escapeDriveQueryValue(name)}' and trashed = false`, "modifiedTime desc");
    }

    public listChildren(parentId: string): Promise<DriveFile[]> {
        return this.list(`'${escapeDriveQueryValue(parentId)}' in parents and trashed = false`);
    }

    public listAll(): Promise<DriveFile[]> {
        return this.list("trashed = false", undefined, `${FILE_FIELDS},parents`);
    }

    public async createFolder(parentId: string, name: string): Promise<DriveFile> {
        const res = await this.api.files.create({ requestBody: { name, mimeType: FOLDER_MIME, parents: [parentId] }, fields: FILE_FIELDS }, { timeout: METADATA_TIMEOUT_MS });
        return toDriveFile(res.data);
    }

    private async put(parentId: string, name: string, body: () => Readable, sha256: string, existingId?: string): Promise<DriveFile> {
        const appProperties = { [SHA_PROPERTY]: sha256 };
        if (existingId) {
            const res = await this.api.files.update({ fileId: existingId, requestBody: { appProperties }, media: { body: body() }, fields: FILE_FIELDS });
            return toDriveFile(res.data);
        }
        const res = await this.api.files.create({ requestBody: { name, parents: [parentId], appProperties }, media: { body: body() }, fields: FILE_FIELDS });
        return toDriveFile(res.data);
    }

    public async upload(parentId: string, name: string, sourcePath: string, existingId?: string): Promise<DriveFile> {
        return this.put(parentId, name, () => createReadStream(sourcePath), await sha256OfFile(sourcePath), existingId);
    }

    public uploadText(parentId: string, name: string, text: string, existingId?: string): Promise<DriveFile> {
        const sha256 = crypto.createHash("sha256").update(text).digest("hex");
        return this.put(parentId, name, () => Readable.from([text]), sha256, existingId);
    }

    public async downloadTo(id: string, destPath: string): Promise<void> {
        const res = await this.api.files.get({ fileId: id, alt: "media" }, { responseType: "stream" });
        await pipeline(res.data as unknown as Readable, createWriteStream(destPath));
    }

    public async downloadText(id: string): Promise<string> {
        const res = await this.api.files.get({ fileId: id, alt: "media" }, { responseType: "text", timeout: METADATA_TIMEOUT_MS });
        return typeof res.data === "string" ? res.data : JSON.stringify(res.data);
    }

    public async move(id: string, fromParentId: string, toParentId: string): Promise<void> {
        await this.api.files.update({ fileId: id, addParents: toParentId, removeParents: fromParentId, fields: "id" }, { timeout: METADATA_TIMEOUT_MS });
    }

    public async remove(id: string): Promise<void> {
        await this.api.files.update({ fileId: id, requestBody: { trashed: true }, fields: "id" }, { timeout: METADATA_TIMEOUT_MS });
    }

    /** The "BS Manager Sync" folder this OAuth client created in My Drive (created if missing). */
    public async ensureRoot(): Promise<string> {
        const [existing] = await this.list(`appProperties has { key='${ROOT_TAG.key}' and value='${ROOT_TAG.value}' } and mimeType = '${FOLDER_MIME}' and trashed = false`, "createdTime");
        if (existing) {
            return existing.id;
        }
        const res = await this.api.files.create({
            requestBody: { name: ROOT_FOLDER_NAME, mimeType: FOLDER_MIME, appProperties: { [ROOT_TAG.key]: ROOT_TAG.value } },
            fields: "id",
        });
        return res.data.id;
    }

    /** Stable id + email of the signed-in Google account. */
    public async about(): Promise<{ accountId: string; email: string }> {
        const res = await this.api.about.get({ fields: "user(permissionId,emailAddress)" }, { timeout: METADATA_TIMEOUT_MS });
        return { accountId: res.data.user.permissionId, email: res.data.user.emailAddress };
    }
}
