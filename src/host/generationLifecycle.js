import { isAssistantMessage } from '../diff/tracking.js';

export function classifyHostGenerationStart(type, options, dryRun) {
    const mode = typeof type === 'string' && type ? type : 'generation';
    if (dryRun === true) return { track: false, mode, reason: 'dry-run' };

    const isBackground = mode === 'quiet'
        || (typeof options?.quiet_prompt === 'string'
            && options.quiet_prompt.length > 0
            && options.quietToLoud !== true);
    if (isBackground) return { track: false, mode, reason: 'background-generation' };

    return { track: true, mode, reason: '' };
}

// A generation owns its bound message, preview choices and result awaiting the final text.
let sequence = 0;
let active = null;
let receipts = new WeakMap();

export const generationLifecycle = {
    configure(options) {
        Object.assign(this, options);
    },
    getActive: () => active,
    getSession: id => active?.generationId === id ? active : null,

    startGeneration({ chatId, chat, mode }) {
        this.cancelActive('superseded-by-new-generation');
        active = {
            generationId: 'generation-' + ++sequence, chatId, chatRef: chat, mode,
            messageId: null, messageRef: null, phase: 'active', finalSource: '',
            hostSaved: false, saveAfterGeneration: false,
            streamingChoices: new Map(), streamingFrame: null, xmlScan: null,
            requestState: 'idle', contentIdentity: null, pendingResult: null, timer: null,
        };
        this.onLog?.('generation-created', { generationId: active.generationId, chatId, mode });
        return active;
    },

    bindMessage(messageId, { generationId, chatId, chat, source } = {}) {
        const session = generationId ? this.getSession(generationId) : active;
        if (!session) return { ok: false, reason: 'no-active-generation' };
        if (!chatId || chatId !== session.chatId) return { ok: false, reason: 'chat-changed' };
        if (!Array.isArray(chat) || chat !== session.chatRef) return { ok: false, reason: 'chat-reference-changed' };
        if (!Number.isInteger(messageId) || messageId < 0 || messageId >= chat.length) return { ok: false, reason: 'invalid-message-id' };
        if (session.messageRef && session.messageId !== messageId) return { ok: false, reason: 'generation-message-mismatch' };
        const message = chat[messageId];
        if (!isAssistantMessage(message)) return { ok: false, reason: 'message-not-assistant' };
        if (session.messageRef && session.messageRef !== message) return { ok: false, reason: 'message-reference-changed' };
        if (!session.messageRef) {
            session.messageId = messageId;
            session.messageRef = message;
            this.onLog?.('message-bound', { generationId: session.generationId, messageId, source });
        }
        return { ok: true, session, message, messageIndex: messageId, generationId: session.generationId, chatId };
    },

    validate(generationId, options = {}) {
        const session = this.getSession(generationId);
        if (!session) return { ok: false, reason: 'generation-missing' };
        if (!session.messageRef) return { ok: false, reason: 'message-not-bound' };
        return this.bindMessage(session.messageId, {
            generationId,
            chatId: options.chatId ?? this.getCurrentChatId?.() ?? session.chatId,
            chat: options.chat ?? this.getCurrentChat?.() ?? session.chatRef,
        });
    },

    markFinalSource(id, source) {
        const session = this.getSession(id);
        if (session?.phase !== 'active') return false;
        session.phase = 'finalizing';
        session.finalSource = source;
        this.onLog?.('event-received', { generationId: id, messageId: session.messageId, source });
        return true;
    },

    // The host may emit MESSAGE_RECEIVED after the final streaming callback.
    recordStreamingHostReceipt(generationId, messageId, msg) {
        if (isAssistantMessage(msg)) receipts.set(msg, { generationId, messageId });
    },
    consumeStreamingHostReceipt(messageId, msg) {
        const receipt = receipts.get(msg);
        if (receipt?.messageId !== messageId) return null;
        receipts.delete(msg);
        return receipt;
    },

    clearStreamingProgram(id) {
        const session = this.getSession(id);
        if (!session) return;
        session.streamingFrame = null;
        session.streamingChoices.clear();
        session.xmlScan = null;
    },

    cancelActive(reason = 'cancelled') {
        if (reason === 'chat-changed' || reason === 'page-unload') receipts = new WeakMap();
        if (!active) return;
        clearTimeout(active.timer);
        active.pendingResult = null;
        active.cancelReason = reason;
        active.phase = 'cancelled';
        active.requestState = reason === 'superseded-by-new-generation' ? 'superseded' : 'cancelled';
        this.clearStreamingProgram(active.generationId);
        this.onLog?.('task-cancelled', { generationId: active.generationId, reason });
        active = null;
    },
};
