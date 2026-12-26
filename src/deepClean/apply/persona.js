// Owns Persona-description persistence through SillyTavern settings and post-save live Persona synchronization.

import { getDeepCleanHostOwnershipSnapshot, getSillyTavernContextSnapshot } from '../../host/context.js';
import { cloneJson, isRecord, postJson } from './io.js';

export async function applyPersonaUnit(fetchImpl, context, changes) {
    const response = await postJson(
        fetchImpl,
        context,
        '/api/settings/get',
        {},
        'Deep Clean Persona settings read failed',
    );
    if (typeof response?.settings !== 'string') throw new Error('Deep Clean Persona settings response has no settings JSON');
    let settings;
    try {
        settings = JSON.parse(response.settings);
    } catch {
        throw new Error('Deep Clean Persona settings JSON is invalid');
    }
    const powerUser = settings?.power_user;
    const descriptions = powerUser?.persona_descriptions;
    if (!isRecord(settings) || !isRecord(powerUser) || !isRecord(descriptions)) {
        throw new Error('Deep Clean Persona settings owner is invalid');
    }
    const livePowerUser = getSillyTavernContextSnapshot()?.powerUserSettings;
    if (!isRecord(livePowerUser) || !isRecord(livePowerUser.persona_descriptions)) {
        throw new Error('Deep Clean live Persona owner is unavailable');
    }

    const operations = [];
    const update = (path, previous, value) => {
        if (previous !== undefined) operations.push({ op: 'test', path, value: previous });
        operations.push({ op: 'replace', path, value });
    };
    if (typeof settings.user_avatar === 'string') operations.push({ op: 'test', path: '/user_avatar', value: settings.user_avatar });
    for (const { locator, originalText, reviewedText } of changes) {
        const key = locator.personaKey;
        const descriptor = descriptions[key];
        const live = livePowerUser.persona_descriptions[key];
        if (!isRecord(descriptor) || descriptor.description !== originalText
            || (live && live.description !== originalText)) {
            throw new Error('人设在扫描后已变化，请重新扫描。');
        }
        const pointer = key.replaceAll('~', '~0').replaceAll('/', '~1');
        update('/power_user/persona_descriptions/' + pointer + '/description', originalText, reviewedText);
        descriptor.description = reviewedText;
        if (settings.user_avatar === key) {
            update('/power_user/persona_description', powerUser.persona_description, reviewedText);
            powerUser.persona_description = reviewedText;
        }
    }

    // Luker supports atomic JSON Patch tests. Other hosts keep their settings-save contract.
    const patch = typeof context.renderLukerTabs === 'function';
    const saved = await postJson(fetchImpl, context, patch ? '/api/settings/patch' : '/api/settings/save',
        patch ? { operations } : settings, 'Deep Clean Persona settings save failed');
    if (saved?.result !== 'ok') throw new Error('Deep Clean Persona settings save was not confirmed');

    const current = getDeepCleanHostOwnershipSnapshot().currentPersonaIdentity;
    const owner = getSillyTavernContextSnapshot().powerUserSettings;
    if (owner !== livePowerUser) throw new Error('保存期间人设设置已重新加载，请检查当前人设。');
    for (const { locator, originalText, reviewedText } of changes) {
        const key = locator.personaKey;
        const live = owner.persona_descriptions[key];
        if (live && live.description !== originalText && live.description !== reviewedText) {
            throw new Error('人设已保存，保留了保存期间的新编辑。');
        }
        if (live) live.description = reviewedText;
        else owner.persona_descriptions[key] = cloneJson(descriptions[key]);
        if (current === key && owner.persona_description === originalText) owner.persona_description = reviewedText;
    }
}
