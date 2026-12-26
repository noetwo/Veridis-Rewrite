/** Owns queued host chat persistence, not message transformation. */
import { getAppContext } from '../host/appContext.js';
import { logger } from '../log.js';
import { getCurrentChatIdentity, getSillyTavernContextSnapshot } from '../host/context.js';
import { isTauriTavernHost } from '../integrations/tauriTavern.js';

let chatSaveTimer = null;
let pendingChat = null;
let activeSaves = 0;
let chatSaveFailureNotified = false;

function getPreferredSaveChatFunction() {
    const context = getSillyTavernContextSnapshot();
    if (typeof context.saveChat === 'function') return () => context.saveChat();

    const { saveChat } = getAppContext();
    if (typeof saveChat === 'function' && !isTauriTavernHost()) return saveChat;
    return null;
}

function notifyChatSaveFailure(error) {
    if (chatSaveFailureNotified) return;
    chatSaveFailureNotified = true;
    logger.error(`增量存盘失败`, error);
    try {
        setTimeout(() => {
            alert('屏蔽词净化助手：聊天保存失败。请先不要继续大量编辑，建议检查 SillyTavern 控制台与聊天文件权限后再重试。');
        }, 0);
    } catch (notifyError) {
        logger.warn('聊天保存失败提示弹出失败', notifyError);
    }
}

// The host captures the active chat when saveChat is called. Explicit edits must reach it before a switch.
export async function saveCurrentChatNow() {
    clearTimeout(chatSaveTimer);
    chatSaveTimer = null;
    pendingChat = null;
    activeSaves++;
    try {
        const saveChat = getPreferredSaveChatFunction();
        if (!saveChat) return;
        await saveChat();
        chatSaveFailureNotified = false;
    } catch (e) {
        notifyChatSaveFailure(e);
    } finally {
        activeSaves--;
    }
}

export function queueIncrementalChatSave() {
    const id = getCurrentChatIdentity();
    if (chatSaveTimer !== null && id === pendingChat) return;
    clearTimeout(chatSaveTimer);
    pendingChat = id;
    chatSaveTimer = setTimeout(() => {
        chatSaveTimer = null;
        pendingChat = null;
        if (id !== getCurrentChatIdentity()) return;
        if (activeSaves) queueIncrementalChatSave();
        else saveCurrentChatNow();
    }, 600);
}
