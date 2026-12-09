import { catchError, EMPTY, lastValueFrom, map, Observable } from "rxjs";
import { logRenderError } from "renderer";
import { SyncConflictModal } from "renderer/components/modal/modal-types/instance-sync/sync-conflict-modal.component";
import { PrePullModal } from "renderer/components/modal/modal-types/instance-sync/pre-pull-modal.component";
import { PushAfterExitModal } from "renderer/components/modal/modal-types/instance-sync/push-after-exit-modal.component";
import { SyncSettingsModal } from "renderer/components/modal/modal-types/instance-sync/sync-settings-modal.component";
import { UnlinkSyncModal } from "renderer/components/modal/modal-types/instance-sync/unlink-sync-modal.component";
import { ImportZipModal } from "renderer/components/modal/modal-types/instance-sync/import-zip-modal.component";
import { ExportZipModal } from "renderer/components/modal/modal-types/instance-sync/export-zip-modal.component";
import { SharedFoldersModal } from "renderer/components/modal/modal-types/instance-sync/shared-folders-modal.component";
import { SyncSetupModal, SyncSetupResult } from "renderer/components/modal/modal-types/instance-sync/sync-setup-modal.component";
import { BSVersion } from "shared/bs-version.interface";
import { CustomError } from "shared/models/exceptions/custom-error.class";
import type { InstanceIndexEntry, LaunchSyncMode, SyncInfo, SyncPhaseProgress, SyncStatus } from "main/services/instance-sync/sync-manifest.model";
import type { ConflictReport } from "main/services/instance-sync/conflict-report";
import type { DriveAuthStatus } from "main/services/instance-sync/google-drive-auth.service";
import type { ReplayFolder } from "main/services/instance-sync/instance-scanner";
import { IpcService } from "./ipc.service";
import { ModalExitCode, ModalService } from "./modale.service";
import { NotificationService } from "./notification.service";
import { ProgressBarService } from "./progress-bar.service";
import { Progression } from "main/helpers/fs.helpers";

const NOTIF = "notifications.instance-sync";

/** Progress bar text per sync phase. */
const PHASE_LABELS: Record<SyncPhaseProgress["phase"], string> = {
    mods: "Checking mods…",
    maps: "Checking maps…",
    beatsaver: "Asking BeatSaver…",
    models: "Checking models…",
    hash: "Hashing files…",
    remote: "Checking sync location…",
    upload: "Uploading…",
    download: "Downloading…",
    zip: "Writing zip…",
    "mod-installs": "Installing mods…",
    "map-downloads": "Downloading maps…",
    "model-downloads": "Downloading models…",
};

export class InstanceSyncService {
    private static instance: InstanceSyncService;

    public static getInstance(): InstanceSyncService {
        if (!InstanceSyncService.instance) {
            InstanceSyncService.instance = new InstanceSyncService();
        }
        return InstanceSyncService.instance;
    }

    private readonly ipc: IpcService;
    private readonly modals: ModalService;
    private readonly notifications: NotificationService;
    private readonly progressBar: ProgressBarService;
    /** Post-exit sync still running; the next pre-launch check waits for it. */
    private pendingExit: Promise<void> | null = null;

    private constructor() {
        this.ipc = IpcService.getInstance();
        this.modals = ModalService.getInstance();
        this.notifications = NotificationService.getInstance();
        this.progressBar = ProgressBarService.getInstance();
    }

    private notifyDeclinedShared(): void {
        this.notifications.notifyInfo({ title: `${NOTIF}.shared-declined.title`, desc: `${NOTIF}.shared-declined.msg` });
    }

    /** Name the mods, maps and models upstream no longer serves. */
    private warnMissing(missing: { id: string; label?: string }[]): void {
        logRenderError("Sync: items no longer available upstream", missing);
        const names = missing.map(m => m.label ?? m.id);
        this.notifications.notifyWarning({
            title: `${NOTIF}.missing-upstream.title`,
            desc: `${names.length} item(s) could not be downloaded: ${names.join(", ")}`,
            duration: 15000,
        });
    }

    /** Cancelled by the user at the shared-folders question: not an error. */
    private static readonly DECLINED: unique symbol = Symbol("declined");
    /** The user pressed cancel on the progress bar. */
    private static readonly CANCELLED: unique symbol = Symbol("cancelled");

    private static isCancelled(e: unknown): boolean {
        return (e as CustomError)?.code === "sync-cancelled";
    }

    /**
     * Run `op` without touching shared folders; if the version uses some, ask once and retry with permission.
     * Rejects with DECLINED when the user says no.
     */
    private async withSharedConsent<T>(version: BSVersion, op: (allowShared: boolean) => Promise<T>): Promise<T> {
        try {
            return await op(false);
        } catch (e) {
            if ((e as CustomError)?.code !== "sync-linked-content") {
                throw e;
            }
            const data = (e as CustomError).data as { folders?: string[]; sharedWith?: { label: string; synced: boolean }[] } | undefined;
            const res = await this.modals.openModal(SharedFoldersModal, { data: { version, folders: data?.folders ?? [], sharedWith: data?.sharedWith ?? [] } });
            if (res.exitCode !== ModalExitCode.COMPLETED) {
                throw InstanceSyncService.DECLINED;
            }
            return op(true);
        }
    }

    /** "Uploading… 1.50 GB / 10.25 GB" from a sync progress `extra` (see SyncPhaseProgress), or undefined without one. */
    public static progressLabel(extra: unknown): string | undefined {
        const p = extra as Partial<SyncPhaseProgress> | undefined;
        const name = p?.phase && PHASE_LABELS[p.phase];
        if (!name) { return undefined; }
        if (!p.total) { return name; } // count not known yet
        if (p.unit === "items") {
            return `${name} ${p.done ?? 0} / ${p.total}`;
        }
        const unit = p.total >= 1e9 ? { size: 1e9, name: "GB" } : { size: 1e6, name: "MB" };
        const fmt = (n: number) => `${(n / unit.size).toFixed(2)} ${unit.name}`;
        return `${name} ${fmt(p.done ?? 0)} / ${fmt(p.total)}`;
    }

    /**
     * Run a progress Observable behind the progress bar and resolve with its last data.
     * The bar shows the current phase's own progress, and a cancel button for `cancelFor` (a version, or null for imports).
     */
    private async run<T>(obs: Observable<Progression<T>>, cancelFor?: BSVersion | null): Promise<T> {
        // The bar only displays progress: errors (a cancel included) reach the caller through lastValueFrom below
        this.progressBar.show(obs.pipe(map(p => {
            const phase = p?.extra as SyncPhaseProgress | undefined;
            const label = InstanceSyncService.progressLabel(phase);
            return label ? { progression: phase.total ? Math.floor((phase.done / phase.total) * 100) : 0, label } : p;
        }), catchError(() => EMPTY)), undefined, cancelFor === undefined ? undefined : {
            onCancel: () => { lastValueFrom(this.ipc.sendV2("sync-cancel", cancelFor), { defaultValue: undefined }).catch((): void => undefined); },
        });
        try {
            let last: T;
            await lastValueFrom(obs, { defaultValue: undefined }).then(p => { last = p?.data; });
            return last;
        } finally {
            this.progressBar.hide();
        }
    }

    private async handleError(version: BSVersion, error: unknown): Promise<void> {
        const code = (error as CustomError)?.code;
        if (code === "sync-drive-auth-cancelled" || code === "sync-cancelled" || this.explain(error)) {
            return;
        }
        switch (code) {
            case "sync-conflict":
            case "sync-local-changes":
                return this.resolveConflictFlow(version);

            case "sync-remote-still-syncing":
                this.notifications.notifyInfo({ title: `${NOTIF}.still-syncing.title`, desc: `${NOTIF}.still-syncing.msg` });
                return;
            case "sync-needs-game-version":
                this.notifications.notifyWarning({ title: `${NOTIF}.needs-game-version.title`, desc: `${NOTIF}.needs-game-version.msg` });
                return;
            default:
                logRenderError("Instance sync failed", error);
                this.notifications.notifyError({ title: `${NOTIF}.error.title`, desc: `${NOTIF}.error.msg` });
        }
    }

    private async resolveConflictFlow(version: BSVersion): Promise<void> {
        await this.conflictFlow(version, false);
    }

    /** Show what differs, let the user keep one side (or launch without syncing when allowed). */
    private async conflictFlow(version: BSVersion, allowLaunch: boolean): Promise<{ outcome: "resolved" | "launch" | "cancel"; version: BSVersion }> {
        let report: ConflictReport = null;
        try {
            report = await this.run(this.ipc.sendV2("sync-describe-conflict", version), version);
        } catch (e) {
            if (InstanceSyncService.isCancelled(e)) {
                return { outcome: "cancel", version };
            }
        }
        const res = await this.modals.openModal(SyncConflictModal, { data: { version, report, allowLaunch } });
        if (res.exitCode !== ModalExitCode.COMPLETED) {
            return { outcome: "cancel", version };
        }
        if (res.data === "launch") {
            return { outcome: "launch", version };
        }
        try {
            const keep = res.data;
            const result = await this.withSharedConsent(version, allowShared => this.run(
                this.ipc.sendV2("sync-resolve-conflict", allowShared ? { version, keep, allowShared } : { version, keep }),
                version,
            ));
            this.notifications.notifySuccess({ title: `${NOTIF}.resolved.title`, desc: `${NOTIF}.resolved.msg` });
            // Keeping the synced copy can move the instance to another version folder (game version changed)
            const moved = (result as { version?: BSVersion } | undefined)?.version;
            return { outcome: "resolved", version: moved ?? version };
        } catch (e) {
            if (e === InstanceSyncService.DECLINED) {
                if (!allowLaunch) {
                    return { outcome: "cancel", version };
                }
                this.notifyDeclinedShared();
                return { outcome: "launch", version };
            }
            if (InstanceSyncService.isCancelled(e)) {
                return { outcome: "cancel", version };
            }
            logRenderError("Resolving sync conflict failed", e);
            this.notifications.notifyError({ title: `${NOTIF}.error.title`, desc: `${NOTIF}.error.msg` });
            return { outcome: "resolved", version };
        }
    }

    /** Mode and status for the launch hooks; null when this version does not sync around launches. */
    private launchContext(version: BSVersion): Promise<{ mode: LaunchSyncMode; status: SyncStatus } | null> {
        let timer: ReturnType<typeof setTimeout>;
        const timeout = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("Sync check timed out")), InstanceSyncService.LAUNCH_CHECK_TIMEOUT_MS);
        });
        return Promise.race([this.readLaunchContext(version), timeout]).finally(() => clearTimeout(timer));
    }

    private async readLaunchContext(version: BSVersion): Promise<{ mode: LaunchSyncMode; status: SyncStatus } | null> {
        const mode = await lastValueFrom(this.ipc.sendV2("sync-get-launch-mode", version));
        if (!mode || mode === "off") {
            return null;
        }
        const status = await lastValueFrom(this.ipc.sendV2("sync-get-status", version));
        return { mode, status };
    }

    /** Runs before a launch from the BS Manager window. Never blocks play because of a sync problem. */
    public async beforeLaunch(version: BSVersion): Promise<{ launch: boolean; version: BSVersion }> {
        await this.pendingExit;
        const go = (v: BSVersion = version) => ({ launch: true, version: v });
        let context: { mode: LaunchSyncMode; status: SyncStatus } | null;
        try {
            context = await this.launchContext(version);
        } catch (e) {
            logRenderError("Sync check before launch failed", e);
            if (!this.explain(e)) {
                this.notifications.notifyWarning({ title: `${NOTIF}.launch-check-failed.title`, desc: `${NOTIF}.launch-check-failed.msg` });
            }
            return go();
        }
        if (!context) {
            return go();
        }

        switch (context.status) {
            case "remote-syncing":
                this.notifications.notifyInfo({ title: `${NOTIF}.still-syncing.title`, desc: `${NOTIF}.still-syncing.msg` });
                return go();
            case "remote-changed": {
                if (context.mode === "ask") {
                    const res = await this.modals.openModal(PrePullModal, { data: version });
                    if (res.exitCode !== ModalExitCode.COMPLETED) {
                        return { launch: false, version };
                    }
                    if (res.data === "skip") {
                        return go();
                    }
                }
                const pulled = await this.pullOrDecline(version);
                if (pulled === InstanceSyncService.CANCELLED) {
                    return { launch: false, version };
                }
                if (pulled === InstanceSyncService.DECLINED) {
                    this.notifyDeclinedShared();
                    return go();
                }
                return go(pulled ?? version);
            }
            case "conflict": {
                const { outcome, version: resolved } = await this.conflictFlow(version, true);
                return outcome === "cancel" ? { launch: false, version } : go(resolved);
            }
            default:
                return go();
        }
    }

    /**
     * Runs after a game launched from the BS Manager window has exited.
     * `isRunning` reports whether a game was started again meanwhile; then nothing is pushed.
     */
    public afterExit(version: BSVersion, isRunning: () => boolean = () => false): Promise<void> {
        const run = this.doAfterExit(version, isRunning).finally(() => {
            if (this.pendingExit === run) { this.pendingExit = null; }
        });
        this.pendingExit = run;
        return run;
    }

    private async doAfterExit(version: BSVersion, isRunning: () => boolean): Promise<void> {
        let context: { mode: LaunchSyncMode; status: SyncStatus } | null;
        try {
            context = await this.launchContext(version);
        } catch (e) {
            logRenderError("Sync check after exit failed", e);
            if (!this.explain(e)) {
                this.notifications.notifyWarning({ title: `${NOTIF}.launch-check-failed.title`, desc: `${NOTIF}.launch-check-failed.msg` });
            }
            return;
        }
        if (!context) {
            return;
        }

        if (context.status === "local-changed") {
            if (context.mode === "ask") {
                const res = await this.modals.openModal(PushAfterExitModal, { data: version });
                if (res.exitCode !== ModalExitCode.COMPLETED || res.data !== "push") {
                    return;
                }
            }
            if (isRunning()) {
                return; // never push while the game may be writing its files
            }
            await this.push(version);
            return;
        }
        if (context.status === "conflict") {
            await this.conflictFlow(version, false);
        }
    }

    /** Stop syncing this version on this PC, after confirmation. Resolves true when unlinked. */
    public async unlink(version: BSVersion): Promise<boolean> {
        const res = await this.modals.openModal(UnlinkSyncModal, { data: version });
        if (res.exitCode !== ModalExitCode.COMPLETED) {
            return false;
        }
        try {
            await lastValueFrom(this.ipc.sendV2("sync-unlink", version), { defaultValue: undefined });
            this.notifications.notifySuccess({ title: `${NOTIF}.unlinked.title`, desc: `${NOTIF}.unlinked.msg` });
            return true;
        } catch (e) {
            await this.handleError(version, e);
            return false;
        }
    }

    /** Human label for a sync target: "Google Drive" or the folder path. */
    public static targetLabel(storeTarget: string, driveEmail?: string): string {
        if (!storeTarget?.startsWith("gdrive://")) { return storeTarget; }
        return driveEmail ? `Google Drive (${driveEmail})` : "Google Drive";
    }

    /** A sync check before launch never waits longer than this; the game launches anyway. */
    private static LAUNCH_CHECK_TIMEOUT_MS = 20_000;

    /** Error codes with their own explanation (shown as warnings, everywhere including launch). */
    private static readonly EXPLAINED_CODES = new Set([
        "sync-linked-content", "sync-duplicate-link", "sync-upstream-unreachable", "sync-incompatible-names", "sync-invalid-manifest",
        "sync-store-unavailable", "sync-remote-missing", "sync-unsupported-version", "sync-not-linked", "sync-invalid-exclude",
        "sync-invalid-zip", "sync-zip-game-mismatch", "sync-drive-auth", "sync-drive-auth-timeout", "sync-drive-not-configured",
        "sync-drive-account-mismatch", "sync-drive-client-mismatch", "sync-target-has-instance", "sync-drive-error", "sync-invalid-target",
        "sync-drive-unavailable", "sync-drive-bad-client", "sync-drive-api-disabled", "sync-drive-scope", "sync-drive-quota", "sync-drive-rate-limit",
    ]);

    private explain(error: unknown): boolean {
        const e = error as CustomError;
        if (!InstanceSyncService.EXPLAINED_CODES.has(e?.code)) {
            return false;
        }
        logRenderError("Instance sync refused", error);
        const signedInAs = (e.data as { signedInAs?: string } | undefined)?.signedInAs;
        const desc = e.code === "sync-drive-account-mismatch" && signedInAs
            ? `This instance is in another Google account's Drive; you are signed in as ${signedInAs}. Sign in with the account that owns it.`
            : `${NOTIF}.${e.code}.msg`;
        this.notifications.notifyWarning({ title: `${NOTIF}.${e.code}.title`, desc });
        return true;
    }

    // === Google Drive === //

    public driveStatus(): Promise<DriveAuthStatus> {
        return lastValueFrom(this.ipc.sendV2("drive-get-status"));
    }

    public async driveSetClient(clientId: string, clientSecret: string): Promise<DriveAuthStatus | null> {
        try {
            return await lastValueFrom(this.ipc.sendV2("drive-set-client", { clientId, clientSecret }));
        } catch (e) {
            await this.handleError(null, e);
            return null;
        }
    }

    public async driveSignIn(): Promise<DriveAuthStatus | null> {
        try {
            const status = await lastValueFrom(this.ipc.sendV2("drive-sign-in"));
            this.notifications.notifySuccess({ title: `${NOTIF}.drive-signed-in.title`, desc: `${NOTIF}.drive-signed-in.msg` });
            return status;
        } catch (e) {
            await this.handleError(null, e);
            return null;
        }
    }

    public driveCancelSignIn(): Promise<void> {
        return lastValueFrom(this.ipc.sendV2("drive-cancel-sign-in"), { defaultValue: undefined });
    }

    /** Instances at a sync location; errors are explained and give an empty list. */
    public async listInstances(storeTarget: string): Promise<InstanceIndexEntry[]> {
        try {
            return await lastValueFrom(this.ipc.sendV2("sync-list-remote-instances", { storeTarget }));
        } catch (e) {
            await this.handleError(null, e);
            return [];
        }
    }

    public async driveSignOut(): Promise<DriveAuthStatus | null> {
        try {
            return await lastValueFrom(this.ipc.sendV2("drive-sign-out"));
        } catch (e) {
            await this.handleError(null, e);
            return null;
        }
    }

    /** Ask for a destination: a folder on this PC, or the signed-in account's Google Drive sync folder. */
    public async pickTarget(kind: "folder" | "gdrive", defaultPath?: string): Promise<string | null> {
        if (kind === "gdrive") {
            try {
                return await lastValueFrom(this.ipc.sendV2("drive-root-target"));
            } catch (e) {
                await this.handleError(null, e);
                return null;
            }
        }
        const res = await lastValueFrom(this.ipc.sendV2("choose-folder", { defaultPath })).catch((): null => null);
        return res && !res.canceled && res.filePaths?.length ? res.filePaths[0] : null;
    }

    public getSyncInfo(version: BSVersion): Promise<SyncInfo> {
        return lastValueFrom(this.ipc.sendV2("sync-get-info", version));
    }

    public async openSettings(version: BSVersion): Promise<void> {
        try {
            // Opens at once: the status and replay folders (each a scan of the instance) load inside the window
            const info = await lastValueFrom(this.ipc.sendV2("sync-get-settings", version));
            if (!info.linked) {
                return;
            }
            const res = await this.modals.openModal(SyncSettingsModal, { data: { ...info, version } });
            if (res.exitCode !== ModalExitCode.COMPLETED || !res.data) {
                return;
            }
            if (res.data.storeTarget && res.data.storeTarget !== info.storeTarget) {
                if (res.data.move) {
                    await this.run(this.ipc.sendV2("sync-move-to-target", { version, storeTarget: res.data.storeTarget }), version);
                    this.notifications.notifySuccess({ title: `${NOTIF}.moved.title`, desc: `${NOTIF}.moved.msg` });
                } else {
                    await lastValueFrom(this.ipc.sendV2("sync-set-store-target", { version, storeTarget: res.data.storeTarget }), { defaultValue: undefined });
                }
            }
            await lastValueFrom(this.ipc.sendV2("sync-set-launch-mode", { version, mode: res.data.mode }), { defaultValue: undefined });
            const excludes = res.data.extraExcludes ?? info.extraExcludes;
            if (JSON.stringify(excludes) !== JSON.stringify(info.extraExcludes ?? [])) {
                await lastValueFrom(this.ipc.sendV2("sync-set-extra-excludes", { version, excludes }), { defaultValue: undefined });
            }
            const keep = [...(res.data.keepReplays ?? info.keepReplays ?? [])].sort();
            if (JSON.stringify(keep) !== JSON.stringify([...(info.keepReplays ?? [])].sort())) {
                await lastValueFrom(this.ipc.sendV2("sync-set-keep-replays", { version, folders: keep }), { defaultValue: undefined });
            }
        } catch (e) {
            await this.handleError(version, e);
        }
    }

    /**
     * Suggested export name, e.g. "1-40-8 Tournament sync.zip". No dots before ".zip": some Linux save dialogs
     * (XDG portal) read "1.40.8 sync" as name "1.40" + extension and mangle it.
     */
    public static zipFileName(version: BSVersion): string {
        const base = [version.BSVersion, version.name].filter(Boolean).join(" ");
        return `${base.replace(/\./g, "-").replace(/[\\/:*?"<>|]/g, "_")} sync.zip`;
    }

    /** Replay folders of `version` with their size (empty when they cannot be read). */
    public async listReplayFolders(version: BSVersion): Promise<ReplayFolder[]> {
        const listed = await lastValueFrom(this.ipc.sendV2("sync-list-replay-folders", version)).catch((): ReplayFolder[] => []);
        return Array.isArray(listed) ? listed : [];
    }

    /** Version menu → "Export sync zip…". */
    public async exportZip(version: BSVersion): Promise<void> {
        const replayFolders = await this.listReplayFolders(version);
        let keepReplays: string[] = [];
        if (replayFolders.length) {
            const info = await lastValueFrom(this.ipc.sendV2("sync-get-settings", version)).catch((): null => null);
            const preset = info?.linked ? info.keepReplays ?? [] : [];
            const res = await this.modals.openModal(ExportZipModal, { data: { replayFolders, keepReplays: preset.filter(f => replayFolders.some(r => r.path === f)) } });
            if (res.exitCode !== ModalExitCode.COMPLETED) {
                return;
            }
            keepReplays = res.data ?? [];
        }
        const chosen = await lastValueFrom(this.ipc.sendV2("save-file", {
            filename: InstanceSyncService.zipFileName(version),
            filters: [{ name: "zip", extensions: ["zip"] }],
        })).catch((): string => null);
        if (!chosen) {
            return;
        }
        const outPath = /\.zip$/i.test(chosen) ? chosen : `${chosen}.zip`;
        try {
            await this.run(this.ipc.sendV2("sync-export-zip", { version, outPath, keepReplays }), version);
            this.notifications.notifySuccess({ title: `${NOTIF}.zip-exported.title`, desc: `${NOTIF}.zip-exported.msg` });
        } catch (e) {
            await this.handleError(version, e);
        }
    }

    /** Add-version menu → "Import sync zip…". Resolves with the version that received the content. */
    public async importZip(): Promise<BSVersion | null> {
        const picked = await lastValueFrom(this.ipc.sendV2("open-dialog", {
            properties: ["openFile"],
            filters: [{ name: "zip", extensions: ["zip"] }],
        })).catch((): null => null);
        const zipPath = picked && !picked.canceled ? picked.filePaths?.[0] : null;
        if (!zipPath) {
            return null;
        }
        try {
            const info = await lastValueFrom(this.ipc.sendV2("sync-read-zip", zipPath));
            const res = await this.modals.openModal(ImportZipModal, { data: info });
            if (res.exitCode !== ModalExitCode.COMPLETED || !res.data) {
                return null;
            }
            const mode = res.data;
            const outcome = await this.withSharedConsent(info.linkedVersion, allowShared => this.run(
                this.ipc.sendV2("sync-import-zip", allowShared ? { zipPath, mode, allowShared } : { zipPath, mode }),
                null,
            ));
            if (outcome?.missingUpstream?.length) {
                this.warnMissing(outcome.missingUpstream);
            } else {
                this.notifications.notifySuccess({ title: `${NOTIF}.zip-imported.title`, desc: `${NOTIF}.zip-imported.msg` });
            }
            return outcome?.version ?? null;
        } catch (e) {
            if (e === InstanceSyncService.DECLINED) {
                return null;
            }
            await this.handleError(null, e);
            return null;
        }
    }

    /** "Add version → From sync folder": download an instance from a sync folder as a new version. */
    public async joinFromSyncFolder(): Promise<BSVersion | null> {
        const res = await this.modals.openModal<SyncSetupResult, BSVersion>(SyncSetupModal, { data: null });
        if (res.exitCode !== ModalExitCode.COMPLETED || res.data?.action !== "pull-new") {
            return null;
        }
        try {
            const created = await this.run(this.ipc.sendV2("sync-pull-new-instance", { storeTarget: res.data.storeTarget, instanceId: res.data.instanceId }), null);
            this.notifications.notifySuccess({ title: `${NOTIF}.pulled.title`, desc: `${NOTIF}.pulled.msg` });
            return created;
        } catch (e) {
            await this.handleError(null, e);
            return null;
        }
    }

    /** True when this version folder is linked to a sync instance on this PC (even if its status cannot be read). */
    public async isLinked(version: BSVersion): Promise<boolean> {
        return (await lastValueFrom(this.ipc.sendV2("sync-get-launch-mode", version)).catch((): null => null)) !== null;
    }

    /** Status, or the error code that prevented it (e.g. the sync folder is missing). */
    public async statusOrError(version: BSVersion): Promise<{ status: SyncStatus | null; errorCode?: string }> {
        try {
            return { status: await lastValueFrom(this.ipc.sendV2("sync-get-status", version)) };
        } catch (e) {
            return { status: null, errorCode: (e as CustomError)?.code ?? "unknown" };
        }
    }

    public getStatus(version: BSVersion): Promise<SyncStatus | null> {
        return lastValueFrom(this.ipc.sendV2("sync-get-status", version)).catch((): null => null);
    }

    public async push(version: BSVersion): Promise<void> {
        try {
            await this.run(this.ipc.sendV2("sync-push", version), version);
            this.notifications.notifySuccess({ title: `${NOTIF}.pushed.title`, desc: `${NOTIF}.pushed.msg` });
        } catch (e) {
            await this.handleError(version, e);
        }
    }

    public async pull(version: BSVersion): Promise<BSVersion | null> {
        const result = await this.pullOrDecline(version);
        return typeof result === "symbol" ? null : result;
    }

    /** Like pull, but tells a declined shared-folders question apart from a failure. */
    private async pullOrDecline(version: BSVersion): Promise<BSVersion | null | typeof InstanceSyncService.DECLINED | typeof InstanceSyncService.CANCELLED> {
        try {
            const outcome = await this.withSharedConsent(version, allowShared => this.run(
                this.ipc.sendV2("sync-pull", allowShared ? { version, allowShared } : { version }),
                version,
            ));
            if (outcome?.missingUpstream?.length) {
                this.warnMissing(outcome.missingUpstream);
            } else {
                this.notifications.notifySuccess({ title: `${NOTIF}.pulled.title`, desc: `${NOTIF}.pulled.msg` });
            }
            return outcome?.version ?? version;
        } catch (e) {
            if (e === InstanceSyncService.DECLINED) {
                return InstanceSyncService.DECLINED;
            }
            if (InstanceSyncService.isCancelled(e)) {
                return InstanceSyncService.CANCELLED;
            }
            await this.handleError(version, e);
            return null;
        }
    }

    /** Create, link or download an instance for `version`. Returns the version that ends up synced, if any. */
    public async setup(version: BSVersion): Promise<BSVersion | null> {
        const res = await this.modals.openModal<SyncSetupResult, BSVersion>(SyncSetupModal, { data: version });
        if (res.exitCode !== ModalExitCode.COMPLETED || !res.data) {
            return null;
        }
        const choice = res.data;
        try {
            switch (choice.action) {
                case "create":
                    await this.run(this.ipc.sendV2("sync-create-instance", { version, storeTarget: choice.storeTarget, name: choice.name, keepReplays: choice.keepReplays ?? [] }), version);
                    this.notifications.notifySuccess({ title: `${NOTIF}.pushed.title`, desc: `${NOTIF}.pushed.msg` });
                    return version;
                case "link": {
                    const status = await this.run(this.ipc.sendV2("sync-link-existing", { version, storeTarget: choice.storeTarget, instanceId: choice.instanceId }), version);
                    if (status === "conflict") {
                        await this.resolveConflictFlow(version);
                    }
                    return version;
                }
                case "pull-new": {
                    const created = await this.run(this.ipc.sendV2("sync-pull-new-instance", { storeTarget: choice.storeTarget, instanceId: choice.instanceId }), null);
                    this.notifications.notifySuccess({ title: `${NOTIF}.pulled.title`, desc: `${NOTIF}.pulled.msg` });
                    return created;
                }
                default:
                    return null;
            }
        } catch (e) {
            await this.handleError(version, e);
            return null;
        }
    }
}
