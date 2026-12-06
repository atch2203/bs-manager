import type { ZipInstanceInfo } from "main/services/instance-sync/instance-sync.service";
import { BsmButton } from "renderer/components/shared/bsm-button.component";
import { useTranslation } from "renderer/hooks/use-translation.hook";
import { ModalComponent, ModalExitCode } from "renderer/services/modale.service";

export type ImportZipChoice = "new" | "update";

export const ImportZipModal: ModalComponent<ImportZipChoice, ZipInstanceInfo> = ({ resolver, options: { data } }) => {
    const t = useTranslation();
    const linked = data.linkedVersion;
    const linkedLabel = linked?.name ? `${linked.name} (${linked.BSVersion})` : linked?.BSVersion ?? "";
    const choose = (choice: ImportZipChoice) => resolver({ exitCode: ModalExitCode.COMPLETED, data: choice });

    return (
        <div className="max-w-md text-gray-800 dark:text-gray-200">
            <h1 className="text-3xl uppercase tracking-wide w-full text-center">{t("modals.instance-sync.import-zip.title")}</h1>
            <p className="mt-3 text-center"><span className="font-bold">{data.name}</span> <span className="opacity-70">({data.gameVersion})</span></p>
            <p className="mt-3 text-sm">{t("modals.instance-sync.import-zip.description")}</p>
            {linked && <p className="mt-2 text-sm">{t("modals.instance-sync.import-zip.update-note", { version: linkedLabel })}</p>}
            <div className="flex flex-col gap-3 mt-4">
                {linked && <BsmButton typeColor="primary" className="rounded-md text-center transition-all" withBar={false} text="modals.instance-sync.import-zip.update" onClick={() => choose("update")} />}
                <BsmButton typeColor={linked ? "secondary" : "primary"} className="rounded-md text-center transition-all" withBar={false} text="modals.instance-sync.import-zip.new" onClick={() => choose("new")} />
                <BsmButton typeColor="cancel" className="rounded-md text-center transition-all" withBar={false} text="misc.cancel" onClick={() => resolver({ exitCode: ModalExitCode.CANCELED })} />
            </div>
        </div>
    );
};
