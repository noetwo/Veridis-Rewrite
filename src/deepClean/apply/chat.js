// Owns Character Chat Branch persistence and synchronization of the currently open branch. Shujuku protocol transformation remains delegated to the existing Shujuku modules.

import { clearMessageDisplayText } from '../../chat/messageBranch.js';
import { refreshMessageDisplay } from '../../chat/display.js';
import { getSillyTavernContextSnapshot } from '../../host/context.js';
import { applyCurrentShujukuV2CellChanges } from '../../shujuku/deepClean/replay.js';
import { prepareLateShujukuV1Migration } from '../../shujuku/deepClean/v1.js';
import { cloneJson, isRecord, postJson } from './io.js';

export function currentOpenCharacterBranch(context) {
    const groupId = context?.groupId;
    if (groupId !== null && groupId !== undefined && String(groupId) !== '') return null;
    if (!Array.isArray(context?.characters)) {
        throw new Error('Deep Clean current Character Chat context is unavailable');
    }
    const hasCharacter = context?.characterId !== null
        && context?.characterId !== undefined
        && String(context.characterId) !== '';
    const hasChat = context?.chatId !== null
        && context?.chatId !== undefined
        && String(context.chatId) !== '';
    if (!hasCharacter && !hasChat) return null;
    if (!hasCharacter || !hasChat) {
        throw new Error('Deep Clean current Character Chat identity is incomplete');
    }
    const characterIndex = Number(context.characterId);
    const character = Number.isInteger(characterIndex) ? context.characters[characterIndex] : null;
    if (!isRecord(character) || typeof character.avatar !== 'string' || !character.avatar) {
        throw new Error('Deep Clean current Character Chat avatar is unavailable');
    }
    return { characterKey: character.avatar, chatId: String(context.chatId) };
}

function currentBranchSnapshot(context, characterKey, chatId) {
    const current = currentOpenCharacterBranch(context);
    if (!current || current.characterKey !== characterKey || current.chatId !== chatId) return null;
    if (!Array.isArray(context.chat) || !isRecord(context.chatMetadata)) {
        throw new Error(`Deep Clean current Chat live owner is invalid: ${characterKey}/${chatId}`);
    }
    return [
        {
            chat_metadata: cloneJson(context.chatMetadata),
            user_name: 'unused',
            character_name: 'unused',
        },
        ...cloneJson(context.chat),
    ];
}

function syncCurrentBranchLiveShujukuChanges(characterKey, chatId, branch, shujukuMessageIndexes, options = {}) {
    const context = getSillyTavernContextSnapshot();
    const current = currentOpenCharacterBranch(context);
    if (!current || current.characterKey !== characterKey || current.chatId !== chatId) return;
    if (!Array.isArray(context.chat)) {
        throw new Error(`Deep Clean current Chat live owner is invalid after save: ${characterKey}/${chatId}`);
    }
    for (const persistedIndex of shujukuMessageIndexes) {
        const liveMessage = context.chat[persistedIndex - 1];
        const savedMessage = branch[persistedIndex];
        if (!Number.isInteger(persistedIndex) || !isRecord(liveMessage) || !isRecord(savedMessage)) {
            throw new Error(`Deep Clean current Chat live Shujuku Message is unavailable after save: ${characterKey}/${chatId}/${persistedIndex}`);
        }
        if (Object.prototype.hasOwnProperty.call(savedMessage, 'TavernDB_ACU_IsolatedData')) {
            liveMessage.TavernDB_ACU_IsolatedData = cloneJson(savedMessage.TavernDB_ACU_IsolatedData);
        } else if (options.includeV1Cleanup === true) {
            delete liveMessage.TavernDB_ACU_IsolatedData;
        }
        if (Object.prototype.hasOwnProperty.call(savedMessage, 'TavernDB_ACU_Identity')
            && savedMessage.TavernDB_ACU_Identity !== undefined) {
            liveMessage.TavernDB_ACU_Identity = cloneJson(savedMessage.TavernDB_ACU_Identity);
        } else {
            delete liveMessage.TavernDB_ACU_Identity;
        }
        if (options.includeV1Cleanup !== true) continue;
        for (const field of [
            'TavernDB_ACU_IndependentData',
            'TavernDB_ACU_Data',
            'TavernDB_ACU_SummaryData',
            'TavernDB_ACU_ModifiedKeys',
            'TavernDB_ACU_UpdateGroupKeys',
        ]) {
            if (Object.prototype.hasOwnProperty.call(savedMessage, field) && savedMessage[field] !== undefined) {
                liveMessage[field] = cloneJson(savedMessage[field]);
            }
            else delete liveMessage[field];
        }
    }
}

function swipeText(swipe) {
    return typeof swipe === 'string' ? swipe : (typeof swipe?.mes === 'string' ? swipe.mes : null);
}

// The same content change is applied to the save payload and the matching live slot.
function writeText(message, swipeIndex, text) {
    if (Number.isInteger(swipeIndex)) {
        const swipe = message.swipes[swipeIndex];
        if (typeof swipe === 'string') message.swipes[swipeIndex] = text;
        else {
            swipe.mes = text;
            clearMessageDisplayText(swipe);
        }
        const info = message.swipe_info?.[swipeIndex];
        if (info) clearMessageDisplayText(info);
        if (message.swipe_id !== swipeIndex) return;
    }
    message.mes = text;
    clearMessageDisplayText(message);
}

function syncCurrentBranchLiveChanges(characterKey, chatId, branch, ordinaryChanges, shujukuMessageIndexes, liveMessages) {
    const context = getSillyTavernContextSnapshot();
    const current = currentOpenCharacterBranch(context);
    if (!current || current.characterKey !== characterKey || current.chatId !== chatId) return;
    if (!Array.isArray(context.chat)) {
        throw new Error(`Deep Clean current Chat live owner is invalid after save: ${characterKey}/${chatId}`);
    }
    const actions = [];
    const refresh = new Set();
    let skipped = 0;
    for (const change of ordinaryChanges) {
        const persistedIndex = change.locator.messageIndex;
        const liveMessage = context.chat[persistedIndex - 1];
        const savedMessage = branch[persistedIndex];
        // Newly opened chats have no earlier object reference; their position and target text are checked instead.
        const sameMessage = isRecord(liveMessage)
            && (!liveMessages || liveMessage === liveMessages[persistedIndex - 1]);
        if (!Number.isInteger(persistedIndex) || !sameMessage || !isRecord(savedMessage)) {
            skipped += 1;
            continue;
        }
        if (Number.isInteger(change.locator.swipeIndex)) {
            const swipeIndex = change.locator.swipeIndex;
            const liveSwipe = liveMessage.swipes?.[swipeIndex];
            const liveText = swipeText(liveSwipe);
            const savedText = swipeText(savedMessage.swipes?.[swipeIndex]);
            if ((liveText !== change.originalText && liveText !== change.reviewedText)
                || savedText === null
                || (swipeIndex === liveMessage.swipe_id
                    && liveMessage.mes !== change.originalText && liveMessage.mes !== change.reviewedText)) {
                skipped += 1;
                continue;
            }
            actions.push(() => writeText(liveMessage, swipeIndex, savedText));
            if (swipeIndex === liveMessage.swipe_id) refresh.add(persistedIndex - 1);
        } else if (liveMessage.mes === change.originalText || liveMessage.mes === change.reviewedText) {
            actions.push(() => writeText(liveMessage, null, savedMessage.mes));
            refresh.add(persistedIndex - 1);
        } else {
            skipped += 1;
        }
    }
    actions.forEach((apply) => apply());
    syncCurrentBranchLiveShujukuChanges(characterKey, chatId, branch, shujukuMessageIndexes);
    if (typeof context.updateMessageBlock === 'function') {
        for (const index of refresh) refreshMessageDisplay(index);
    }
    if (skipped > 0) {
        throw new Error(`聊天已保存，但有 ${skipped} 项消息在保存期间被编辑、移动或删除，已跳过内存同步以保留当前内容。`);
    }
}

function validateChatHeader(branch, characterKey, chatId) {
    if (!Array.isArray(branch) || !isRecord(branch[0]) || !isRecord(branch[0].chat_metadata)) {
        throw new Error(`Deep Clean Chat Branch header is invalid: ${characterKey}/${chatId}`);
    }
}

function prepareOrdinaryChatChanges(branch, changes) {
    const actions = [];
    for (const change of changes) {
        const locator = change.locator;
        const index = locator.messageIndex;
        const message = Number.isInteger(index) ? branch[index] : null;
        if (!isRecord(message) || message.is_system === true) {
            throw new Error(`Deep Clean Chat message locator is invalid: ${locator.characterKey}/${locator.chatId}/${index}`);
        }
        if (change.kind === 'user-message') {
            if (message.is_user !== true || message.mes !== change.originalText) {
                throw new Error(`Deep Clean User Message changed after Freeze: ${locator.characterKey}/${locator.chatId}/${index}`);
            }
            actions.push(() => writeText(message, null, change.reviewedText));
            continue;
        }
        if (change.kind !== 'assistant-swipe' || message.is_user !== false) {
            throw new Error(`Deep Clean Assistant Swipe locator is invalid: ${locator.characterKey}/${locator.chatId}/${index}`);
        }
        if (Number.isInteger(locator.swipeIndex)) {
            if (!Array.isArray(message.swipes)
                || swipeText(message.swipes[locator.swipeIndex]) !== change.originalText
                || (message.swipe_id === locator.swipeIndex && message.mes !== change.originalText)) {
                throw new Error(`Deep Clean Assistant Swipe changed after Freeze: ${locator.characterKey}/${locator.chatId}/${index}/${locator.swipeIndex}`);
            }
            actions.push(() => writeText(message, locator.swipeIndex, change.reviewedText));
            continue;
        }
        if (locator.branch !== 'main' || message.swipes !== undefined || message.mes !== change.originalText) {
            throw new Error(`Deep Clean Assistant main branch changed after Freeze: ${locator.characterKey}/${locator.chatId}/${index}`);
        }
        actions.push(() => writeText(message, null, change.reviewedText));
    }
    actions.forEach((apply) => apply());
}

export async function applyBranchUnit(fetchImpl, context, characterKey, chatId, changes) {
    const target = { avatar_url: characterKey, file_name: chatId };
    const id = characterKey + '/' + chatId;
    const read = () => postJson(fetchImpl, context, '/api/chats/get', target, 'Deep Clean Chat read failed for ' + id);
    const save = async branch => {
        const expected = branch[0].chat_metadata.integrity;
        const result = await postJson(fetchImpl, context, '/api/chats/save',
            { ...target, chat: branch, force: false }, 'Deep Clean Chat save failed for ' + id);
        if (result?.ok !== true) throw new Error('Deep Clean Chat save was not confirmed: ' + id);
        if (typeof result.integrity !== 'string' || !result.integrity) return;
        const live = getSillyTavernContextSnapshot();
        const current = currentOpenCharacterBranch(live);
        if (current?.characterKey !== characterKey || current.chatId !== chatId) return;
        const metadata = live.chatMetadata;
        if (!metadata || (metadata.integrity !== expected && metadata.integrity !== result.integrity)) {
            throw new Error('聊天版本在保存期间发生变化，请重新读取后再继续。');
        }
        metadata.integrity = result.integrity;
    };

    const initial = getSillyTavernContextSnapshot();
    let branch = currentBranchSnapshot(initial, characterKey, chatId);
    const liveMessages = branch ? [...initial.chat] : null;
    branch ??= await read();
    validateChatHeader(branch, characterKey, chatId);
    const ordinary = changes.filter(change => change.kind !== 'shujuku-cell');
    const cells = changes.filter(change => change.kind === 'shujuku-cell');
    const legacy = cells.filter(change => change.storageProtocol === 'v1');
    if (legacy.length) {
        // Verify every ordinary change before the irreversible V1 migration step.
        const validation = cloneJson(branch);
        prepareOrdinaryChatChanges(validation, ordinary);
        await applyCurrentShujukuV2CellChanges(validation, cells.filter(change => change.storageProtocol !== 'v1'));
        const migration = await prepareLateShujukuV1Migration(branch, legacy, { chatId, context });
        await save(branch);
        syncCurrentBranchLiveShujukuChanges(characterKey, chatId, branch, migration.changedMessageIndexes, { includeV1Cleanup: true });
        branch = await read();
        validateChatHeader(branch, characterKey, chatId);
    }
    prepareOrdinaryChatChanges(branch, ordinary);
    const changedIndexes = await applyCurrentShujukuV2CellChanges(branch, cells);
    await save(branch);
    syncCurrentBranchLiveChanges(characterKey, chatId, branch, ordinary, changedIndexes, liveMessages);
}
