// Owns Character Chat Branch persistence and synchronization of the currently open branch. Shujuku protocol transformation remains delegated to the existing Shujuku modules.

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

function syncCurrentBranchLiveChanges(characterKey, chatId, branch, ordinaryChanges, shujukuMessageIndexes, liveMessages) {
    const context = getSillyTavernContextSnapshot();
    const current = currentOpenCharacterBranch(context);
    if (!current || current.characterKey !== characterKey || current.chatId !== chatId) return;
    if (!Array.isArray(context.chat)) {
        throw new Error(`Deep Clean current Chat live owner is invalid after save: ${characterKey}/${chatId}`);
    }
    const actions = [];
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
            actions.push(() => {
                if (typeof liveSwipe === 'string') liveMessage.swipes[swipeIndex] = savedText;
                else liveSwipe.mes = savedText;
                if (swipeIndex === liveMessage.swipe_id) liveMessage.mes = savedText;
            });
        } else if (liveMessage.mes === change.originalText || liveMessage.mes === change.reviewedText) {
            actions.push(() => { liveMessage.mes = savedMessage.mes; });
        } else {
            skipped += 1;
        }
    }
    actions.forEach((apply) => apply());
    syncCurrentBranchLiveShujukuChanges(characterKey, chatId, branch, shujukuMessageIndexes);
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
            actions.push(() => { message.mes = change.reviewedText; });
            continue;
        }
        if (change.kind !== 'assistant-swipe' || message.is_user !== false) {
            throw new Error(`Deep Clean Assistant Swipe locator is invalid: ${locator.characterKey}/${locator.chatId}/${index}`);
        }
        if (Number.isInteger(locator.swipeIndex)) {
            if (!Array.isArray(message.swipes)
                || swipeText(message.swipes[locator.swipeIndex]) !== change.originalText) {
                throw new Error(`Deep Clean Assistant Swipe changed after Freeze: ${locator.characterKey}/${locator.chatId}/${index}/${locator.swipeIndex}`);
            }
            actions.push(() => {
                const swipe = message.swipes[locator.swipeIndex];
                if (typeof swipe === 'string') message.swipes[locator.swipeIndex] = change.reviewedText;
                else swipe.mes = change.reviewedText;
                if (message.swipe_id === locator.swipeIndex) message.mes = change.reviewedText;
            });
            continue;
        }
        if (locator.branch !== 'main' || message.swipes !== undefined || message.mes !== change.originalText) {
            throw new Error(`Deep Clean Assistant main branch changed after Freeze: ${locator.characterKey}/${locator.chatId}/${index}`);
        }
        actions.push(() => { message.mes = change.reviewedText; });
    }
    actions.forEach((apply) => apply());
}

export async function applyBranchUnit(fetchImpl, context, characterKey, chatId, changes) {
    const initialContext = getSillyTavernContextSnapshot();
    const liveBranch = currentBranchSnapshot(initialContext, characterKey, chatId);
    const liveMessages = liveBranch ? [...initialContext.chat] : null;
    const branch = liveBranch || await postJson(
        fetchImpl,
        context,
        '/api/chats/get',
        { avatar_url: characterKey, file_name: chatId },
        `Deep Clean Chat Branch read failed for ${characterKey}/${chatId}`,
    );
    validateChatHeader(branch, characterKey, chatId);
    const ordinary = changes.filter((change) => change.kind !== 'shujuku-cell');
    const shujuku = changes.filter((change) => change.kind === 'shujuku-cell');
    const v1Shujuku = shujuku.filter((change) => change.storageProtocol === 'v1');
    if (v1Shujuku.length > 0) {
        const validationBranch = cloneJson(branch);
        prepareOrdinaryChatChanges(validationBranch, ordinary);
        await applyCurrentShujukuV2CellChanges(
            validationBranch,
            shujuku.filter((change) => change.storageProtocol !== 'v1'),
        );

        const migrationBranch = cloneJson(branch);
        const migration = await prepareLateShujukuV1Migration(migrationBranch, v1Shujuku, {
            chatId,
            context,
        });
        const migrationResult = await postJson(
            fetchImpl,
            context,
            '/api/chats/save',
            { avatar_url: characterKey, file_name: chatId, chat: migrationBranch, force: false },
            `Deep Clean Shujuku V1 migration save failed for ${characterKey}/${chatId}`,
        );
        if (migrationResult?.ok !== true) {
            throw new Error(`Deep Clean Shujuku V1 migration save was not confirmed: ${characterKey}/${chatId}`);
        }
        syncCurrentBranchLiveShujukuChanges(
            characterKey,
            chatId,
            migrationBranch,
            migration.changedMessageIndexes,
            { includeV1Cleanup: true },
        );

        const migratedBranch = await postJson(
            fetchImpl,
            context,
            '/api/chats/get',
            { avatar_url: characterKey, file_name: chatId },
            `Deep Clean migrated Chat Branch reload failed for ${characterKey}/${chatId}`,
        );
        validateChatHeader(migratedBranch, characterKey, chatId);
        prepareOrdinaryChatChanges(migratedBranch, ordinary);
        const shujukuMessageIndexes = await applyCurrentShujukuV2CellChanges(migratedBranch, shujuku);
        const mutationResult = await postJson(
            fetchImpl,
            context,
            '/api/chats/save',
            { avatar_url: characterKey, file_name: chatId, chat: migratedBranch, force: false },
            `Deep Clean Chat Branch save failed for ${characterKey}/${chatId}`,
        );
        if (mutationResult?.ok !== true) {
            throw new Error(`Deep Clean Chat Branch save was not confirmed: ${characterKey}/${chatId}`);
        }
        syncCurrentBranchLiveChanges(characterKey, chatId, migratedBranch, ordinary, shujukuMessageIndexes, liveMessages);
        return;
    }
    prepareOrdinaryChatChanges(branch, ordinary);
    const shujukuMessageIndexes = await applyCurrentShujukuV2CellChanges(branch, shujuku);
    const result = await postJson(
        fetchImpl,
        context,
        '/api/chats/save',
        { avatar_url: characterKey, file_name: chatId, chat: branch, force: false },
        `Deep Clean Chat Branch save failed for ${characterKey}/${chatId}`,
    );
    if (result?.ok !== true) throw new Error(`Deep Clean Chat Branch save was not confirmed: ${characterKey}/${chatId}`);
    syncCurrentBranchLiveChanges(characterKey, chatId, branch, ordinary, shujukuMessageIndexes, liveMessages);
}
