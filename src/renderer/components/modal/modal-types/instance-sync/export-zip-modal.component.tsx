import { useState } from "react";
import type { ReplayFolder } from "main/services/instance-sync/instance-scanner";
import { BsmButton } from "renderer/components/shared/bsm-button.component";
import { useTranslation } from "renderer/hooks/use-translation.hook";
import { ModalComponent, ModalExitCode } from "renderer/services/modale.service";
import { ReplayFolderChecklist } from "./replay-folder-checklist.component";

export interface ExportZipOptions {
    replayFolders: ReplayFolder[];
    /** Pre-ticked: the instance's sync choice, if linked. */
    keepReplays: string[];
}

/** Choose what goes in a sync zip before picking where to save it. Resolves with the replay folders to include. */
export const ExportZipModal: ModalComponent<string[], ExportZipOptions> = ({ resolver, options: { data } }) => {
    const t = useTranslation();
    const [kept, setKept] = useState<string[]>(data.keepReplays);

    return (
        <div className="w-[28rem] max-w-full text-gray-800 dark:text-gray-200">
            <h1 className="text-3xl uppercase tracking-wide w-full text-center">{t("modals.instance-sync.export-zip.title")}</h1>
            <p className="mt-3 font-bold">{t("modals.instance-sync.export-zip.replays")}</p>
            <p className="text-sm opacity-70">{t("modals.instance-sync.export-zip.replays-help")}</p>
            <ReplayFolderChecklist folders={data.replayFolders} kept={kept} onChange={setKept} idPrefix="export-replays" />
            <div className="grid grid-flow-col grid-cols-2 gap-4 mt-4">
                <BsmButton typeColor="cancel" className="rounded-md text-center transition-all" withBar={false} text="misc.cancel" onClick={() => resolver({ exitCode: ModalExitCode.CANCELED })} />
                <BsmButton typeColor="primary" className="rounded-md text-center transition-all" withBar={false} text="modals.instance-sync.export-zip.continue" onClick={() => resolver({ exitCode: ModalExitCode.COMPLETED, data: kept })} />
            </div>
        </div>
    );
};
