/** A file or folder in Google Drive, as the sync store needs it. */
export interface DriveFile {
    id: string;
    name: string;
    isFolder: boolean;
    size?: number;
    /** Drive's sha256Checksum (files only). */
    sha256?: string;
    modifiedTime: string;
    createdTime?: string;
    /** Parent folder ids (filled by listAll). */
    parents?: string[];
}

/**
 * The few Drive operations the sync store uses. The production adapter wraps @googleapis/drive;
 * tests use an in-memory fake. Every call may reject (network, auth); names are raw (adapter escapes).
 */
export interface DriveApi {
    /** All children of `parentId` named `name`, newest first (Drive allows duplicate names). */
    findChildren(parentId: string, name: string): Promise<DriveFile[]>;
    listChildren(parentId: string): Promise<DriveFile[]>;
    /**
     * Every file and folder this app can see (drive.file: only the ones it created), with their parents,
     * in a few large pages: one listing for a whole sync tree instead of one request per folder.
     */
    listAll?(): Promise<DriveFile[]>;
    createFolder(parentId: string, name: string): Promise<DriveFile>;
    /** Create, or replace the content of `existingId`. Returns the stored file (with its sha256). */
    upload(parentId: string, name: string, sourcePath: string, existingId?: string): Promise<DriveFile>;
    uploadText(parentId: string, name: string, text: string, existingId?: string): Promise<DriveFile>;
    downloadTo(id: string, destPath: string): Promise<void>;
    downloadText(id: string): Promise<string>;
    move(id: string, fromParentId: string, toParentId: string): Promise<void>;
    remove(id: string): Promise<void>;
}
