import { BSVersion } from "shared/bs-version.interface";
import { BsmButton } from "renderer/components/shared/bsm-button.component";
import { useTranslation } from "renderer/hooks/use-translation.hook";
import { ModalComponent, ModalExitCode } from "renderer/services/modale.service";

export type SyncConflictChoice = "local" | "remote";

export const SyncConflictModal: ModalComponent<SyncConflictChoice, BSVersion> = ({ resolver, options: { data } }) => {
    const t = useTranslation();
    const label = data.name ? `${data.name} (${data.BSVersion})` : data.BSVersion;

    const choose = (choice: SyncConflictChoice) => resolver({ exitCode: ModalExitCode.COMPLETED, data: choice });

    return (
        <div className="max-w-md text-gray-800 dark:text-gray-200">
            <h1 className="text-3xl uppercase tracking-wide w-full text-center">{t("modals.instance-sync.conflict.title")}</h1>
            <p className="mt-3">{t("modals.instance-sync.conflict.description", { version: label })}</p>
            <p className="mt-2 text-sm opacity-80">{t("modals.instance-sync.conflict.backup-note")}</p>
            <div className="grid grid-flow-col grid-cols-2 gap-4 mt-4">
                <BsmButton typeColor="secondary" className="rounded-md text-center transition-all" withBar={false} text="modals.instance-sync.conflict.keep-local" onClick={() => choose("local")} />
                <BsmButton typeColor="primary" className="rounded-md text-center transition-all" withBar={false} text="modals.instance-sync.conflict.keep-remote" onClick={() => choose("remote")} />
            </div>
            <BsmButton typeColor="cancel" className="mt-3 w-full rounded-md text-center transition-all" withBar={false} text="misc.cancel" onClick={() => resolver({ exitCode: ModalExitCode.CANCELED })} />
        </div>
    );
};
