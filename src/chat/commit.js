import { getAppContext } from '../host/appContext.js';
import { getCurrentChatIdentity } from '../host/context.js';
import { generationLifecycle } from '../host/generationLifecycle.js';
import { getMessageDiffBranchKey, commitCurrentMessageText, clearMessageDisplayText, syncCurrentSwipeExtra } from './messageBranch.js';
import { getMessageDiffMeta, writeMessageDiffAiStage, writeMessageDiffProgram } from '../diff/messageMeta.js';
import { refreshDiffViewer } from '../diff/state.js';
import { maintainDiffRetention } from '../diff/retention.js';
import { markHostChatDirtyFromIndex } from '../integrations/tauriTavern.js';
import { beginAtomicMessageDisplaySwap } from '../dom/message.js';
import { refreshMessageDisplay } from './display.js';
import { queueIncrementalChatSave, saveCurrentChatNow } from './persistence.js';

export function messageStagesEqual(left, right) {
    if (!left || !right) return left === right;
    return left.originalMes === right.originalMes
        && left.programMes === right.programMes
        && left.aiMes === right.aiMes
        && left.aiRun?.mode === right.aiRun?.mode && left.aiRun?.partial === right.aiRun?.partial
        && (left.aiSources === right.aiSources || JSON.stringify(left.aiSources) === JSON.stringify(right.aiSources))
        && left.reverted === right.reverted;
}

// The only mutation boundary for generated and manually rewritten text.
export function commitMessageStages(target, stages, { atomic = false, immediate = false, refresh = true } = {}) {
    const { index, messageRef: msg, branchKey, chatId } = target;
    const { currentText, originalText, aiText = null, programText, finalText = programText, previousMeta } = stages;
    const reject = reason => ({ committed: false, reason });
    if (chatId && getCurrentChatIdentity() !== chatId) return reject('chat-changed');
    if (!msg || getAppContext().chat?.[index] !== msg) return reject('message-ref-changed');
    if (!branchKey || getMessageDiffBranchKey(msg) !== branchKey) return reject('message-branch-changed');
    if (typeof currentText !== 'string' || currentText !== msg.mes) return reject('message-text-changed');
    if (!messageStagesEqual(getMessageDiffMeta(msg, branchKey), previousMeta)) return reject('message-stage-changed');

    const beforeDisplay = msg.extra?.display_text ?? currentText;
    const swap = atomic && currentText !== finalText ? beginAtomicMessageDisplaySwap(index) : null;
    let handedOff = false;
    try {
        const result = commitCurrentMessageText(msg, finalText, branchKey);
        if (!result.ok) return reject(result.reason);
        if (result.changed) {
            clearMessageDisplayText(msg);
            syncCurrentSwipeExtra(msg);
        }
        const metadataChanged = aiText === null
            ? writeMessageDiffProgram(msg, branchKey, originalText, programText)
            : writeMessageDiffAiStage(msg, branchKey, originalText, aiText, programText, stages.aiSources, stages.aiRun);
        const changed = result.changed || metadataChanged;
        const pruned = maintainDiffRetention(false);
        if (changed || pruned) {
            markHostChatDirtyFromIndex(index);
            const session = generationLifecycle.getSession(target.generationId);
            // On non-streaming hosts MESSAGE_RECEIVED may precede the host's own append.
            if (session && !session.hostSaved && getAppContext().event_types?.GENERATION_ENDED) session.saveAfterGeneration = true;
            else if (immediate || session?.hostSaved) saveCurrentChatNow();
            else queueIncrementalChatSave();
        }
        refreshDiffViewer(index);
        const displayedContentChanged = beforeDisplay !== (msg.extra?.display_text ?? msg.mes);
        if (refresh && (displayedContentChanged || swap)) {
            handedOff = refreshMessageDisplay(index, { atomic, atomicSwap: swap, emitRenderedEvent: 'auto' });
        }
        return { committed: true, changed, displayedContentChanged, reason: '' };
    } finally {
        if (!handedOff) swap?.release();
    }
}
