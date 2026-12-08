import crypto from "crypto";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import { hashFiles, HashCache, scanInstance } from "main/services/instance-sync/instance-scanner";

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

async function put(root: string, rel: string, content: string) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
}

function memoryCache(): HashCache & { entries: Map<string, string> } {
    const entries = new Map<string, string>();
    const key = (p: string, s: number, m: number) => `${p}|${s}|${m}`;
    return {
        entries,
        get: (p, s, m) => entries.get(key(p, s, m)),
        set: (p, s, m, h) => { entries.set(key(p, s, m), h); },
    };
}

describe("scanInstance", () => {
    let root: string;
    let outside: string;

    beforeEach(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), "bsm-sync-scan-"));
        outside = await mkdtemp(path.join(os.tmpdir(), "bsm-sync-out-"));
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
    });

    it("lists files recursively with forward-slash paths, without reading them", async () => {
        await put(root, "Plugins/a.dll", "A");
        await put(root, "UserData/x/y.json", "{}");

        const files = await scanInstance(root, {});

        expect(files.map(f => f.path)).toEqual(["Plugins/a.dll", "UserData/x/y.json"]);
        expect(files[0].size).toBe(1);
        expect(files[0].sha256).toBeUndefined();
    });

    it("hashes only the files asked for, reporting bytes", async () => {
        await put(root, "UserData/a.json", "12345");
        await put(root, "Plugins/b.dll", "123");
        const files = await scanInstance(root, {});
        const events: [number, number][] = [];

        await hashFiles(files.filter(f => f.path.startsWith("UserData/")), { onProgress: (d, t) => events.push([d, t]) });

        expect(files.find(f => f.path === "UserData/a.json").sha256).toBe(sha256("12345"));
        expect(files.find(f => f.path === "Plugins/b.dll").sha256).toBeUndefined();
        expect(events[0]).toEqual([0, 5]);
        expect(events.at(-1)).toEqual([5, 5]);
    });

    it("stops hashing when cancelled", async () => {
        await put(root, "UserData/a.json", "1");
        const files = await scanInstance(root, {});
        const abort = new AbortController();
        abort.abort();

        await expect(hashFiles(files, { signal: abort.signal })).rejects.toMatchObject({ code: "sync-cancelled" });
    });

    it("skips excluded paths", async () => {
        await put(root, "Logs/l.txt", "l");
        await put(root, "IPA/Backups/b", "b");
        await put(root, "UserData/keep.json", "k");
        await put(root, "UserData/Big/skip.bin", "s");

        const files = await scanInstance(root, { extraExcludes: ["UserData/Big/"] });

        expect(files.map(f => f.path)).toEqual(["UserData/keep.json"]);
    });

    it("uses cache when size and mtime match", async () => {
        await put(root, "UserData/c.json", "one");
        const abs = path.join(root, "UserData/c.json");
        const st = await stat(abs);
        const cache = memoryCache();
        cache.set(abs, st.size, st.mtimeMs, "cached");

        const first = await scanInstance(root, {});
        await hashFiles(first, { cache });
        expect(first[0].sha256).toBe("cached");

        await writeFile(abs, "changed!");
        const after = await scanInstance(root, {});
        await hashFiles(after, { cache });
        expect(after[0].sha256).toBe(sha256("changed!"));
    });

    it("follows symlinked folders without looping", async () => {
        await put(outside, "m1/info.dat", "map");
        await symlink(outside, path.join(outside, "m1", "loop"), "junction");
        await mkdir(path.join(root, "Beat Saber_Data"), { recursive: true });
        await symlink(outside, path.join(root, "Beat Saber_Data", "CustomLevels"), "junction");

        const files = await scanInstance(root, {});

        expect(files.map(f => f.path)).toEqual(["Beat Saber_Data/CustomLevels/m1/info.dat"]);
    });

    (process.platform === "linux" ? it : it.skip)("preserves case-differing paths", async () => {
        await put(root, "UserData/A.json", "a");
        await put(root, "UserData/a.json", "b");

        const files = await scanInstance(root, {});

        expect(files.map(f => f.path).sort()).toEqual(["UserData/A.json", "UserData/a.json"]);
    });

    it("maps pending mod files in IPA/Pending to their final path (I2)", async () => {
        await put(root, "IPA/Pending/Plugins/New.dll", "pending");
        await put(root, "Plugins/Old.dll", "old");

        const files = await scanInstance(root, {});

        expect(files.map(f => f.path)).toEqual(["Plugins/New.dll", "Plugins/Old.dll"]);
        expect(files[0].absPath).toBe(path.join(root, "IPA", "Pending", "Plugins", "New.dll"));
    });

    it("prefers the pending copy over the installed one (I2)", async () => {
        await put(root, "Plugins/Mod.dll", "installed v1");
        await put(root, "IPA/Pending/Plugins/Mod.dll", "pending v2");

        const files = await scanInstance(root, {});

        expect(files.map(f => f.path)).toEqual(["Plugins/Mod.dll"]);
        await hashFiles(files, {});
        expect(files[0].sha256).toBe(sha256("pending v2"));
    });
});
