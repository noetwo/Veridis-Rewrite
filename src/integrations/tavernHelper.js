/** Owns TavernHelper host API discovery. */
import { getGlobalObject } from '../host/context.js';

export function getTavernHelperGlobalApi(method) {
    const supports = api => api && (!method || typeof api[method] === 'function');
    const root = getGlobalObject();
    if (supports(root?.TavernHelper)) return root.TavernHelper;
    try {
        const parentApi = root?.parent?.TavernHelper;
        if (supports(parentApi)) return parentApi;
    } catch {
        // Cross-window access can fail outside the SillyTavern host.
    }
    return null;
}
