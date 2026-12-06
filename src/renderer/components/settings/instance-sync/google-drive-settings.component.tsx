import { useEffect, useState } from "react";
import type { DriveAuthStatus } from "main/services/instance-sync/google-drive-auth.service";
import { BsmButton } from "renderer/components/shared/bsm-button.component";
import { useService } from "renderer/hooks/use-service.hook";
import { useTranslation } from "renderer/hooks/use-translation.hook";
import { InstanceSyncService } from "renderer/services/instance-sync.service";

const SETUP_STEPS = [1, 2, 3, 4, 5];

/** Settings page section: the user's own Google OAuth client, and Google sign-in for Drive sync. */
export function GoogleDriveSettings() {
    const t = useTranslation();
    const instanceSync = useService(InstanceSyncService);
    const [status, setStatus] = useState<DriveAuthStatus | null>(null);
    const [clientId, setClientId] = useState("");
    const [clientSecret, setClientSecret] = useState("");
    const [busy, setBusy] = useState(false);
    const [signingIn, setSigningIn] = useState(false);

    useEffect(() => {
        instanceSync.driveStatus().then(s => {
            setStatus(s);
            setClientId(s.usingBuiltInClient ? "" : s.clientId ?? "");
        }).catch(() => undefined);
    }, []);

    const act = async (fn: () => Promise<DriveAuthStatus | null>) => {
        setBusy(true);
        try {
            const next = await fn();
            if (next) { setStatus(next); }
        } finally {
            setBusy(false);
        }
    };

    const inputClass = "w-full rounded-md bg-light-main-color-1 dark:bg-main-color-1 px-2 py-1 text-sm";

    return (
        <div className="flex flex-col gap-2 text-gray-800 dark:text-gray-200">
            <details className="text-sm">
                <summary className="cursor-pointer">{t("pages.settings.instance-sync-drive.setup-title")}</summary>
                <ol className="ml-5 mt-1 list-decimal">
                    {SETUP_STEPS.map(i => <li key={i}>{t(`pages.settings.instance-sync-drive.setup-steps.${i}`)}</li>)}
                </ol>
            </details>

            {status?.usingBuiltInClient && <p className="text-sm">{t("pages.settings.instance-sync-drive.using-built-in")}</p>}
            <label htmlFor="drive-client-id" className="text-sm font-bold">{t("pages.settings.instance-sync-drive.client-id")}</label>
            <input id="drive-client-id" className={inputClass} value={clientId} onChange={e => setClientId(e.target.value)} placeholder="1234-abc.apps.googleusercontent.com" />
            <label htmlFor="drive-client-secret" className="text-sm font-bold">{t("pages.settings.instance-sync-drive.client-secret")}</label>
            <input id="drive-client-secret" type="password" className={inputClass} value={clientSecret} onChange={e => setClientSecret(e.target.value)} placeholder={status?.configured ? "••••••••" : ""} />
            {!!status?.clientId && !!clientId.trim() && clientId.trim() !== status.clientId && (
                <p className="text-sm text-yellow-600 dark:text-yellow-400">{t("pages.settings.instance-sync-drive.client-change-warning")}</p>
            )}
            <div className="flex gap-2">
                <BsmButton typeColor="secondary" className="rounded-md px-3 py-1" withBar={false} disabled={busy || !clientId.trim() || !clientSecret.trim()} text="pages.settings.instance-sync-drive.save-client" onClick={() => act(() => instanceSync.driveSetClient(clientId, clientSecret))} />
                {status?.configured && !status.usingBuiltInClient && (
                    <BsmButton typeColor="cancel" className="rounded-md px-3 py-1" withBar={false} disabled={busy} text="pages.settings.instance-sync-drive.use-built-in" onClick={async () => { await act(() => instanceSync.driveSetClient("", "")); setClientId(""); setClientSecret(""); }} />
                )}
            </div>

            <p className="text-sm mt-2">
                {status?.signedIn
                    ? t("pages.settings.instance-sync-drive.signed-in-as", { email: status.email ?? "" })
                    : t("pages.settings.instance-sync-drive.signed-out")}
            </p>
            {status?.insecureStorage && <p className="text-sm text-yellow-600 dark:text-yellow-400">{t("pages.settings.instance-sync-drive.insecure-storage")}</p>}
            <div className="flex gap-2">
                {!status?.signedIn && (
                    <BsmButton typeColor="primary" className="rounded-md px-3 py-1" withBar={false} disabled={busy || !status?.configured} text="pages.settings.instance-sync-drive.sign-in" onClick={async () => {
                        setSigningIn(true);
                        await act(() => instanceSync.driveSignIn());
                        setSigningIn(false);
                    }} />
                )}
                {signingIn && <BsmButton typeColor="cancel" className="rounded-md px-3 py-1" withBar={false} text="pages.settings.instance-sync-drive.cancel-sign-in" onClick={() => instanceSync.driveCancelSignIn()} />}
                {status?.signedIn && <BsmButton typeColor="cancel" className="rounded-md px-3 py-1" withBar={false} disabled={busy} text="pages.settings.instance-sync-drive.sign-out" onClick={() => act(() => instanceSync.driveSignOut())} />}
            </div>
        </div>
    );
}
