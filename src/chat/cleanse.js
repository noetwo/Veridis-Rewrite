import { getAppContext, getCurrentChatMetadata } from '../host/appContext.js';
import { logger } from '../log.js';
import { isAssistantMessage } from '../diff/tracking.js';
import { refreshDiffViewer } from '../diff/state.js';
import { injectDiffButtons } from '../diff/view.js';
import { getMessageDiffBranchKey } from './messageBranch.js';
import { getMessageDiffMeta, isMessageDiffReverted, migrateChatDiffMetadata } from '../diff/messageMeta.js';
import { maintainDiffRetention } from '../diff/retention.js';
import { markHostChatDirtyFromIndex } from '../integrations/tauriTavern.js';
import { getCompiledRules, applyScopedReplacements } from '../rules/engine.js';
import { queueIncrementalChatSave } from './persistence.js';
import { markLatestMessageShujukuRewritePending } from '../shujuku/realtime.js';
import { recordAiRewriteDebug } from '../aiRewrite/debug.js';
import { commitMessageStages } from './commit.js';

export function getMessageIndexFromEvent(payload) {
    const direct = typeof payload === 'number'
        ? payload
        : (typeof payload === 'string' && payload.trim() !== '' ? Number(payload) : NaN);
    if (Number.isInteger(direct)) return direct;
    if (!payload || typeof payload !== 'object') return -1;
    const candidates = [payload.messageId, payload.message_id, payload.mesid, payload.index, payload.id];
    for (const value of candidates) {
        const n = Number(value);
        if (Number.isInteger(n) && n >= 0) return n;
    }
    return -1;
}

export function resolveLatestTrackableMessageIndex(payload) {
    const { chat } = getAppContext();
    if (!Array.isArray(chat)) return -1;

    const explicit = getMessageIndexFromEvent(payload);

    if (explicit >= 0 && explicit < chat.length) {
        if (isAssistantMessage(chat[explicit])) return explicit;

        for (let i = explicit + 1; i < chat.length; i++) {
            if (isAssistantMessage(chat[i])) return i;
        }
    }

    for (let i = chat.length - 1; i >= 0; i--) {
        if (isAssistantMessage(chat[i])) return i;
    }

    return -1;
}

export function performIncrementalCleanse(payload, { explicitRecleanse = false, streamingFrame = null } = {}) {
    const index = getMessageIndexFromEvent(payload);
    const msg = getAppContext().chat?.[index];
    if (!isAssistantMessage(msg) || typeof msg.mes !== 'string') return;
    const branchKey = getMessageDiffBranchKey(msg);
    const previousMeta = getMessageDiffMeta(msg, branchKey);
    const beforeText = msg.mes;
    const result = { index, messageRef: msg, beforeText, afterText: beforeText, dataChanged: false,
        messageTextChanged: false, displayedContentChanged: false };
    if (!branchKey || (!explicitRecleanse && (previousMeta || isMessageDiffReverted(msg)))) {
        refreshDiffViewer(index);
        return result;
    }
    const reuseFrame = streamingFrame?.originalText === beforeText
        && streamingFrame.processors === getCompiledRules().dataProcessors;
    const programText = reuseFrame ? streamingFrame.programText : applyScopedReplacements(beforeText);
    const saved = commitMessageStages({ index, messageRef: msg, branchKey, generationId: payload?.generationId }, {
        currentText: beforeText, originalText: beforeText, programText, previousMeta,
    }, { refresh: !explicitRecleanse });
    if (!saved.committed) return result;
    markLatestMessageShujukuRewritePending(index);
    if (saved.changed) recordAiRewriteDebug('program-commit', {
        source: explicitRecleanse ? 'manual-recleanse' : 'message-cleanse', messageId: index,
        beforeLength: beforeText.length, afterLength: programText.length,
    });
    return { ...result, afterText: msg.mes, dataChanged: saved.changed,
        messageTextChanged: beforeText !== msg.mes, displayedContentChanged: saved.displayedContentChanged };
}

export function cleanseMessageDataAtIndex(index, options) {
    return performIncrementalCleanse(index, options)?.dataChanged === true;
}

export function performGlobalChatMaintenance() {
    logger.info(`[performGlobalChatMaintenance] 当前聊天维护开始`);
    const { chat } = getAppContext();
    if (migrateChatDiffMetadata(chat, getCurrentChatMetadata())) {
        markHostChatDirtyFromIndex(0);
        queueIncrementalChatSave();
    }
    maintainDiffRetention();
    injectDiffButtons();
}
