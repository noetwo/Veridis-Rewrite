/** Owns each branch's replaceable stage record and text-free revert protection after eviction. */
import { getMessageDiffBranchKey, commitCurrentMessageText, clearMessageDisplayText, syncCurrentSwipeExtra } from '../chat/messageBranch.js';
import { getVariableUpdateTail } from '../text/variableUpdates.js';
import { collectScopeRanges } from '../rules/scopeTags.js';
import { getAppContext } from '../host/appContext.js';
import { extensionName } from '../settings/defaults.js';

const branchMetaKey = '__blai_diff_branch_meta';
const messageProtectionKey = 'message';

function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isProtectionOnly(entry) {
    return isObject(entry) && entry.reverted === true && Object.keys(entry).length === 1;
}

function isCanonical(entry) {
    return isObject(entry)
        && typeof entry.originalMes === 'string'
        && (entry.aiMes === null || typeof entry.aiMes === 'string')
        && typeof entry.programMes === 'string'
        && typeof entry.reverted === 'boolean'
        && !Object.hasOwn(entry, 'hasAiTrace') && !Object.hasOwn(entry, 'finalSource');
}

export function getMessageDiffMeta(msg, branchKey = getMessageDiffBranchKey(msg)) {
    if (!branchKey) return null;
    const entry = msg?.[branchMetaKey]?.[branchKey];
    return isCanonical(entry) ? {
        originalMes: entry.originalMes,
        aiMes: entry.aiMes,
        ...(Array.isArray(entry.aiSources) ? { aiSources: entry.aiSources } : {}),
        ...(isObject(entry.aiRun) ? { aiRun: entry.aiRun } : {}),
        programMes: entry.programMes,
        reverted: entry.reverted,
        ...(entry.reverted && typeof entry.restoreMes === 'string' ? { restoreMes: entry.restoreMes } : {}),
    } : null;
}

function writeBranchMeta(msg, branchKey, next) {
    if (!isObject(msg) || !branchKey) return false;
    if (!isCanonical(next)) throw new TypeError('Difference requires canonical stage texts and revert state');
    const previous = getMessageDiffMeta(msg, branchKey);
    const clearsMessageProtection = !next.reverted && isProtectionOnly(msg[branchMetaKey]?.[messageProtectionKey]);
    if (!clearsMessageProtection && previous && Object.keys(previous).length === Object.keys(next).length
        && Object.keys(next).every(key => previous[key] === next[key])) return false;
    if (!isObject(msg[branchMetaKey])) msg[branchMetaKey] = {};
    msg[branchMetaKey][branchKey] = next;
    // Explicit recleanse releases the legacy message-wide choice after a successful commit.
    if (clearsMessageProtection) delete msg[branchMetaKey][messageProtectionKey];
    return true;
}

export function writeMessageDiffProgram(msg, branchKey, originalMes, programMes) {
    return writeBranchMeta(msg, branchKey, { originalMes, aiMes: null, programMes, reverted: false });
}

export function writeMessageDiffAiStage(msg, branchKey, originalMes, aiMes, programMes, aiSources, aiRun) {
    return writeBranchMeta(msg, branchKey, {
        originalMes, aiMes, programMes, reverted: false,
        ...(aiSources?.length ? { aiSources } : {}), ...(aiRun ? { aiRun } : {}),
    });
}

export function setMessageDiffReverted(msg, reverted, branchKey = getMessageDiffBranchKey(msg), previousText) {
    const entry = getMessageDiffMeta(msg, branchKey);
    if (!entry) return false;
    // Only edited messages need an extra snapshot, and only until restore or eviction.
    if (reverted && typeof previousText === 'string' && previousText !== entry.programMes) entry.restoreMes = previousText;
    if (!reverted) delete entry.restoreMes;
    return writeBranchMeta(msg, branchKey, { ...entry, reverted });
}

export function isMessageDiffReverted(msg) {
    const container = msg?.[branchMetaKey];
    return isProtectionOnly(container?.[messageProtectionKey])
        || container?.[getMessageDiffBranchKey(msg)]?.reverted === true;
}

/** Evict stage texts outside the window, retaining only explicit revert protection. */
export function pruneChatDiffMetadata(chat, retainedIndices) {
    if (!Array.isArray(chat)) return -1;
    const retained = new Set(retainedIndices);
    let firstChanged = -1;
    for (let index = 0; index < chat.length; index++) {
        const msg = chat[index];
        const container = msg?.[branchMetaKey];
        if (retained.has(index) || msg?.is_user === true || !isObject(container)) continue;
        for (const [key, entry] of Object.entries(container)) {
            if (isProtectionOnly(entry)) continue;
            if (entry?.reverted === true) container[key] = { reverted: true };
            else delete container[key];
            if (firstChanged < 0) firstChanged = index;
        }
        if (Object.keys(container).length === 0) {
            delete msg[branchMetaKey];
            if (firstChanged < 0) firstChanged = index;
        }
    }
    return firstChanged;
}

export function clearMessageDiffMeta(msg, branchKey = getMessageDiffBranchKey(msg)) {
    const container = msg?.[branchMetaKey];
    if (!isObject(container) || !Object.hasOwn(container, branchKey)) return false;
    delete container[branchKey];
    if (Object.keys(container).length === 0) delete msg[branchMetaKey];
    return true;
}

// Called by the existing host deletion listener after the host splices its Swipe arrays.
export function deleteMessageDiffSwipe(msg, deletedIndex) {
    const container = msg?.[branchMetaKey];
    if (!isObject(container) || !Number.isInteger(deletedIndex) || deletedIndex < 0) return false;
    const keys = Object.keys(container).filter(key => /^swipe:\d+$/.test(key))
        .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
    let changed = false;
    for (const key of keys) {
        const index = Number(key.slice(6));
        if (index < deletedIndex) continue;
        const entry = container[key];
        delete container[key];
        if (index > deletedIndex) container[`swipe:${index - 1}`] = entry;
        changed = true;
    }
    if (Object.keys(container).length === 0) delete msg[branchMetaKey];
    return changed;
}

/** Destructive one-time conversion at chat load; readers accept only canonical records. */
export function migrateChatDiffMetadata(chat, chatMetadata) {
    let changed = false;
    for (const msg of Array.isArray(chat) ? chat : []) {
        if (!isObject(msg)) continue;
        const container = msg[branchMetaKey];
        if (isObject(container)) {
            for (const [key, entry] of Object.entries(container)) {
                if (isCanonical(entry) || isProtectionOnly(entry)) continue;
                const hasAi = entry?.hasAiTrace === true;
                const compatible = isObject(entry)
                    && (Object.hasOwn(entry, 'hasAiTrace') || Object.hasOwn(entry, 'finalSource'))
                    && typeof entry.originalMes === 'string' && typeof entry.programMes === 'string'
                    && (!hasAi || (entry.finalSource === 'program' && typeof entry.aiMes === 'string'));
                if (compatible) {
                    container[key] = {
                        originalMes: entry.originalMes,
                        aiMes: hasAi ? entry.aiMes : null,
                        programMes: entry.programMes,
                        reverted: false,
                    };
                } else delete container[key];
                changed = true;
            }
            if (Object.keys(container).length === 0) {
                delete msg[branchMetaKey];
                changed = true;
            }
        }
        // The legacy gate applied to the message, across all Swipes, until recleanse.
        // Transfer that scope without requiring or reconstructing comparison texts.
        if (msg.__blai_is_reverted === true) {
            if (!isObject(msg[branchMetaKey])) msg[branchMetaKey] = {};
            msg[branchMetaKey][messageProtectionKey] = { reverted: true };
            changed = true;
        }
        for (const key of [
            '__blai_is_reverted', '__blai_original_mes', '__blai_diff_source_signature',
            '__blai_diff_last_cleaned_mes', '__blai_diff_ai_program_mes', '__blai_diff_ai_final_mes',
            '__blai_diff_has_ai_trace', '__blai_diff_final_source', '__blai_diff_swipe_key',
        ]) {
            if (!Object.hasOwn(msg, key)) continue;
            delete msg[key];
            changed = true;
        }
    }
    const cacheKey = `${extensionName}_diff_state_v3`;
    if (isObject(chatMetadata) && Object.hasOwn(chatMetadata, cacheKey)) {
        delete chatMetadata[cacheKey];
        changed = true;
    }
    return changed;
}

// Alternating parts of `text`: those the scope mode lets Veridis edit (managed) and those it never touches.
// Each part records the scope tag it belongs to, or '' between tags, so texts are aligned by tag identity.
function splitByScope(text, settings) {
    const cleanseInside = settings?.scopeTagMode === 'cleanse-inside';
    const parts = [];
    let cursor = 0;
    for (const range of collectScopeRanges(text, settings)) {
        const [innerStart, innerEnd] = cleanseInside ? [range.bodyStart, range.bodyEnd] : [range.start, range.end];
        parts.push({ managed: !cleanseInside, tag: '', text: text.slice(cursor, innerStart) });
        parts.push({ managed: cleanseInside, tag: range.startTag, text: text.slice(innerStart, innerEnd) });
        cursor = innerEnd;
    }
    parts.push({ managed: !cleanseInside, tag: '', text: text.slice(cursor) });
    return parts;
}

/**
 * The current branch text after replacing its recorded stage `fromText` with `toText`, or null when that is unsafe.
 * Only the scope Veridis edits must still show `fromText`; text outside it, and variable data appended after it,
 * belong to the host or other extensions and are kept as they are now.
 */
export function rebuildFromRecordedStage(currentText, fromText, toText) {
    const tail = getVariableUpdateTail(currentText, fromText);
    if (tail !== null) return toText + tail;
    const settings = getAppContext().extension_settings?.[extensionName] || {};
    const [current, from, to] = [currentText, fromText, toText].map((text) => splitByScope(String(text ?? ''), settings));
    if (current.length !== from.length || to.length !== from.length || !from.some((part) => part.managed)) return null;
    // Splice only between identical tag sequences; reordered or renamed sections must not swap their originals.
    if (from.some((part, index) => current[index].tag !== part.tag || to[index].tag !== part.tag)) return null;
    // The record itself must show that nothing outside the scope was edited; otherwise the scope cannot be trusted.
    const matches = from.every((part, index) => (part.managed ? current : to)[index].text === part.text);
    return matches ? from.map((part, index) => (part.managed ? to : current)[index].text).join('') : null;
}

function switchMessageDiffStage(msg, reverted) {
    const branchKey = getMessageDiffBranchKey(msg);
    const meta = getMessageDiffMeta(msg, branchKey);
    if (!meta || isMessageDiffReverted(msg) !== !reverted) return false;
    const previousText = msg.mes;
    const next = reverted ? meta.originalMes : meta.restoreMes ?? meta.programMes;
    if (!commitCurrentMessageText(msg, next, branchKey).ok) return false;
    clearMessageDisplayText(msg);
    syncCurrentSwipeExtra(msg);
    setMessageDiffReverted(msg, reverted, branchKey, previousText);
    return true;
}

export function revertMessageDiffResult(msg) {
    return switchMessageDiffStage(msg, true);
}

export function restoreMessageDiffResult(msg) {
    return switchMessageDiffStage(msg, false);
}
