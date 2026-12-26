/** Owns TavernHelper host API discovery. */
import { getGlobalObject } from '../host/context.js';

export function getTavernHelperGlobalApi() {
    const root = getGlobalObject();
    if (root?.TavernHelper && typeof root.TavernHelper === 'object') return root.TavernHelper;
    try {
        const parentApi = root?.parent?.TavernHelper;
        if (parentApi && typeof parentApi === 'object') return parentApi;
    } catch {
        // Cross-window access can fail outside the SillyTavern host.
    }
    return null;
}
