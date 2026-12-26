import { generationLifecycle } from '../host/generationLifecycle.js';

// UI and the currently running transport are shared. Pending automatic work belongs to its generation.
export const aiRewriteState = {
    activeController: null,
    activeTask: null,
    runningTask: null,
    statusToast: null,
    statusTask: null,
    statusDismissedTask: null,
};

export function cancelAiRewriteTask(reason = 'cancelled') {
    const session = generationLifecycle.getActive();
    if (session && ['scheduled', 'running', 'waiting'].includes(session.requestState)) {
        clearTimeout(session.timer);
        session.timer = null;
        session.pendingResult = null;
        session.requestState = 'cancelled';
    }
    const controller = aiRewriteState.activeController;
    aiRewriteState.activeController = null;
    aiRewriteState.activeTask = null;
    aiRewriteState.runningTask = null;
    controller?.abort(reason);
}
