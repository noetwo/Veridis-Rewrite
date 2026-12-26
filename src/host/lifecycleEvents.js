/** Owns SillyTavern generation/message/chat lifecycle routing and composition of host lifecycle side effects. Actual Program, AI, Diff, DOM, and persistence semantics remain in their subsystem owners. */
import { getAppContext } from './appContext.js';
import { streamingRuntimeState } from './streamingState.js';
import { updateBoundAvatar } from '../presets/bindings.js';
import { applyCharacterPresetBinding } from '../presets/application.js';
import {
    performGlobalChatMaintenance,
    performIncrementalCleanse,
    getMessageIndexFromEvent,
} from '../chat/cleanse.js';
import { diffRuntimeState, refreshDiffViewer, resetDiffRuntimeState } from '../diff/state.js';
import { isAssistantMessage } from '../diff/tracking.js';
import { setCurrentSwipeText } from '../chat/messageBranch.js';
import { clearMessageDiffMeta, deleteMessageDiffSwipe, isMessageDiffReverted } from '../diff/messageMeta.js';
import { queueIncrementalChatSave, saveCurrentChatNow } from '../chat/persistence.js';
import { markHostChatDirtyFromIndex } from '../integrations/tauriTavern.js';
import { getCurrentCharacterContext, getCurrentChatIdentity } from './context.js';
import { getMvuIntegrationSignal } from '../integrations/mvu.js';
import { getActiveAiRewriteBranchKeyForMessage, hasInvalidAiRewriteTarget, isLiveAiRewriteTargetMessage, markAiRewriteFinalCleanseReady, recordAiRewriteRuntimeDebug, resetAiRewriteRuntimeState } from '../aiRewrite/index.js';
import { classifyHostGenerationStart, generationLifecycle } from './generationLifecycle.js';
import { handleStreamingToken, injectDiffButtonsStreamingSafe, resetStreamingProcessorInstallFailureState } from './streaming.js';
import { initDomObserver, initPersonaProtectionObserver } from '../dom/observer.js';
import { clearPendingShujukuRewrite, markLatestMessageShujukuRewritePending } from '../shujuku/realtime.js';

const boundLifecycleSources = new WeakSet();
let personaProtectionInitialized = false;
let domObserverInitialized = false;

export function initRealtimeInterceptor() {
    generationLifecycle.configure({
        getCurrentChatId: getCurrentChatIdentity,
        getCurrentChat: () => getAppContext().chat,
        onLog: (stage, details) => recordAiRewriteRuntimeDebug(stage, details),
    });
    if (!personaProtectionInitialized) {
        initPersonaProtectionObserver();
        personaProtectionInitialized = true;
    }
    if (!domObserverInitialized) {
        initDomObserver({
            injectDiffButtons: injectDiffButtonsStreamingSafe,
        });
        domObserverInitialized = true;
    }
}


export function bindHostLifecycleEvents() {
    const { eventSource, event_types } = getAppContext();
    if (boundLifecycleSources.has(eventSource)) return;
    boundLifecycleSources.add(eventSource);
    let messageReceivedHasMvuPriority = false;
    let currentCharacter = getCurrentCharacterContext();
    const updateMessageReceivedOrder = () => {
        if (!event_types.MESSAGE_RECEIVED) return;
        const needsMvuPriority = getMvuIntegrationSignal() === 'detected';
        if (needsMvuPriority === messageReceivedHasMvuPriority) return;
        if (needsMvuPriority) eventSource.makeFirst(event_types.MESSAGE_RECEIVED, onMessageReceived);
        else eventSource.makeLast(event_types.MESSAGE_RECEIVED, onMessageReceived);
        messageReceivedHasMvuPriority = needsMvuPriority;
    };
    const projectDiffButtonFromPayload = (payload) => {
        const { chat } = getAppContext();
        const index = getMessageIndexFromEvent(payload);
        if (index < 0 || !Array.isArray(chat) || !isAssistantMessage(chat[index])) return;
        injectDiffButtonsStreamingSafe([index]);
    };

    const finalizeGenerationMessage = (messageId, source, generationId = '') => {
        const bound = generationLifecycle.bindMessage(messageId, {
            generationId, chatId: getCurrentChatIdentity(), chat: getAppContext().chat, source,
        });
        if (!bound.ok || !generationLifecycle.markFinalSource(bound.generationId, source)) return;
        streamingRuntimeState.isStreamingGeneration = false;
        const { message, session } = bound;
        if (source === 'message-received' && session.streamingFrame) session.hostSaved = true;
        if (isMessageDiffReverted(message)) return;
        clearMessageDiffMeta(message);
        refreshDiffViewer(messageId);
        const payload = { automatic: true, generationId: bound.generationId, chatId: bound.chatId, messageId, source };
        projectDiffButtonFromPayload(payload);
        if (markAiRewriteFinalCleanseReady(payload)) {
            markLatestMessageShujukuRewritePending(messageId, 'ai-finalization');
        } else {
            performIncrementalCleanse(payload, { streamingFrame: session.streamingFrame });
        }
        generationLifecycle.clearStreamingProgram(session.generationId);
    };
    const cancelAutomaticGeneration = (reason) => {
        generationLifecycle.cancelActive(reason);
        resetAiRewriteRuntimeState(reason);
    };

    if (event_types.MESSAGE_EDITED) {
        eventSource.on(event_types.MESSAGE_EDITED, (payload) => {
            const { chat } = getAppContext();
            const index = getMessageIndexFromEvent(payload);
            const msg = Number.isInteger(index) && index >= 0 && Array.isArray(chat) ? chat[index] : null;
            if (!isAssistantMessage(msg) || typeof msg.mes !== 'string') return;

            if (msg.extra && typeof msg.extra === 'object' && Object.prototype.hasOwnProperty.call(msg.extra, 'display_text')) {
                delete msg.extra.display_text;
            }
            setCurrentSwipeText(msg, msg.mes);

            const session = generationLifecycle.getActive();
            if (isLiveAiRewriteTargetMessage(msg)) cancelAutomaticGeneration('target-message-edited');
            else if (session?.messageId === index) generationLifecycle.clearStreamingProgram(session.generationId);

            refreshDiffViewer(index);
            injectDiffButtonsStreamingSafe([index]);
        });
    }

    if (event_types.GENERATION_STARTED) eventSource.on(event_types.GENERATION_STARTED, (type, options, dryRun) => {
        const generationStart = classifyHostGenerationStart(type, options, dryRun);
        const { chat } = getAppContext();
        if (!generationStart.track) return;
        updateMessageReceivedOrder();
        resetAiRewriteRuntimeState('generation-started');
        generationLifecycle.startGeneration({ chatId: getCurrentChatIdentity(), chat, mode: generationStart.mode });
        streamingRuntimeState.isStreamingGeneration = true;
        resetStreamingProcessorInstallFailureState();
    });
    if (event_types.STREAM_TOKEN_RECEIVED) {
        const onStreamTokenReceived = () => {
            // A start excluded from automatic tracking can still produce host stream tokens.
            streamingRuntimeState.isStreamingGeneration = true;
            handleStreamingToken(finalizeGenerationMessage);
        };
        if (typeof eventSource.makeFirst === 'function') eventSource.makeFirst(event_types.STREAM_TOKEN_RECEIVED, onStreamTokenReceived);
        else eventSource.on(event_types.STREAM_TOKEN_RECEIVED, onStreamTokenReceived);
    }
    if (event_types.GENERATION_ENDED) eventSource.on(event_types.GENERATION_ENDED, (postOperationChatLength) => {
        streamingRuntimeState.isStreamingGeneration = false;
        const session = generationLifecycle.getActive();
        if (session) {
            session.hostSaved = true;
            if (session.saveAfterGeneration && generationLifecycle.validate(session.generationId, {
                chatId: getCurrentChatIdentity(), chat: getAppContext().chat,
            }).ok) {
                session.saveAfterGeneration = false;
                saveCurrentChatNow();
            }
        }
        recordAiRewriteRuntimeDebug('generation-ended-observed', {
            postOperationChatLength: Number.isInteger(postOperationChatLength) ? postOperationChatLength : null,
            generationId: generationLifecycle.getActive()?.generationId || '',
        });
    });
    if (event_types.GENERATION_STOPPED) eventSource.on(event_types.GENERATION_STOPPED, () => {
        streamingRuntimeState.isStreamingGeneration = false;
        recordAiRewriteRuntimeDebug('generation-stopped-observed', {
            generationId: generationLifecycle.getActive()?.generationId || '',
        });
    });
    const onMessageReceived = (messageId, hostGenerationType) => {
        const { chat } = getAppContext();
        const messageRef = Number.isInteger(messageId) && Array.isArray(chat) ? chat[messageId] : null;
        const streamingReceipt = generationLifecycle.consumeStreamingHostReceipt(messageId, messageRef);
        const activeSession = generationLifecycle.getActive();
        recordAiRewriteRuntimeDebug('message-received-observed', {
            messageId: Number.isInteger(messageId) ? messageId : null,
            hostGenerationType: String(hostGenerationType || ''),
            generationId: activeSession?.generationId || '',
            mode: activeSession?.mode || '',
            chatLength: Array.isArray(chat) ? chat.length : null,
        });
        finalizeGenerationMessage(messageId, 'message-received', streamingReceipt?.generationId || '');
    };
    if (event_types.MESSAGE_RECEIVED) {
        eventSource.on(event_types.MESSAGE_RECEIVED, onMessageReceived);
    }
    if (event_types.MESSAGE_SWIPED) eventSource.on(event_types.MESSAGE_SWIPED, (messageId) => {
        const index = Number.isInteger(messageId) && messageId >= 0 ? messageId : -1;
        if (index < 0) return;
        const { chat } = getAppContext();
        const msg = Array.isArray(chat) ? chat[index] : null;
        const activeSession = generationLifecycle.getActive();
        const isGenerationTarget = activeSession?.messageRef === msg;
        if (isGenerationTarget || isLiveAiRewriteTargetMessage(msg)) {
            cancelAutomaticGeneration('target-message-swiped');
        } else if (activeSession) {
            recordAiRewriteRuntimeDebug('message-swipe-ignored', {
                generationId: activeSession.generationId,
                index,
                reason: activeSession.messageRef ? 'other-message-swiped' : 'generation-target-not-bound',
            });
        }

        // Swipe navigation precedes any new generation; receipt/streaming owns finalization.
        projectDiffButtonFromPayload(index);
        refreshDiffViewer(index);
    });
    if (event_types.MESSAGE_SWIPE_DELETED) eventSource.on(event_types.MESSAGE_SWIPE_DELETED, (payload) => {
        const messageId = Number.isInteger(payload?.messageId) && payload.messageId >= 0 ? payload.messageId : -1;
        const deletedSwipeIndex = Number.isInteger(payload?.swipeId) && payload.swipeId >= 0 ? payload.swipeId : -1;
        const { chat } = getAppContext();
        const msg = Number.isInteger(messageId) && messageId >= 0 && Array.isArray(chat) ? chat[messageId] : null;
        if (!msg || !Number.isInteger(deletedSwipeIndex) || deletedSwipeIndex < 0) return;

        const activeBranchKey = getActiveAiRewriteBranchKeyForMessage(msg);
        const branchMatch = /^swipe:(\d+)$/.exec(activeBranchKey);
        const activeBranchIndex = branchMatch ? Number(branchMatch[1]) : -1;
        const invalidatesActiveBranch = activeBranchIndex >= 0 && deletedSwipeIndex <= activeBranchIndex;
        if (invalidatesActiveBranch) cancelAutomaticGeneration('target-swipe-structure-changed');
        if (deleteMessageDiffSwipe(msg, deletedSwipeIndex)) {
            markHostChatDirtyFromIndex(messageId);
            queueIncrementalChatSave();
        }
        if (diffRuntimeState.currentMessage === msg) resetDiffRuntimeState();
    });
    if (event_types.MESSAGE_DELETED) eventSource.on(event_types.MESSAGE_DELETED, () => {
        const { chat } = getAppContext();
        const activeSession = generationLifecycle.getActive();
        const boundMessageRef = activeSession?.messageRef || null;
        if ((boundMessageRef && chat[activeSession.messageId] !== boundMessageRef) || hasInvalidAiRewriteTarget(chat)) {
            cancelAutomaticGeneration('target-message-structure-changed');
        }
        refreshDiffViewer();
    });
    if (event_types.CHARACTER_RENAMED) eventSource.on(event_types.CHARACTER_RENAMED, updateBoundAvatar);
    if (event_types.CHARACTER_DELETED) eventSource.on(event_types.CHARACTER_DELETED, event => {
        updateBoundAvatar(event?.character?.avatar);
    });
    if (event_types.PRESET_CHANGED) {
        eventSource.on(event_types.PRESET_CHANGED, (payload) => {
            if (payload && payload.apiId && payload.apiId !== 'openai') return;
            applyCharacterPresetBinding(true);
        });
    }
    if (event_types.CHAT_CHANGED) {
        eventSource.on(event_types.CHAT_CHANGED, () => {
            const nextCharacter = getCurrentCharacterContext();
            if (nextCharacter.key !== currentCharacter.key || nextCharacter.name !== currentCharacter.name) {
                currentCharacter = nextCharacter;
                updateMessageReceivedOrder();
            }
            generationLifecycle.cancelActive('chat-changed');
            streamingRuntimeState.isStreamingGeneration = false;
            resetAiRewriteRuntimeState('chat-changed');
            clearPendingShujukuRewrite();
            resetDiffRuntimeState();
            resetStreamingProcessorInstallFailureState();
            applyCharacterPresetBinding(true);
            performGlobalChatMaintenance();
        });
    }

    window.addEventListener('beforeunload', () => {
        generationLifecycle.cancelActive('page-unload');
        resetAiRewriteRuntimeState('page-unload');
    }, { once: true });

}
