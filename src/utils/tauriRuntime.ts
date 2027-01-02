/** True when running inside the Tauri desktop shell. False during SSR. */
import { hasWindow } from '@/utils/dom';

const IPC_FETCH_RETRY_FLAG = '__dragonfruitIpcFetchRetryInstalled';

/**
 * Tauri's generated IPC client uses the WebView's custom protocol via
 * `fetch(http://ipc.localhost/<cmd>)`. If a single fetch rejects (for example a
 * transient reset while a startup native call is being serviced), Tauri sets a
 * page-lifetime flag and permanently falls back to the JSON postMessage
 * transport — which serialises every binary payload (model meshes, support
 * soups and sync RPC frames) as an array of numbers. Retrying a rejected IPC
 * fetch once keeps the fast protocol alive for the rest of the session.
 */
export function installTauriIpcFetchRetry(): void {
    if (!hasWindow()) return;
    const host = window as typeof window & { [IPC_FETCH_RETRY_FLAG]?: boolean };
    if (host[IPC_FETCH_RETRY_FLAG] || typeof window.fetch !== 'function') return;
    host[IPC_FETCH_RETRY_FLAG] = true;
    const originalFetch = window.fetch.bind(window);
    const isIpcUrl = (input: RequestInfo | URL): boolean => {
        const url = typeof input === 'string'
            ? input
            : input instanceof URL
                ? input.href
                : input.url;
        return url.includes('ipc.localhost') || url.startsWith('ipc://');
    };
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        try {
            return await originalFetch(input, init);
        } catch (error) {
            if (!isIpcUrl(input)) throw error;
            // Let the main thread finish servicing the command that raced us.
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            return originalFetch(input, init);
        }
    };
}

installTauriIpcFetchRetry();

export function isTauriRuntime(): boolean {
    if (!hasWindow()) return false;
    return '__TAURI_INTERNALS__' in window;
}
