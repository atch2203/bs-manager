import http from "http";
import { AddressInfo } from "net";

const PAGE = `<!doctype html><meta charset="utf-8"><title>BS Manager</title>
<body style="font-family:sans-serif;text-align:center;margin-top:4em">
<h2>BS Manager</h2><p>Google sign-in finished. You can close this tab and go back to BS Manager.</p></body>`;

/** One-shot HTTP listener on 127.0.0.1 (random port) for the OAuth redirect of an installed app. */
export async function startOAuthLoopback(): Promise<{
    redirectUri: string;
    waitForCallback(timeoutMs: number): Promise<{ code?: string; state?: string; error?: string }>;
    close(): void;
    cancel(): void;
}> {
    let deliver: (result: { code?: string; state?: string; error?: string }) => void;
    let abort: (e: Error) => void;
    const result = new Promise<{ code?: string; state?: string; error?: string }>((resolve, reject) => { deliver = resolve; abort = reject; });
    result.catch(() => undefined);

    const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const code = url.searchParams.get("code") ?? undefined;
        const error = url.searchParams.get("error") ?? undefined;
        if (url.pathname !== "/" || (!code && !error)) {
            res.writeHead(404).end();
            return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(PAGE);
        deliver({ code, state: url.searchParams.get("state") ?? undefined, error });
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;

    return {
        redirectUri: `http://127.0.0.1:${port}`,
        waitForCallback: timeoutMs => new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Google sign-in timed out")), timeoutMs);
            result.then(r => { clearTimeout(timer); resolve(r); }, e => { clearTimeout(timer); reject(e); });
        }),
        close: () => { server.close(); server.closeAllConnections?.(); },
        cancel: () => abort(new Error("Google sign-in cancelled")),
    };
}
