import { mkdir, readFile, writeFile } from "fs/promises";
import path from "path";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A map/model BeatSaver or ModelSaber knows rarely disappears: trust it for a week. */
export const KNOWN_TTL_MS = 7 * DAY_MS;
/** Unknown items may be published later (then referenced instead of uploaded): ask again after a day. */
export const UNKNOWN_TTL_MS = DAY_MS;

type Service = "beatsaver" | "modelsaber";

interface CacheData {
    /** Service answers: key (map hash / model md5) -> known, and when it was asked. */
    answers: Record<Service, Record<string, { known: boolean; at: number }>>;
    /** md5 of mod/model files, valid while size and mtime are unchanged. */
    md5: Record<string, { size: number; mtimeMs: number; md5: string }>;
    /** BeatSaver hash of a map folder, valid while its files (paths, sizes, mtimes) are unchanged. */
    mapHash: Record<string, { fingerprint: string; hash: string }>;
}

const empty = (): CacheData => ({ answers: { beatsaver: {}, modelsaber: {} }, md5: {}, mapHash: {} });

/**
 * What classification learned from slow work (reading files, asking BeatSaver/ModelSaber), kept between syncs.
 * One per process, shared by every instance (answers are about content, not about an instance).
 */
export class LookupCache {
    private data: CacheData = empty();
    private loaded: Promise<void> | null = null;
    private dirty = false;

    constructor(private readonly file: string | null, private readonly now: () => number = Date.now) {}

    public load(): Promise<void> {
        if (!this.loaded) {
            this.loaded = (this.file ? readFile(this.file, "utf-8").then(text => {
                const parsed = JSON.parse(text) as Partial<CacheData>;
                this.data = { ...empty(), ...parsed, answers: { ...empty().answers, ...parsed.answers } };
            }) : Promise.resolve()).catch(() => { this.data = empty(); });
        }
        return this.loaded;
    }

    /** The cached answer, or undefined when never asked or too old. */
    public answer(service: Service, key: string): boolean | undefined {
        const entry = this.data.answers[service][key];
        if (!entry) { return undefined; }
        const ttl = entry.known ? KNOWN_TTL_MS : UNKNOWN_TTL_MS;
        return this.now() - entry.at < ttl ? entry.known : undefined;
    }

    public setAnswer(service: Service, key: string, known: boolean): void {
        this.data.answers[service][key] = { known, at: this.now() };
        this.dirty = true;
    }

    public async md5(absPath: string, size: number, mtimeMs: number, compute: () => Promise<string>): Promise<string> {
        const entry = this.data.md5[absPath];
        if (entry && entry.size === size && entry.mtimeMs === mtimeMs) {
            return entry.md5;
        }
        const md5 = await compute();
        this.data.md5[absPath] = { size, mtimeMs, md5 };
        this.dirty = true;
        return md5;
    }

    public async mapHash(absFolder: string, fingerprint: string, compute: () => Promise<string | null>): Promise<string | null> {
        const entry = this.data.mapHash[absFolder];
        if (entry?.fingerprint === fingerprint) {
            return entry.hash;
        }
        const hash = await compute();
        if (hash) {
            this.data.mapHash[absFolder] = { fingerprint, hash };
            this.dirty = true;
        }
        return hash;
    }

    /** Write changes (expired answers are dropped). Never throws: a cache that cannot be saved is only slower. */
    public async save(): Promise<void> {
        if (!this.dirty || !this.file) { return; }
        this.dirty = false;
        for (const service of Object.keys(this.data.answers) as Service[]) {
            for (const [key, entry] of Object.entries(this.data.answers[service])) {
                if (this.answer(service, key) === undefined && entry) { delete this.data.answers[service][key]; }
            }
        }
        await mkdir(path.dirname(this.file), { recursive: true })
            .then(() => writeFile(this.file, JSON.stringify(this.data)))
            .catch((): void => undefined);
    }
}
