import { BSVersion } from "shared/bs-version.interface";
import { BsmButton } from "renderer/components/shared/bsm-button.component";
import { useTranslation } from "renderer/hooks/use-translation.hook";
import { ModalComponent, ModalExitCode } from "renderer/services/modale.service";

export type PushAfterExitChoice = "push" | "later";

export const PushAfterExitModal: ModalComponent<PushAfterExitChoice, BSVersion> = ({ resolver, options: { data } }) => {
    const t = useTranslation();
    const label = data.name ? `${data.name} (${data.BSVersion})` : data.BSVersion;
    const choose = (choice: PushAfterExitChoice) => resolver({ exitCode: ModalExitCode.COMPLETED, data: choice });

    return (
        <div className="max-w-md text-gray-800 dark:text-gray-200">
            <h1 className="text-3xl uppercase tracking-wide w-full text-center">{t("modals.instance-sync.push-after-exit.title")}</h1>
            <p className="mt-3">{t("modals.instance-sync.push-after-exit.description", { version: label })}</p>
            <div className="grid grid-flow-col grid-cols-2 gap-4 mt-4">
                <BsmButton typeColor="cancel" className="rounded-md text-center transition-all" withBar={false} text="modals.instance-sync.push-after-exit.later" onClick={() => choose("later")} />
                <BsmButton typeColor="primary" className="rounded-md text-center transition-all" withBar={false} text="modals.instance-sync.push-after-exit.push" onClick={() => choose("push")} />
            </div>
        </div>
    );
};
