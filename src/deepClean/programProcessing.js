import { analyzeAiScope } from '../aiRewrite/scope.js';
import { buildSemanticItems } from '../aiRewrite/semantic.js';
import {
    buildRewriteItems,
    materializeProjectedRewriteItems,
    resolveRewriteTrackedRanges,
} from '../aiRewrite/matching.js';
import { applyScopedCompiledReplacementsWithTrackedRanges } from '../rules/engine.js';
import {
    collectDeepCleanAiMatches,
    createDeepCleanMatcherSettings,
    getDeepCleanItemAiScopeSettings,
} from './scan.js';

function getProgramScopeSettings(input) {
    const semantics = input.processingSemantics || {};
    return {
        scopeTags: semantics.scopeTags || [],
        scopeTagBuiltinDismissed: semantics.scopeTagBuiltinDismissed || [],
        scopeTagMode: semantics.scopeTagMode || 'protect',
    };
}

export function buildDeepCleanProgramExecution(input, item, compiledSemantics, sourceText, ranges = []) {
    return applyScopedCompiledReplacementsWithTrackedRanges(
        String(sourceText || ''),
        compiledSemantics.programProcessors,
        getProgramScopeSettings(input),
        ranges,
    );
}

export function buildDeepCleanProgramText(input, item, compiledSemantics, sourceText) {
    return buildDeepCleanProgramExecution(input, item, compiledSemantics, sourceText).text;
}

export function processDeepCleanProgramCandidates(input, contentItems, scanResult, itemIndexes = null) {
    const items = Array.isArray(contentItems) ? contentItems : [];
    const compiledSemantics = scanResult.compiledSemantics;
    const proposedResults = [];
    const inspection = new Set(scanResult.semanticItemIndexes);

    const processingItemIndexes = Array.isArray(itemIndexes) ? itemIndexes : scanResult.affectedItemIndexes;
    for (const itemIndex of processingItemIndexes) {
        const item = items[itemIndex];
        if (!item || item.protectionReason) continue;

        const originalText = String(item.originalText || '');
        if (input.processingMode === 'program') {
            if (item.programEligible !== true) continue;
            const programCandidate = buildDeepCleanProgramText(input, item, compiledSemantics, originalText);
            if (programCandidate !== originalText) proposedResults.push({ itemIndex, programCandidate });
            continue;
        }

        const settings = createDeepCleanMatcherSettings(input);
        const aiSettings = getDeepCleanItemAiScopeSettings(input, item);
        const scope = analyzeAiScope(originalText, settings, aiSettings);
        const matches = item.aiEligible === true
            ? collectDeepCleanAiMatches(input, item, compiledSemantics, settings, scope)
            : [];
        const regularItems = buildRewriteItems(
            originalText,
            matches,
            settings,
            aiSettings,
            { scope, createId: (targetIndex) => `item-${itemIndex}-hit-${targetIndex + 1}` },
        );
        const originalRewriteItems = inspection.has(itemIndex)
            ? buildSemanticItems(originalText, scope, regularItems, `item-${itemIndex}-`)
            : regularItems;
        const resolved = resolveRewriteTrackedRanges(originalText, originalRewriteItems, aiSettings, scope.segments);
        if (!resolved.valid) {
            throw new Error(`Deep Clean Original AI target identity is invalid: ${resolved.failedItemId}`);
        }
        const execution = item.programEligible === true
            ? buildDeepCleanProgramExecution(input, item, compiledSemantics, originalText, resolved.ranges)
            : { text: originalText, ranges: resolved.ranges, projection: [], valid: true };
        if (!execution.valid) {
            throw new Error(`Deep Clean Program projection failed for item ${itemIndex}`);
        }
        const projected = materializeProjectedRewriteItems(
            execution.text,
            originalRewriteItems,
            execution.ranges,
        );
        if (!projected.valid) {
            throw new Error(`Deep Clean Program AI target projection is invalid: ${projected.failedItemId}`);
        }

        if (execution.text !== originalText || projected.items.length > 0) {
            const proposedResult = {
                itemIndex,
                programCandidate: execution.text,
            };
            if (projected.items.length > 0) {
                proposedResult.rewriteItems = projected.items;
                if (inspection.has(itemIndex)) proposedResult.semanticInspection = true;
            }
            proposedResults.push(proposedResult);
        }
    }

    return proposedResults;
}
