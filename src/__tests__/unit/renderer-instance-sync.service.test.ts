import { from, Observable, of, throwError } from "rxjs";
import { InstanceSyncService } from "renderer/services/instance-sync.service";
import { BSVersion } from "shared/bs-version.interface";
import { CustomError } from "shared/models/exceptions/custom-error.class";

jest.mock("renderer", () => ({ logRenderError: jest.fn() }));
jest.mock("renderer/services/ipc.service", () => ({ IpcService: { getInstance: jest.fn() } }));
jest.mock("renderer/services/modale.service", () => ({
    ModalExitCode: { COMPLETED: 0, CANCELED: 2 },
    ModalService: { getInstance: jest.fn() },
}));
jest.mock("renderer/services/notification.service", () => ({ NotificationService: { getInstance: jest.fn() } }));
jest.mock("renderer/services/progress-bar.service", () => ({ ProgressBarService: { getInstance: jest.fn() } }));
jest.mock("renderer/components/modal/modal-types/instance-sync/sync-conflict-modal.component", () => ({ SyncConflictModal: "SyncConflictModal" }));
jest.mock("renderer/components/modal/modal-types/instance-sync/sync-setup-modal.component", () => ({ SyncSetupModal: "SyncSetupModal" }));
jest.mock("renderer/components/modal/modal-types/instance-sync/pre-pull-modal.component", () => ({ PrePullModal: "PrePullModal" }));
jest.mock("renderer/components/modal/modal-types/instance-sync/push-after-exit-modal.component", () => ({ PushAfterExitModal: "PushAfterExitModal" }));
jest.mock("renderer/components/modal/modal-types/instance-sync/sync-settings-modal.component", () => ({ SyncSettingsModal: "SyncSettingsModal" }));
jest.mock("renderer/components/modal/modal-types/instance-sync/export-zip-modal.component", () => ({ ExportZipModal: "ExportZipModal" }));
jest.mock("renderer/components/modal/modal-types/instance-sync/unlink-sync-modal.component", () => ({ UnlinkSyncModal: "UnlinkSyncModal" }));
jest.mock("renderer/components/modal/modal-types/instance-sync/import-zip-modal.component", () => ({ ImportZipModal: "ImportZipModal" }));
jest.mock("renderer/components/modal/modal-types/instance-sync/shared-folders-modal.component", () => ({ SharedFoldersModal: "SharedFoldersModal" }));

const version: BSVersion = { BSVersion: "1.40.8" };

function createService(sendV2: jest.Mock) {
    const modals = { openModal: jest.fn().mockResolvedValue({ exitCode: 2 }) };
    const notifications = { notifyWarning: jest.fn(), notifySuccess: jest.fn(), notifyError: jest.fn(), notifyInfo: jest.fn() };
    const progressBar = { show: jest.fn(), hide: jest.fn(), require: jest.fn(() => true) };
    const service = Object.assign(Object.create(InstanceSyncService.prototype), {
        ipc: { sendV2 },
        modals,
        notifications,
        progressBar,
    }) as InstanceSyncService;
    return { service, modals, notifications };
}

describe("renderer InstanceSyncService", () => {
    it("opens the conflict modal when push is refused with sync-conflict", async () => {
        const sendV2 = jest.fn(() => throwError(() => new CustomError("conflict", "sync-conflict")));
        const { service, modals } = createService(sendV2);

        await service.push(version);

        expect(modals.openModal).toHaveBeenCalledWith("SyncConflictModal", expect.objectContaining({ data: expect.objectContaining({ version }) }));
    });

    it("warns once when a pull reports missing upstream items", async () => {
        const sendV2 = jest.fn(() => of({ current: 1, total: 1, data: { version, manifest: {}, missingUpstream: [{ kind: "map", id: "a", label: "1a (Song - Mapper)" }, { kind: "model", id: "b", label: "CustomSabers/x.saber" }] } }));
        const { service, notifications } = createService(sendV2);

        await service.pull(version);

        expect(notifications.notifyWarning).toHaveBeenCalledTimes(1);
        const desc = notifications.notifyWarning.mock.calls[0][0].desc as string;
        expect(desc).toContain("1a (Song - Mapper)");
        expect(desc).toContain("CustomSabers/x.saber");
    });

    it("resolves the conflict with the side the user picked", async () => {
        const sendV2 = jest.fn((channel: string) => (channel === "sync-push"
            ? throwError(() => new CustomError("conflict", "sync-conflict"))
            : of({ current: 1, total: 1 })));
        const { service, modals } = createService(sendV2);
        modals.openModal.mockResolvedValue({ exitCode: 0, data: "remote" });

        await service.push(version);

        expect(sendV2).toHaveBeenCalledWith("sync-resolve-conflict", { version, keep: "remote" });
    });

    it("asks which side to keep when a pull would discard local changes (I11)", async () => {
        const sendV2 = jest.fn(() => throwError(() => new CustomError("local", "sync-local-changes")));
        const { service, modals } = createService(sendV2);

        await service.pull(version);

        expect(modals.openModal).toHaveBeenCalledWith("SyncConflictModal", expect.objectContaining({ data: expect.objectContaining({ version }) }));
    });

    it.each(["sync-drive-unavailable", "sync-drive-bad-client", "sync-drive-api-disabled", "sync-drive-scope", "sync-drive-quota", "sync-drive-rate-limit", "sync-linked-content", "sync-duplicate-link", "sync-upstream-unreachable", "sync-incompatible-names", "sync-invalid-manifest", "sync-store-unavailable", "sync-remote-missing", "sync-unsupported-version", "sync-not-linked", "sync-zip-game-mismatch", "sync-drive-auth", "sync-drive-auth-timeout", "sync-drive-not-configured", "sync-drive-account-mismatch", "sync-drive-client-mismatch", "sync-target-has-instance", "sync-drive-error"])(
        "shows a specific message for %s", async code => {
            const sendV2 = jest.fn(() => throwError(() => new CustomError("x", code)));
            const { service, notifications } = createService(sendV2);

            await service.push(version);

            const shown = [...notifications.notifyWarning.mock.calls, ...notifications.notifyError.mock.calls].map(c => c[0].title);
            expect(shown).toEqual([`notifications.instance-sync.${code}.title`]);
        });

    describe("beforeLaunch", () => {
        const report = { hasBase: true, both: [] as unknown[], localOnly: [] as unknown[], remoteOnly: [] as unknown[] };
        const pulled: BSVersion = { BSVersion: "1.40.8", name: "T (2)" };

        function scenario(mode: string | null, status: string | Error, opts: { pullFails?: boolean } = {}) {
            const sendV2 = jest.fn((channel: string) => {
                switch (channel) {
                    case "sync-get-launch-mode": return of(mode);
                    case "sync-get-status": return status instanceof Error ? throwError(() => status) : of(status);
                    case "sync-pull": return opts.pullFails
                        ? throwError(() => new CustomError("x", "sync-upstream-unreachable"))
                        : of({ current: 1, total: 1, data: { version: pulled, manifest: {}, missingUpstream: [] } });
                    case "sync-describe-conflict": return of({ current: 1, total: 1, data: report });
                    default: return of({ current: 1, total: 1 });
                }
            });
            return { sendV2, ...createService(sendV2) };
        }

        it.each([[null], ["off"]])("launches without syncing when mode is %s", async mode => {
            const { service, sendV2 } = scenario(mode, "remote-changed");

            expect(await service.beforeLaunch(version)).toEqual({ launch: true, version });
            expect(sendV2).not.toHaveBeenCalledWith("sync-pull", expect.anything());
        });

        it.each([["in-sync"], ["local-changed"]])("launches directly when status is %s", async status => {
            const { service, modals } = scenario("ask", status);

            expect(await service.beforeLaunch(version)).toEqual({ launch: true, version });
            expect(modals.openModal).not.toHaveBeenCalled();
        });

        it("launches with an info notice while the remote is syncing", async () => {
            const { service, notifications } = scenario("ask", "remote-syncing");

            expect(await service.beforeLaunch(version)).toEqual({ launch: true, version });
            expect(notifications.notifyInfo).toHaveBeenCalledTimes(1);
        });

        it("asks, pulls and launches the version the pull returned", async () => {
            const { service, modals, sendV2 } = scenario("ask", "remote-changed");
            modals.openModal.mockResolvedValue({ exitCode: 0, data: "pull" });

            const result = await service.beforeLaunch(version);

            expect(modals.openModal).toHaveBeenCalledWith("PrePullModal", expect.anything());
            expect(sendV2).toHaveBeenCalledWith("sync-pull", { version });
            expect(result).toEqual({ launch: true, version: pulled });
        });

        it("launches without pulling when the user skips", async () => {
            const { service, modals, sendV2 } = scenario("ask", "remote-changed");
            modals.openModal.mockResolvedValue({ exitCode: 0, data: "skip" });

            expect(await service.beforeLaunch(version)).toEqual({ launch: true, version });
            expect(sendV2).not.toHaveBeenCalledWith("sync-pull", expect.anything());
        });

        it("does not launch when the user cancels the pull prompt", async () => {
            const { service, sendV2 } = scenario("ask", "remote-changed");

            expect((await service.beforeLaunch(version)).launch).toBe(false);
            expect(sendV2).not.toHaveBeenCalledWith("sync-pull", expect.anything());
        });

        it("pulls without asking in auto mode", async () => {
            const { service, modals } = scenario("auto", "remote-changed");

            expect(await service.beforeLaunch(version)).toEqual({ launch: true, version: pulled });
            expect(modals.openModal).not.toHaveBeenCalled();
        });

        it("launches the original version when the pull fails", async () => {
            const { service } = scenario("auto", "remote-changed", { pullFails: true });

            expect(await service.beforeLaunch(version)).toEqual({ launch: true, version });
        });

        it.each([["ask"], ["auto"]])("shows the conflict window with details in %s mode", async mode => {
            const { service, modals } = scenario(mode, "conflict");
            modals.openModal.mockResolvedValue({ exitCode: 0, data: "launch" });

            expect(await service.beforeLaunch(version)).toEqual({ launch: true, version });
            expect(modals.openModal).toHaveBeenCalledWith("SyncConflictModal", { data: { version, report, allowLaunch: true } });
        });

        it("does not launch when the conflict window is cancelled", async () => {
            const { service } = scenario("auto", "conflict");

            expect((await service.beforeLaunch(version)).launch).toBe(false);
        });

        it("resolves the conflict then launches", async () => {
            const { service, modals, sendV2 } = scenario("ask", "conflict");
            modals.openModal.mockResolvedValue({ exitCode: 0, data: "local" });

            expect((await service.beforeLaunch(version)).launch).toBe(true);
            expect(sendV2).toHaveBeenCalledWith("sync-resolve-conflict", { version, keep: "local" });
        });

        it("warns and launches when the status check fails", async () => {
            const { service, notifications } = scenario("ask", new Error("sync folder missing"));

            expect(await service.beforeLaunch(version)).toEqual({ launch: true, version });
            expect(notifications.notifyWarning).toHaveBeenCalledTimes(1);
        });
    });

    describe("afterExit", () => {
        function scenario(mode: string | null, status: string) {
            const sendV2 = jest.fn((channel: string) => {
                if (channel === "sync-get-launch-mode") { return of(mode); }
                if (channel === "sync-get-status") { return of(status); }
                return of({ current: 1, total: 1 });
            });
            return { sendV2, ...createService(sendV2) };
        }

        it("asks and pushes local changes when the user agrees", async () => {
            const { service, modals, sendV2 } = scenario("ask", "local-changed");
            modals.openModal.mockResolvedValue({ exitCode: 0, data: "push" });

            await service.afterExit(version);

            expect(modals.openModal).toHaveBeenCalledWith("PushAfterExitModal", expect.anything());
            expect(sendV2).toHaveBeenCalledWith("sync-push", version);
        });

        it("does not push when the user says not now", async () => {
            const { service, modals, sendV2 } = scenario("ask", "local-changed");
            modals.openModal.mockResolvedValue({ exitCode: 0, data: "later" });

            await service.afterExit(version);

            expect(sendV2).not.toHaveBeenCalledWith("sync-push", expect.anything());
        });

        it("pushes without asking in auto mode", async () => {
            const { service, modals, sendV2 } = scenario("auto", "local-changed");

            await service.afterExit(version);

            expect(modals.openModal).not.toHaveBeenCalled();
            expect(sendV2).toHaveBeenCalledWith("sync-push", version);
        });

        it("does nothing when sync on launch is off", async () => {
            const { service, sendV2 } = scenario("off", "local-changed");

            await service.afterExit(version);

            expect(sendV2).not.toHaveBeenCalledWith("sync-push", expect.anything());
        });

        it("opens the conflict window on conflict, without a launch option", async () => {
            const { service, modals } = scenario("auto", "conflict");

            await service.afterExit(version);

            expect(modals.openModal).toHaveBeenCalledWith("SyncConflictModal", expect.objectContaining({ data: expect.objectContaining({ allowLaunch: false }) }));
        });
    });

    describe("launch review fixes", () => {
        it("launches the version a keep-synced resolution moved the instance to (I2)", async () => {
            const moved: BSVersion = { BSVersion: "1.41.0", name: "T" };
            const sendV2 = jest.fn((channel: string) => {
                if (channel === "sync-get-launch-mode") { return of("ask"); }
                if (channel === "sync-get-status") { return of("conflict"); }
                if (channel === "sync-resolve-conflict") { return of({ current: 1, total: 1, data: { version: moved, missingUpstream: [] } }); }
                return of(null);
            });
            const { service, modals } = createService(sendV2);
            modals.openModal.mockResolvedValue({ exitCode: 0, data: "remote" });

            expect(await service.beforeLaunch(version)).toEqual({ launch: true, version: moved });
        });

        it("waits for a running post-exit sync before checking again (I3)", async () => {
            const order: string[] = [];
            let releaseStatus: () => void;
            const slowStatus = new Promise<void>(resolve => { releaseStatus = resolve; });
            let statusCalls = 0;
            const sendV2 = jest.fn((channel: string) => {
                if (channel === "sync-get-launch-mode") { return of("auto"); }
                if (channel === "sync-get-status") {
                    statusCalls++;
                    if (statusCalls === 1) {
                        order.push("exit-status");
                        return from(slowStatus.then(() => { order.push("exit-status-done"); return "in-sync"; }));
                    }
                    order.push("launch-status");
                    return of("in-sync");
                }
                return of(null);
            });
            const { service } = createService(sendV2);

            const exit = service.afterExit(version);
            const launch = service.beforeLaunch(version);
            await new Promise(resolve => { setTimeout(resolve, 0); });
            releaseStatus();
            await Promise.all([exit, launch]);

            expect(order).toEqual(["exit-status", "exit-status-done", "launch-status"]);
        });

        it("does not push after exit when the game is running again (I3)", async () => {
            const sendV2 = jest.fn((channel: string) => {
                if (channel === "sync-get-launch-mode") { return of("auto"); }
                if (channel === "sync-get-status") { return of("local-changed"); }
                return of({ current: 1, total: 1 });
            });
            const { service } = createService(sendV2);

            await service.afterExit(version, () => true);

            expect(sendV2).not.toHaveBeenCalledWith("sync-push", expect.anything());
        });
    });

    describe("unlink", () => {
        it("asks for confirmation before unlinking", async () => {
            const sendV2 = jest.fn(() => of(undefined));
            const { service, modals } = createService(sendV2);
            modals.openModal.mockResolvedValue({ exitCode: 2 });

            expect(await service.unlink(version)).toBe(false);
            expect(sendV2).not.toHaveBeenCalledWith("sync-unlink", expect.anything());

            modals.openModal.mockResolvedValue({ exitCode: 0 });
            expect(await service.unlink(version)).toBe(true);
            expect(sendV2).toHaveBeenCalledWith("sync-unlink", version);
        });
    });

    describe("settings", () => {
        it("changes the sync folder and launch mode from the settings window", async () => {
            const info = { linked: true, status: "in-sync", storeTarget: "/old", launchMode: "ask", lastSyncedAt: "2026-12-06T10:00:00.000Z", name: "T" };
            const sendV2 = jest.fn((channel: string) => (channel === "sync-get-settings" ? of(info) : of(undefined)));
            const { service, modals } = createService(sendV2);
            modals.openModal.mockResolvedValue({ exitCode: 0, data: { mode: "auto", storeTarget: "/new" } });

            await service.openSettings(version);

            expect(modals.openModal).toHaveBeenCalledWith("SyncSettingsModal", { data: { ...info, version } });
            expect(sendV2).toHaveBeenCalledWith("sync-set-store-target", { version, storeTarget: "/new" });
            expect(sendV2).toHaveBeenCalledWith("sync-set-launch-mode", { version, mode: "auto" });
        });

        it("keeps the folder when it was not changed", async () => {
            const info = { linked: true, status: "in-sync", storeTarget: "/old", launchMode: "ask", extraExcludes: [] as string[] };
            const sendV2 = jest.fn((channel: string) => (channel === "sync-get-settings" ? of(info) : of(undefined)));
            const { service, modals } = createService(sendV2);
            modals.openModal.mockResolvedValue({ exitCode: 0, data: { mode: "off", storeTarget: "/old", extraExcludes: [] } });

            await service.openSettings(version);

            expect(sendV2).not.toHaveBeenCalledWith("sync-set-store-target", expect.anything());
            expect(sendV2).not.toHaveBeenCalledWith("sync-set-extra-excludes", expect.anything());
        });
    });

    it("saves changed excluded paths from the settings window", async () => {
        const info = { linked: true, status: "in-sync", storeTarget: "/s", launchMode: "ask", extraExcludes: ["UserData/Old/"] };
        const sendV2 = jest.fn((channel: string) => (channel === "sync-get-settings" ? of(info) : of(undefined)));
        const { service, modals } = createService(sendV2);
        modals.openModal.mockResolvedValue({ exitCode: 0, data: { mode: "ask", storeTarget: "/s", extraExcludes: ["UserData/Big/"] } });

        await service.openSettings(version);

        expect(sendV2).toHaveBeenCalledWith("sync-set-extra-excludes", { version, excludes: ["UserData/Big/"] });
    });

    it("lists replay folders in the settings window and saves the ones to keep", async () => {
        const info = { linked: true, status: "in-sync", storeTarget: "/s", launchMode: "ask", extraExcludes: [] as string[], keepReplays: [] as string[] };
        const folders = [{ path: "UserData/BeatLeader/Replays/", files: 3, bytes: 3e6 }];
        const sendV2 = jest.fn((channel: string) => {
            if (channel === "sync-get-settings") { return of(info); }
            if (channel === "sync-list-replay-folders") { return of(folders); }
            return of(undefined);
        });
        const { service, modals } = createService(sendV2);
        modals.openModal.mockResolvedValue({ exitCode: 0, data: { mode: "ask", storeTarget: "/s", extraExcludes: [], keepReplays: ["UserData/BeatLeader/Replays/"] } });

        await service.openSettings(version);

        // The window lists the replay folders itself, after opening
        expect(modals.openModal).toHaveBeenCalledWith("SyncSettingsModal", { data: { ...info, version } });
        expect(sendV2).toHaveBeenCalledWith("sync-set-keep-replays", { version, folders: ["UserData/BeatLeader/Replays/"] });
    });

    it("creates an instance with the replay folders ticked in setup", async () => {
        const sendV2 = jest.fn(() => of({ current: 1, total: 1, data: {} }));
        const { service, modals } = createService(sendV2);
        modals.openModal.mockResolvedValue({ exitCode: 0, data: { action: "create", storeTarget: "/s", name: "T", keepReplays: ["UserData/BeatLeader/Replays/"] } });

        expect(await service.setup(version)).toBe(version);

        expect(sendV2).toHaveBeenCalledWith("sync-create-instance", { version, storeTarget: "/s", name: "T", keepReplays: ["UserData/BeatLeader/Replays/"] });
    });

    describe("zip", () => {
        it("exports to the file the user picks", async () => {
            const sendV2 = jest.fn((channel: string) => (channel === "save-file" ? of("/out/T.zip") : of({ current: 1, total: 1, data: "/out/T.zip" })));
            const { service, notifications } = createService(sendV2);

            await service.exportZip(version);

            expect(sendV2).toHaveBeenCalledWith("sync-export-zip", { version, outPath: "/out/T.zip", keepReplays: [] });
            expect(notifications.notifySuccess).toHaveBeenCalledTimes(1);
        });

        it("asks which replay folders to include, pre-ticking the instance's choice", async () => {
            const folders = [{ path: "UserData/BeatLeader/Replays/", files: 2, bytes: 2e6 }, { path: "UserData/LocalLeaderboard/Replays/", files: 2, bytes: 2e6 }];
            const info = { linked: true, status: "in-sync", storeTarget: "/s", launchMode: "ask", extraExcludes: [] as string[], keepReplays: ["UserData/BeatLeader/Replays/"] };
            const sendV2 = jest.fn((channel: string) => {
                if (channel === "sync-list-replay-folders") { return of(folders); }
                if (channel === "sync-get-settings") { return of(info); }
                if (channel === "save-file") { return of("/out/T.zip"); }
                return of({ current: 1, total: 1, data: "/out/T.zip" });
            });
            const { service, modals } = createService(sendV2);
            modals.openModal.mockResolvedValue({ exitCode: 0, data: ["UserData/LocalLeaderboard/Replays/"] });

            await service.exportZip(version);

            expect(modals.openModal).toHaveBeenCalledWith("ExportZipModal", { data: { replayFolders: folders, keepReplays: ["UserData/BeatLeader/Replays/"] } });
            expect(sendV2).toHaveBeenCalledWith("sync-export-zip", { version, outPath: "/out/T.zip", keepReplays: ["UserData/LocalLeaderboard/Replays/"] });
        });

        it("suggests a name without dots and adds .zip when the dialog drops it", async () => {
            const sendV2 = jest.fn((channel: string) => (channel === "save-file" ? of("/out/awft") : of({ current: 1, total: 1, data: "/out/awft.zip" })));
            const { service } = createService(sendV2);

            await service.exportZip({ BSVersion: "1.40.8", name: "Tournament" });

            expect(sendV2).toHaveBeenCalledWith("save-file", expect.objectContaining({ filename: "1-40-8 Tournament sync.zip" }));
            expect(sendV2).toHaveBeenCalledWith("sync-export-zip", { version: { BSVersion: "1.40.8", name: "Tournament" }, outPath: "/out/awft.zip", keepReplays: [] });
        });

        it("does nothing when the save dialog is cancelled", async () => {
            const sendV2 = jest.fn((channel: string) => (channel === "save-file" ? of(null) : of(undefined)));
            const { service } = createService(sendV2);

            await service.exportZip(version);

            expect(sendV2).not.toHaveBeenCalledWith("sync-export-zip", expect.anything());
        });

        it("imports the picked zip with the mode chosen in the window", async () => {
            const info = { instanceId: "i", name: "T", gameVersion: "1.40.8", linkedVersion: version, canUpdate: true, gameInstalled: true };
            const created: BSVersion = { BSVersion: "1.40.8", name: "T" };
            const sendV2 = jest.fn((channel: string) => {
                if (channel === "open-dialog") { return of({ canceled: false, filePaths: ["/in/T.zip"] }); }
                if (channel === "sync-read-zip") { return of(info); }
                return of({ current: 1, total: 1, data: { version: created, missingUpstream: [] } });
            });
            const { service, modals } = createService(sendV2);
            modals.openModal.mockResolvedValue({ exitCode: 0, data: "update" });

            expect(await service.importZip()).toEqual(created);
            expect(modals.openModal).toHaveBeenCalledWith("ImportZipModal", { data: info });
            expect(sendV2).toHaveBeenCalledWith("sync-import-zip", { zipPath: "/in/T.zip", mode: "update" });
        });

        it("does not import when the window is cancelled", async () => {
            const sendV2 = jest.fn((channel: string) => {
                if (channel === "open-dialog") { return of({ canceled: false, filePaths: ["/in/T.zip"] }); }
                return of({ instanceId: "i", name: "T", gameVersion: "1.40.8", linkedVersion: null });
            });
            const { service } = createService(sendV2);

            expect(await service.importZip()).toBeNull();
            expect(sendV2).not.toHaveBeenCalledWith("sync-import-zip", expect.anything());
        });

        it("explains a file that is not a sync export", async () => {
            const sendV2 = jest.fn((channel: string) => (channel === "open-dialog"
                ? of({ canceled: false, filePaths: ["/in/x.zip"] })
                : throwError(() => new CustomError("x", "sync-invalid-zip"))));
            const { service, notifications } = createService(sendV2);

            expect(await service.importZip()).toBeNull();
            expect(notifications.notifyWarning.mock.calls[0][0].title).toBe("notifications.instance-sync.sync-invalid-zip.title");
        });
    });

    it("warns about items a zip import could not download", async () => {
        const created: BSVersion = { BSVersion: "1.40.8", name: "T" };
        const sendV2 = jest.fn((channel: string) => {
            if (channel === "open-dialog") { return of({ canceled: false, filePaths: ["/in/T.zip"] }); }
            if (channel === "sync-read-zip") { return of({ instanceId: "i", name: "T", gameVersion: "1.40.8", linkedVersion: null, canUpdate: false, gameInstalled: true }); }
            return of({ current: 1, total: 1, data: { version: created, missingUpstream: [{ kind: "map", id: "h", label: "1a (Song - Mapper)" }] } });
        });
        const { service, modals, notifications } = createService(sendV2);
        modals.openModal.mockResolvedValue({ exitCode: 0, data: "new" });

        expect(await service.importZip()).toEqual(created);
        expect(notifications.notifyWarning.mock.calls[0][0].desc).toContain("1a (Song - Mapper)");
        expect(notifications.notifySuccess).not.toHaveBeenCalled();
    });

    describe("shared folders", () => {
        const sharedWith = [{ label: "Old (1.39.1)", synced: false }];
        const linkedError = () => throwError(() => new CustomError("shared", "sync-linked-content", { folders: ["Beat Saber_Data/CustomLevels/"], sharedWith }));

        it("asks before pulling into shared folders and retries with permission", async () => {
            const sendV2 = jest.fn((channel: string, args?: { allowShared?: boolean }) => {
                if (channel === "sync-pull") {
                    return args?.allowShared ? of({ current: 1, total: 1, data: { version, manifest: {}, missingUpstream: [] } }) : linkedError();
                }
                return of(undefined);
            });
            const { service, modals } = createService(sendV2);
            modals.openModal.mockResolvedValue({ exitCode: 0 });

            expect(await service.pull(version)).toEqual(version);
            expect(modals.openModal).toHaveBeenCalledWith("SharedFoldersModal", { data: { version, folders: ["Beat Saber_Data/CustomLevels/"], sharedWith } });
            expect(sendV2).toHaveBeenCalledWith("sync-pull", { version, allowShared: true });
        });

        it("does not pull when the user declines", async () => {
            const sendV2 = jest.fn((channel: string) => (channel === "sync-pull" ? linkedError() : of(undefined)));
            const { service, modals } = createService(sendV2);
            modals.openModal.mockResolvedValue({ exitCode: 2 });

            expect(await service.pull(version)).toBeNull();
            expect(sendV2).toHaveBeenCalledTimes(1);
        });

        it("asks during conflict resolution too", async () => {
            const sendV2 = jest.fn((channel: string, args?: { allowShared?: boolean }) => {
                if (channel === "sync-push") { return throwError(() => new CustomError("conflict", "sync-conflict")); }
                if (channel === "sync-resolve-conflict") { return args?.allowShared ? of({ current: 1, total: 1 }) : linkedError(); }
                return of(null);
            });
            const { service, modals } = createService(sendV2);
            modals.openModal.mockImplementation(async (modal: string) => (modal === "SyncConflictModal" ? { exitCode: 0, data: "remote" } : { exitCode: 0 }));

            await service.push(version);

            expect(sendV2).toHaveBeenCalledWith("sync-resolve-conflict", { version, keep: "remote", allowShared: true });
        });
    });

    it("launches without syncing, with a notice, when the shared prompt is declined before launch (3)", async () => {
        const sendV2 = jest.fn((channel: string) => {
            if (channel === "sync-get-launch-mode") { return of("auto"); }
            if (channel === "sync-get-status") { return of("remote-changed"); }
            if (channel === "sync-pull") { return throwError(() => new CustomError("shared", "sync-linked-content", { folders: ["x/"], sharedWith: [] })); }
            return of(null);
        });
        const { service, modals, notifications } = createService(sendV2);
        modals.openModal.mockResolvedValue({ exitCode: 2 });

        expect(await service.beforeLaunch(version)).toEqual({ launch: true, version });
        expect(notifications.notifyInfo.mock.calls.map(c => c[0].title)).toContain("notifications.instance-sync.shared-declined.title");
    });

    it("launches without syncing when the shared prompt is declined inside Keep synced (3)", async () => {
        const sendV2 = jest.fn((channel: string) => {
            if (channel === "sync-get-launch-mode") { return of("ask"); }
            if (channel === "sync-get-status") { return of("conflict"); }
            if (channel === "sync-resolve-conflict") { return throwError(() => new CustomError("shared", "sync-linked-content", { folders: ["x/"], sharedWith: [] })); }
            return of(null);
        });
        const { service, modals } = createService(sendV2);
        modals.openModal.mockImplementation(async (modal: string) => (modal === "SyncConflictModal" ? { exitCode: 0, data: "remote" } : { exitCode: 2 }));

        expect(await service.beforeLaunch(version)).toEqual({ launch: true, version });
    });

    describe("Google Drive", () => {
        it("signs in and reports the account", async () => {
            const sendV2 = jest.fn((channel: string) => (channel === "drive-sign-in" ? of({ configured: true, signedIn: true, email: "me@x", insecureStorage: false }) : of(undefined)));
            const { service, notifications } = createService(sendV2);

            const status = await service.driveSignIn();

            expect(status.email).toBe("me@x");
            expect(notifications.notifySuccess).toHaveBeenCalledTimes(1);
        });

        it("explains a failed sign-in", async () => {
            const sendV2 = jest.fn(() => throwError(() => new CustomError("x", "sync-drive-auth-timeout")));
            const { service, notifications } = createService(sendV2);

            expect(await service.driveSignIn()).toBeNull();
            expect(notifications.notifyWarning.mock.calls[0][0].title).toBe("notifications.instance-sync.sync-drive-auth-timeout.title");
        });

        it("resolves the Drive destination to the account's sync folder target", async () => {
            const sendV2 = jest.fn((channel: string) => (channel === "drive-root-target" ? of("gdrive://acc/root") : of(undefined)));
            const { service } = createService(sendV2);

            expect(await service.pickTarget("gdrive")).toBe("gdrive://acc/root");
        });

        it("moves the instance when settings ask to move it", async () => {
            const info = { linked: true, status: "in-sync", storeTarget: "/old", launchMode: "ask", extraExcludes: [] as string[] };
            const sendV2 = jest.fn((channel: string) => {
                if (channel === "sync-get-settings") { return of(info); }
                if (channel === "sync-move-to-target") { return of({ current: 1, total: 1, data: {} }); }
                return of(undefined);
            });
            const { service, modals } = createService(sendV2);
            modals.openModal.mockResolvedValue({ exitCode: 0, data: { mode: "ask", storeTarget: "gdrive://acc/root", extraExcludes: [], move: true } });

            await service.openSettings(version);

            expect(sendV2).toHaveBeenCalledWith("sync-move-to-target", { version, storeTarget: "gdrive://acc/root" });
            expect(sendV2).not.toHaveBeenCalledWith("sync-set-store-target", expect.anything());
        });

        it("labels Drive targets, with the account when known", () => {
            expect(InstanceSyncService.targetLabel("gdrive://acc/root")).toBe("Google Drive");
            expect(InstanceSyncService.targetLabel("gdrive://acc/root", "me@x")).toBe("Google Drive (me@x)");
            expect(InstanceSyncService.targetLabel("/home/me/sync", "me@x")).toBe("/home/me/sync");
        });

        it("shows the specific Drive problem before launching anyway", async () => {
            const sendV2 = jest.fn((channel: string) => {
                if (channel === "sync-get-launch-mode") { return of("auto"); }
                if (channel === "sync-get-status") { return throwError(() => new CustomError("x", "sync-drive-auth")); }
                return of(null);
            });
            const { service, notifications } = createService(sendV2);

            expect(await service.beforeLaunch(version)).toEqual({ launch: true, version });
            expect(notifications.notifyWarning.mock.calls[0][0].title).toBe("notifications.instance-sync.sync-drive-auth.title");
        });

        it("names the signed-in account when the instance belongs to another one", async () => {
            const sendV2 = jest.fn(() => throwError(() => new CustomError("x", "sync-drive-account-mismatch", { signedInAs: "me@x" })));
            const { service, notifications } = createService(sendV2);

            await service.push(version);

            expect(notifications.notifyWarning.mock.calls[0][0].desc).toContain("me@x");
        });

        it("launches after a check that hangs (I2)", async () => {
            const sendV2 = jest.fn((channel: string) => (channel === "sync-get-launch-mode" ? of("auto") : new Observable<never>(() => undefined)));
            const { service, notifications } = createService(sendV2);
            (InstanceSyncService as unknown as { LAUNCH_CHECK_TIMEOUT_MS: number }).LAUNCH_CHECK_TIMEOUT_MS = 20;

            expect(await service.beforeLaunch(version)).toEqual({ launch: true, version });
            expect(notifications.notifyWarning).toHaveBeenCalledTimes(1);
        });
    });

    it("formats transfer sizes for the progress label", () => {
        expect(InstanceSyncService.progressLabel({ phase: "upload", done: 1.5e9, total: 10.25e9, unit: "bytes" })).toBe("Uploading… 1.50 GB / 10.25 GB");
        expect(InstanceSyncService.progressLabel({ phase: "download", done: 512e3, total: 20e6, unit: "bytes" })).toBe("Downloading… 0.51 MB / 20.00 MB");
        expect(InstanceSyncService.progressLabel(undefined)).toBeUndefined();
    });

    it("offers a cancel button that cancels the running operation", async () => {
        const sendV2 = jest.fn((channel: string) => (channel === "sync-push" ? of({ current: 1, total: 1, data: {} }) : of(undefined)));
        const { service } = createService(sendV2);
        const { progressBar } = service as unknown as { progressBar: { show: jest.Mock } };

        await service.push(version);

        const options = progressBar.show.mock.calls[0][2] as { onCancel?: () => void };
        options.onCancel();
        expect(sendV2).toHaveBeenCalledWith("sync-cancel", version);
    });

    it("keeps a cancelled operation's error away from the progress bar", async () => {
        const sendV2 = jest.fn((channel: string) => (channel === "sync-push" ? throwError(() => new CustomError("cancelled", "sync-cancelled")) : of(undefined)));
        const { service, notifications } = createService(sendV2);
        const { progressBar } = service as unknown as { progressBar: { show: jest.Mock } };

        await service.push(version);

        const barError = jest.fn();
        (progressBar.show.mock.calls[0][0] as Observable<unknown>).subscribe({ error: barError });
        expect(barError).not.toHaveBeenCalled();
        expect(notifications.notifyError).not.toHaveBeenCalled();
    });

    it("labels each sync phase", () => {
        expect(InstanceSyncService.progressLabel({ phase: "maps", done: 1200, total: 4062, unit: "items" })).toBe("Checking maps… 1200 / 4062");
        expect(InstanceSyncService.progressLabel({ phase: "hash", done: 3e6, total: 9e6, unit: "bytes" })).toBe("Hashing files… 3.00 MB / 9.00 MB");
        expect(InstanceSyncService.progressLabel({ phase: "zip", done: 0.8e9, total: 1.2e9, unit: "bytes" })).toBe("Writing zip… 0.80 GB / 1.20 GB");
        expect(InstanceSyncService.progressLabel({ phase: "map-downloads", done: 120, total: 3990, unit: "items" })).toBe("Downloading maps… 120 / 3990");
    });
});
