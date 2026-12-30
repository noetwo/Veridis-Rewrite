import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { getCurrentChatIdentity } from '../host/context.js';
import { generationLifecycle } from '../host/generationLifecycle.js';
import { getMessageDiffBranchKey } from '../chat/messageBranch.js';
import { getMessageDiffMeta, isMessageDiffReverted } from '../diff/messageMeta.js';
import { isAssistantMessage } from '../diff/tracking.js';
import { getCompiledRules } from '../rules/engine.js';
import { analyzeAiScope, getAiXmlScopeTags } from './scope.js';
import { collectAiMatches, buildRewriteItems, countMatchedAiRules } from './matching.js';
import { recordAiRewriteDebug } from './debug.js';
import { getAiRewriteTransport, getTavernHelperGenerationApi } from './generation.js';
import { parseAiRequestOptions } from './requestOptions.js';
import { getVariableUpdateTail } from '../text/variableUpdates.js';
import { buildSemanticItems, getChatSemanticRules } from './semantic.js';

// Owns settings access/snapshots, configuration and message-id checks, task identity,
// automatic generation/finalization validation, and task freshness predicates.

export function getSettings() {
    const { extension_settings } = getAppContext();
    return extension_settings?.[extensionName] || {};
}

export function getAiSettings() {
    return getSettings().aiRewrite || {};
}

// A compatible live suffix belongs to the host, rather than to the retained AI source.
export function resolveManualProgramTail(currentText, previous) {
    if (!previous) return { tail: '', trimProgramEnd: false };
    // Empty history cannot prove that a populated current body is only a host suffix.
    if (currentText.trim() && (!previous.originalMes.trim() || !previous.programMes.trim())) return null;
    const trimmedProgram = previous.programMes.trimEnd();
    const trimProgramEnd = currentText !== previous.programMes
        && currentText.startsWith(trimmedProgram + '\n\n');
    const prefix = trimProgramEnd ? trimmedProgram : previous.programMes;
    if (!currentText.startsWith(prefix)) return null;
    return { tail: currentText.slice(prefix.length), trimProgramEnd };
}

export function snapshotAiRewriteTaskSettings(settings, aiSettings) {
    const frozenSettings = {
        scopeTagMode: settings?.scopeTagMode,
        scopeTags: Array.isArray(settings?.scopeTags)
            ? settings.scopeTags.map((scopeTag) => ({ ...scopeTag }))
            : [],
        scopeTagBuiltinDismissed: Array.isArray(settings?.scopeTagBuiltinDismissed)
            ? [...settings.scopeTagBuiltinDismissed]
            : [],
    };
    const programProcessors = getCompiledRules(settings || {}).dataProcessors;
    return {
        settings: frozenSettings,
        programProcessors,
        aiSettings: {
            enabled: aiSettings?.enabled,
            baseUrl: aiSettings?.baseUrl,
            apiKey: aiSettings?.apiKey,
            model: aiSettings?.model,
            excludedParameters: String(aiSettings?.excludedParameters || ''),
            additionalParameters: String(aiSettings?.additionalParameters || ''),
            streamingEnabled: aiSettings?.streamingEnabled === true,
            temperature: aiSettings?.temperature,
            topP: aiSettings?.topP,
            topK: aiSettings?.topK,
            frequencyPenalty: aiSettings?.frequencyPenalty,
            presencePenalty: aiSettings?.presencePenalty,
            repetitionPenalty: aiSettings?.repetitionPenalty,
            maxTokens: aiSettings?.maxTokens,
            timeoutMs: aiSettings?.timeoutMs,
            maxRetries: aiSettings?.maxRetries,
            maxItemsPerRequest: aiSettings?.maxItemsPerRequest,
            maxContextChars: aiSettings?.maxContextChars,
            xmlScopeTag: aiSettings?.xmlScopeTag,
            protectXmlComments: aiSettings?.protectXmlComments,
            promptTemplate: aiSettings?.promptTemplate,
            semanticPromptTemplate: aiSettings?.semanticPromptTemplate,
        },
    };
}

export function getTaskFreshnessIssue(task) {
    const { chat } = getAppContext();
    const msg = chat?.[task.index];
    if (task.chatId && task.chatId !== getCurrentChatIdentity()) return 'chat-changed';
    if (task.automatic) {
        const check = generationLifecycle.validate(task.generationId, { chatId: task.chatId, chat });
        if (!check.ok) return 'generation-' + check.reason;
        if (check.messageIndex !== task.index) return 'generation-message-changed';
    }
    if (msg !== task.messageRef) return 'message-ref-changed';
    if (!isAssistantMessage(msg)) return 'not-assistant-message';
    if (isMessageDiffReverted(msg)) return 'message-reverted';
    const branch = getMessageDiffBranchKey(msg);
    if (branch !== task.branchKey) {
        // Some hosts assign the first swipe only while dispatching MESSAGE_RECEIVED.
        const session = task.automatic && generationLifecycle.getSession(task.generationId);
        if (session?.finalSource !== 'message-received' || task.branchKey !== 'main'
            || branch !== 'swipe:0' || (msg.swipes && msg.swipes.length !== 1)) return 'branch-changed';
        task.branchKey = branch;
        session.contentIdentity = { branchKey: branch };
    }
    if (typeof msg.mes !== 'string') return 'message-text-missing';
    if (!task.automatic && msg.mes !== task.claimedMessageText) return 'message-text-changed';
    if (task.automatic && task.aiSettings?.semanticRules?.length
        && getVariableUpdateTail(msg.mes, task.claimedMessageText) === null) return 'message-text-changed';
    return '';
}

export function isTaskStillFresh(task) {
    return !getTaskFreshnessIssue(task);
}

export function getAiRewriteMessageId(payload) {
    if (Number.isInteger(payload) && payload >= 0) return payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return -1;
    return Number.isInteger(payload.messageId) && payload.messageId >= 0
        ? payload.messageId
        : -1;
}

export function getAiConfigIssue(aiSettings) {
    if (aiSettings?.enabled !== true) {
        return {
            code: 'disabled',
            reason: 'AI改写未启用',
        };
    }

    const missingConfig = [];
    if (!String(aiSettings.baseUrl || '').trim()) missingConfig.push('Base URL');
    if (!String(aiSettings.apiKey || '')) missingConfig.push('API Key');
    if (!String(aiSettings.model || '').trim()) missingConfig.push('模型');
    if (missingConfig.length > 0) {
        return {
            code: 'incomplete-config',
            reason: `AI API配置不完整：缺少 ${missingConfig.join('、')}`,
        };
    }

    try { parseAiRequestOptions(aiSettings); }
    catch (error) { return { code: 'invalid-request-options', reason: error.message }; }

    if (getAiRewriteTransport() === 'tavern-helper-custom-api' && !getTavernHelperGenerationApi()) {
        return {
            code: 'tavern-helper-unavailable',
            reason: 'TavernHelper.generateRaw 不可用',
        };
    }

    return null;
}

export function isSameAiRewriteTask(left, right) {
    if (!left || !right) return false;
    if (left.automatic === true || right.automatic === true) {
        return left.automatic === true
            && right.automatic === true
            && String(left.generationId || '') !== ''
            && String(left.generationId || '') === String(right.generationId || '');
    }
    return left.messageRef === right.messageRef
        && String(left.branchKey || '') === String(right.branchKey || '');
}

export function buildAiRewriteTaskCheck(payload, options = {}) {
    const settings = getSettings();
    const ai = getAiSettings();
    const { chat } = getAppContext();
    const index = getAiRewriteMessageId(payload);
    const msg = chat?.[index];
    const automatic = payload?.automatic === true;
    const skip = reason => ({ task: null, reason });
    if (!isAssistantMessage(msg)) return skip('目标消息不是助手消息');
    if (isMessageDiffReverted(msg)) return skip('目标消息已撤回净化');
    if (ai.enabled !== true) return skip('AI改写未启用');
    const branchKey = getMessageDiffBranchKey(msg);
    const chatId = getCurrentChatIdentity();
    if (!branchKey || typeof msg.mes !== 'string') return skip('消息分支尚未就绪');

    let session;
    if (automatic) {
        if (!ai.autoTriggerEnabled) return skip('自动 AI 改写未启用');
        const bound = generationLifecycle.validate(payload.generationId, { chatId, chat });
        if (!bound.ok || bound.message !== msg || chatId !== payload.chatId) return skip('生成事务已失效');
        session = bound.session;
    } else if (!options.manual) return skip('缺少生成事务身份');

    const semanticRules = getChatSemanticRules(settings);
    const previous = getMessageDiffMeta(msg, branchKey);
    const currentText = msg.mes;
    const rebaseFromCurrentText = !automatic && previous !== null && resolveManualProgramTail(currentText, previous) === null;
    const source = automatic || rebaseFromCurrentText ? currentText : previous?.originalMes ?? currentText;
    if (!source.trim()) {
        recordAiRewriteDebug('task-source-empty', {
            index, branchKey, manual: !automatic, messageTextType: typeof msg.mes,
            currentTextLength: currentText.length, currentHasText: !!currentText.trim(),
            retainedOriginalLength: previous?.originalMes.length ?? null, rebaseFromCurrentText,
        }, 'warn');
        return skip('目标消息为空');
    }

    const { wholeMessage, tagNames } = getAiXmlScopeTags(ai);
    const scope = options.scope ?? analyzeAiScope(source, settings, ai);
    if (!scope.segments.length) return skip('未找到完整 ' + tagNames.map(t => '<'+t+'>...</'+t+'>').join(' 或 '));
    const compiledMatchers = getCompiledRules(settings).aiMatchers;
    const matches = collectAiMatches(source, settings, ai, { scope, compiledMatchers });
    if (!matches.length && !(semanticRules.length && ai.semanticMode === 'full')) return skip(wholeMessage ? '整条消息内未命中 AI 改写规则'
        : tagNames.map(t => '<'+t+'>').join('、') + ' 内未命中 AI 改写规则');
    const targets = buildRewriteItems(source, matches, settings, ai, { scope, includeProgramFallback: !automatic });
    const items = semanticRules.length ? buildSemanticItems(source, scope, targets) : targets;
    if (!items.length) return skip('命中内容没有可改写句子');
    const task = {
        ...snapshotAiRewriteTaskSettings(settings, ai),
        ruleNames: new Map(matches.map(m => [m.ruleIndex + ':' + m.subRuleIndex, m.ruleLabel])),
        semanticSources: new Map(),
        index, messageRef: msg, branchKey, chatId, automatic,
        originalText: source, snapshotText: source, scope, items, rawAiMatchCount: matches.length,
        matchedAiRuleCount: countMatchedAiRules(matches), claimedMessageText: currentText,
        claimedMeta: previous, rebaseFromCurrentText, generationId: session?.generationId || '',
        scheduleSource: automatic ? payload.source : 'manual',
    };
    if (semanticRules.length) {
        task.aiSettings.semanticRules = semanticRules;
        task.aiSettings.semanticMode = ai.semanticMode;
    }
    if (session) session.contentIdentity = { branchKey };
    recordAiRewriteDebug('task-ready', {
        index, branchKey, generationId: task.generationId, segmentCount: scope.segments.length,
        rawAiMatchCount: matches.length, sentenceTargetCount: items.length, sourceLength: source.length,
        mode: semanticRules.length ? ai.semanticMode : 'precise', semanticRuleCount: semanticRules.length,
        source: rebaseFromCurrentText ? 'edited-current' : (!automatic && previous ? 'retained-original' : 'host-original'),
    });
    const issue = getAiConfigIssue(task.aiSettings);
    return issue ? { task: null, reason: issue.reason, fallbackTask: task, fallbackCode: issue.code } : { task, reason: '' };
}
