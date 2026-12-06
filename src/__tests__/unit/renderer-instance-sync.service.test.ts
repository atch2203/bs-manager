import { of, throwError } from "rxjs";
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

        expect(modals.openModal).toHaveBeenCalledWith("SyncConflictModal", expect.objectContaining({ data: version }));
    });

    it("warns once when a pull reports missing upstream items", async () => {
        const sendV2 = jest.fn(() => of({ current: 1, total: 1, data: { version, manifest: {}, missingUpstream: [{ kind: "map", id: "a" }, { kind: "model", id: "b" }] } }));
        const { service, notifications } = createService(sendV2);

        await service.pull(version);

        expect(notifications.notifyWarning).toHaveBeenCalledTimes(1);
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

        expect(modals.openModal).toHaveBeenCalledWith("SyncConflictModal", expect.objectContaining({ data: version }));
    });

    it.each(["sync-linked-content", "sync-duplicate-link", "sync-upstream-unreachable", "sync-incompatible-names", "sync-invalid-manifest"])(
        "shows a specific message for %s", async code => {
            const sendV2 = jest.fn(() => throwError(() => new CustomError("x", code)));
            const { service, notifications } = createService(sendV2);

            await service.push(version);

            const shown = [...notifications.notifyWarning.mock.calls, ...notifications.notifyError.mock.calls].map(c => c[0].title);
            expect(shown).toEqual([`notifications.instance-sync.${code}.title`]);
        });
});
