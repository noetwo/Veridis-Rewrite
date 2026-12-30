import { getAppContext } from '../host/appContext.js';
import { commitMessageStages, messageStagesEqual } from '../chat/commit.js';
import { applyScopedCompiledReplacements } from '../rules/engine.js';
import { getMessageDiffMeta } from '../diff/messageMeta.js';
import { analyzeAiScope, hasEditableBody, isEditableRange } from './scope.js';
import { getOccurrenceProgramFallbackText, resolveRewriteTrackedRanges } from './matching.js';
import { getTaskFreshnessIssue, resolveManualProgramTail } from './task.js';
import { recordAiRewriteDebug } from './debug.js';
import { trimCopiedBoundaryDialogue } from './boundaryDialogue.js';
import { trimAddedNarrationCopies } from './narrationCopies.js';

function rangesOverlap(left, right) {
    return left.start < right.end && right.start < left.end;
}

function applyResolvedReplacements(text, replacements) {
    let output = String(text ?? '');
    const appliedRanges = [];
    for (const replacement of [...replacements].sort((a, b) => b.start - a.start || b.end - a.end)) {
        if (!Number.isInteger(replacement?.start)
            || !Number.isInteger(replacement?.end)
            || replacement.start < 0
            || replacement.end < replacement.start
            || replacement.end > output.length
            || appliedRanges.some((range) => rangesOverlap(range, replacement))) {
            continue;
        }
        const rewritten = String(replacement.rewritten ?? '');
        output = output.slice(0, replacement.start) + rewritten + output.slice(replacement.end);
        appliedRanges.push(replacement);
    }
    return { text: output, applied: appliedRanges.reverse() };
}

function collectRewriteSources(task, original, applied, byId) {
    const sources = [];
    let delta = 0;
    for (const { start, end, rewritten, itemId, strategy } of applied) {
        const newStart = start + delta, newEnd = newStart + rewritten.length;
        delta = newEnd - end;
        if (strategy === 'raw-occurrence-fallback' || rewritten === original.slice(start, end)) continue;
        const rules = byId.get(itemId).matches.map(match => task.ruleNames.get(match.ruleIndex + ':' + match.subRuleIndex));
        sources.push({
            start, end, newStart, newEnd,
            rules: [...new Set(rules.filter(Boolean))],
            semantic: task.semanticSources.get(itemId) || [],
        });
    }
    return sources.length ? sources : undefined;
}

function applyRewritePlan(task, selectedReplacements, mode) {
    recordAiRewriteDebug('apply-start', {
        generationId: task.generationId || '',
        chatId: task.chatId || '',
        messageId: task.index,
        selectedCount: mode === 'ai' ? selectedReplacements.size : task.items?.length || 0,
    });
    const freshnessIssue = getTaskFreshnessIssue(task);
    if (freshnessIssue) {
        recordAiRewriteDebug('apply-skip', { reason: freshnessIssue, generationId: task.generationId || '' }, 'warn');
        return { appliedCount: 0, reason: freshnessIssue };
    }

    const { chat } = getAppContext();
    const msg = chat[task.index];
    const currentText = String(msg?.mes ?? '');
    const previous = getMessageDiffMeta(msg, task.branchKey);
    // Final provenance already owns this automatic branch. Only an explicit
    // manual request may start another rewrite from its retained Original.
    if (task.automatic === true && previous) {
        return { appliedCount: 0, reason: 'no-text-change' };
    }
    if (task.automatic !== true && !messageStagesEqual(previous, task.claimedMeta || null)) {
        return { appliedCount: 0, reason: 'message-stage-changed' };
    }
    // Edited manual sources are frozen at request creation; history changes only on commit.
    const originalText = task.automatic === true ? currentText : task.originalText;
    const rebaseFromCurrentText = task.automatic !== true && task.rebaseFromCurrentText === true;
    if (rebaseFromCurrentText && (originalText !== currentText || task.claimedMessageText !== currentText)) {
        return { appliedCount: 0, reason: 'manual-source-changed' };
    }
    const tailState = task.automatic !== true && !rebaseFromCurrentText
        ? resolveManualProgramTail(currentText, previous)
        : { tail: '', trimProgramEnd: false };
    if (!tailState) return { appliedCount: 0, reason: 'message-program-stage-changed' };
    const preservedTail = tailState.tail;
    const trimProgramEnd = tailState.trimProgramEnd;
    const scope = analyzeAiScope(originalText, task.settings, task.aiSettings);
    const resolved = resolveRewriteTrackedRanges(originalText, task.items, task.aiSettings, scope.segments);
    if (!resolved.valid) return { appliedCount: 0, reason: 'item-locate-failed' };
    const blocked = range => !isEditableRange(scope, range.start, range.end);
    const byId = new Map(task.items.map(item => [item.id, item]));
    const protectedItemIds = new Set(mode === 'ai'
        ? resolved.ranges.filter((range) => range.rangeType === 'sentence'
            && selectedReplacements.has(range.itemId) && blocked(range)).map((range) => range.itemId)
        : []);
    const replacements = resolved.ranges
        .filter((range) => !blocked(range) && (mode === 'ai'
            ? (range.rangeType === 'sentence' && selectedReplacements.has(range.itemId) && !protectedItemIds.has(range.itemId))
                || (range.rangeType === 'occurrence' && protectedItemIds.has(range.itemId))
            : range.rangeType === 'occurrence'))
        .map((range) => ({
            itemId: range.itemId,
            start: range.start,
            end: range.end,
            rewritten: mode === 'ai' && range.rangeType === 'sentence'
                ? String(selectedReplacements.get(range.itemId) ?? '')
                : getOccurrenceProgramFallbackText(
                    byId.get(range.itemId).matches[range.occurrenceIndex],
                    originalText,
                ),
            strategy: mode === 'ai' && range.rangeType === 'sentence' ? 'sentence' : 'raw-occurrence-fallback',
        }));
    const dialogueGuard = mode === 'ai' ? trimCopiedBoundaryDialogue(originalText, replacements)
        : { replacements, removedCount: 0 };
    if (dialogueGuard.removedCount) recordAiRewriteDebug('boundary-dialogue-trimmed', {
        generationId: task.generationId || '', index: task.index, removedCount: dialogueGuard.removedCount,
    });
    const rejectedCopies = dialogueGuard.replacements.filter(item => item.strategy === 'boundary-dialogue-rejected');
    if (rejectedCopies.length) recordAiRewriteDebug('boundary-dialogue-rejected', {
        generationId: task.generationId || '', index: task.index, count: rejectedCopies.length,
        reason: 'Interior source-quote copy; original target retained to preserve facts.',
    }, 'warn');
    const guarded = mode === 'ai' ? trimAddedNarrationCopies(originalText, dialogueGuard.replacements)
        : dialogueGuard;
    if (guarded.removedCount && mode === 'ai') recordAiRewriteDebug('added-narration-copy-trimmed', {
        generationId: task.generationId || '', index: task.index, removedCount: guarded.removedCount,
    });
    const composition = applyResolvedReplacements(originalText, guarded.replacements);
    const aiSources = mode === 'ai' ? collectRewriteSources(task, originalText, composition.applied, byId) : undefined;
    // Run only normal Program rules on the composition, never temporary streaming replacements.
    // Comment protection keeps comments away from AI only; Program rules may still edit or delete them.
    const programText = applyScopedCompiledReplacements(composition.text, task.programProcessors, task.settings);
    if (mode === 'ai' && task.aiSettings.semanticRules?.length && aiSources?.length
        && !hasEditableBody(programText, task.settings, task.aiSettings)) {
        recordAiRewriteDebug('apply-skip', { reason: 'empty-body', index: task.index }, 'warn');
        return { appliedCount: 0, reason: 'empty-body' };
    }
    const desiredStage = {
        originalMes: originalText,
        aiMes: mode === 'ai' ? composition.text : null,
        aiSources,
        aiRun: mode === 'ai' ? task.aiRun : undefined,
        programMes: programText,
        reverted: false,
    };
    // External tail text belongs only to the live message, never to the stage chain.
    const finalText = (trimProgramEnd ? programText.trimEnd() : programText) + preservedTail;
    if (finalText === currentText && messageStagesEqual(previous, desiredStage)) {
        recordAiRewriteDebug('apply-skip', { reason: 'no-text-change', generationId: task.generationId || '' }, 'warn');
        return { appliedCount: 0, rejectedCount: rejectedCopies.length + protectedItemIds.size, protectedCount: protectedItemIds.size, reason: 'no-text-change' };
    }
    const commitResult = commitMessageStages(task, {
        currentText,
        originalText,
        aiText: mode === 'ai' ? composition.text : null,
        aiSources,
        aiRun: desiredStage.aiRun,
        programText,
        finalText,
        previousMeta: previous,
    }, { atomic: true, immediate: !task.automatic });
    if (!commitResult.committed) {
        recordAiRewriteDebug('apply-skip', { reason: commitResult.reason, generationId: task.generationId || '' }, 'warn');
        return { appliedCount: 0, reason: commitResult.reason };
    }
    const appliedCount = mode === 'ai' ? aiSources?.length ?? 0 : task.items.filter(item => !item.semantic).length;
    recordAiRewriteDebug('apply-success', {
        generationId: task.generationId || '',
        index: task.index,
        appliedCount,
        rejectedCount: rejectedCopies.length + protectedItemIds.size,
        protectedCount: protectedItemIds.size,
        strategies: guarded.replacements.map((replacement) => replacement.strategy),
        beforeLength: currentText.length,
        afterLength: finalText.length,
    });
    return {
        appliedCount,
        aiSources,
        rejectedCount: rejectedCopies.length + protectedItemIds.size,
        protectedCount: protectedItemIds.size,
        committed: true,
        reason: '',
    };
}

export function applyAcceptedRewrites(task, accepted) {
    return applyRewritePlan(task, accepted, 'ai');
}

export function applyProgramFallbackRewrites(task) {
    return applyRewritePlan(task, new Map(), 'program');
}
