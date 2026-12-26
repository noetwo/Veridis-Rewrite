/** Runs Program once after each host-committed Original frame and publishes the generation's latest pair. Final mutation belongs to cleanse/AI apply. */
import { getAppContext } from './appContext.js';
import { getCurrentChatIdentity } from './context.js';
import { streamingRuntimeState } from './streamingState.js';
import { renderStreamingProgram } from '../dom/streaming.js';
import { buildStreamingFrame } from '../rules/engine.js';
import { injectDiffButtons } from '../diff/view.js';
import { generationLifecycle } from './generationLifecycle.js';
import { maybeNotifyAiRewriteReadyFromStreamingText, recordAiRewriteRuntimeDebug } from '../aiRewrite/index.js';

let streamingDiffInjectTimer = null;
let streamingPendingDiffIndices = [];
let streamProcessorInstallFailureLogged = false;

export function injectDiffButtonsStreamingSafe(indices = []) {
    if (streamingRuntimeState.isStreamingGeneration) {
        indices.forEach(i => { if (!streamingPendingDiffIndices.includes(i)) streamingPendingDiffIndices.push(i); });
        if (streamingDiffInjectTimer) return;
        streamingDiffInjectTimer = setTimeout(() => {
            streamingDiffInjectTimer = null;
            const pending = [...streamingPendingDiffIndices];
            streamingPendingDiffIndices = [];
            if (pending.length > 0) injectDiffButtons(pending);
        }, 100);
    } else {
        if (indices.length > 0) injectDiffButtons(indices);
    }
}

export function resetStreamingProcessorInstallFailureState() {
    streamProcessorInstallFailureLogged = false;
}

function installStreamingProcessorProgram(finalize) {
    const processor = getAppContext().getStreamingProcessor?.();
    const session = generationLifecycle.getActive();
    if (!session || !processor || processor.__blai_streaming_program || typeof processor.onProgressStreaming !== 'function') return;
    const { generationId, chatId } = session;
    const { onProgressStreaming, finalizeIntermediaryMessage, onErrorStreaming, markUIGenStopped } = processor;
    let waitForReceipt = false;

    if (typeof finalizeIntermediaryMessage === 'function') {
        processor.finalizeIntermediaryMessage = async function(...args) {
            // Luker appends after the final frame. Wait for MESSAGE_RECEIVED to avoid a second disk row.
            const previous = waitForReceipt;
            waitForReceipt = args[2]?.deferEmit === true || args[2]?.suppressEmit === true;
            try {
                return await finalizeIntermediaryMessage.apply(this, args);
            } finally {
                waitForReceipt = previous;
            }
        };
    }
    if (typeof onErrorStreaming === 'function') {
        processor.onErrorStreaming = function(...args) {
            if (!['swipe', 'impersonate', 'continue'].includes(this.type)) {
                generationLifecycle.recordStreamingHostReceipt(generationId, this.messageId, getAppContext().chat[this.messageId]);
            }
            return onErrorStreaming.apply(this, args);
        };
    }
    if (typeof markUIGenStopped === 'function') {
        processor.markUIGenStopped = function(...args) {
            const current = generationLifecycle.getActive();
            if (!current || current === session) return markUIGenStopped.apply(this, args);
        };
    }
    processor.onProgressStreaming = async function(...args) {
        const result = await onProgressStreaming.apply(this, args);
        const [index, , final] = args;
        if (this.type === 'impersonate' || session.phase !== 'active' || getCurrentChatIdentity() !== chatId) return result;
        const bound = generationLifecycle.bindMessage(index, {
            generationId, chatId, chat: getAppContext().chat, source: 'streaming',
        });
        if (!bound.ok || typeof bound.message.mes !== 'string') return result;
        const original = bound.message.mes;
        const preview = buildStreamingFrame(original, session);
        if (!final && preview !== original) {
            renderStreamingProgram(index, preview);
            injectDiffButtonsStreamingSafe([index]);
        }
        if (final && !waitForReceipt) {
            finalize(index, 'streaming-committed-final', generationId);
            generationLifecycle.recordStreamingHostReceipt(generationId, index, bound.message);
        } else if (!final && original) {
            maybeNotifyAiRewriteReadyFromStreamingText(index, original, { generationId, chatId, hostCommitted: true });
        }
        return result;
    };
    processor.__blai_streaming_program = true;
}

export function handleStreamingToken(finalizeCommittedMessage) {
    try {
        installStreamingProcessorProgram(finalizeCommittedMessage);
    } catch (error) {
        if (!streamProcessorInstallFailureLogged) {
            streamProcessorInstallFailureLogged = true;
            recordAiRewriteRuntimeDebug('streaming-processor-install-failed', {
                reason: error?.message || String(error || 'unknown'),
            }, 'warn');
        }
    }
}
