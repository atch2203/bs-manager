import { lastValueFrom, Observable } from "rxjs";
import { logRenderError } from "renderer";
import { SyncConflictModal } from "renderer/components/modal/modal-types/instance-sync/sync-conflict-modal.component";
import { SyncSetupModal, SyncSetupResult } from "renderer/components/modal/modal-types/instance-sync/sync-setup-modal.component";
import { BSVersion } from "shared/bs-version.interface";
import { CustomError } from "shared/models/exceptions/custom-error.class";
import type { SyncStatus } from "main/services/instance-sync/sync-manifest.model";
import { IpcService } from "./ipc.service";
import { ModalExitCode, ModalService } from "./modale.service";
import { NotificationService } from "./notification.service";
import { ProgressBarService } from "./progress-bar.service";
import { Progression } from "main/helpers/fs.helpers";

const NOTIF = "notifications.instance-sync";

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

    private constructor() {
        this.ipc = IpcService.getInstance();
        this.modals = ModalService.getInstance();
        this.notifications = NotificationService.getInstance();
        this.progressBar = ProgressBarService.getInstance();
    }

    /** Run a progress Observable behind the progress bar and resolve with its last data. */
    private async run<T>(obs: Observable<Progression<T>>): Promise<T> {
        this.progressBar.show(obs);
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
        switch (code) {
            case "sync-conflict":
            case "sync-local-changes":
                return this.resolveConflictFlow(version);
            case "sync-linked-content":
            case "sync-duplicate-link":
            case "sync-upstream-unreachable":
            case "sync-incompatible-names":
            case "sync-invalid-manifest":
                logRenderError("Instance sync refused", error);
                this.notifications.notifyWarning({ title: `${NOTIF}.${code}.title`, desc: `${NOTIF}.${code}.msg` });
                return;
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
        const res = await this.modals.openModal(SyncConflictModal, { data: version });
        if (res.exitCode !== ModalExitCode.COMPLETED) {
            return;
        }
        try {
            await this.run(this.ipc.sendV2("sync-resolve-conflict", { version, keep: res.data }));
            this.notifications.notifySuccess({ title: `${NOTIF}.resolved.title`, desc: `${NOTIF}.resolved.msg` });
        } catch (e) {
            await this.handleError(version, e);
        }
    }

    public getStatus(version: BSVersion): Promise<SyncStatus | null> {
        return lastValueFrom(this.ipc.sendV2("sync-get-status", version)).catch((): null => null);
    }

    public async push(version: BSVersion): Promise<void> {
        try {
            await this.run(this.ipc.sendV2("sync-push", version));
            this.notifications.notifySuccess({ title: `${NOTIF}.pushed.title`, desc: `${NOTIF}.pushed.msg` });
        } catch (e) {
            await this.handleError(version, e);
        }
    }

    public async pull(version: BSVersion): Promise<BSVersion | null> {
        try {
            const outcome = await this.run(this.ipc.sendV2("sync-pull", version));
            if (outcome?.missingUpstream?.length) {
                logRenderError("Sync pull: items no longer available upstream", outcome.missingUpstream);
                this.notifications.notifyWarning({ title: `${NOTIF}.missing-upstream.title`, desc: `${NOTIF}.missing-upstream.msg` });
            } else {
                this.notifications.notifySuccess({ title: `${NOTIF}.pulled.title`, desc: `${NOTIF}.pulled.msg` });
            }
            return outcome?.version ?? version;
        } catch (e) {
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
                    await this.run(this.ipc.sendV2("sync-create-instance", { version, storeTarget: choice.storeTarget, name: choice.name }));
                    this.notifications.notifySuccess({ title: `${NOTIF}.pushed.title`, desc: `${NOTIF}.pushed.msg` });
                    return version;
                case "link": {
                    const status = await lastValueFrom(this.ipc.sendV2("sync-link-existing", { version, storeTarget: choice.storeTarget, instanceId: choice.instanceId }));
                    if (status === "conflict") {
                        await this.resolveConflictFlow(version);
                    }
                    return version;
                }
                case "pull-new": {
                    const created = await this.run(this.ipc.sendV2("sync-pull-new-instance", { storeTarget: choice.storeTarget, instanceId: choice.instanceId }));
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
