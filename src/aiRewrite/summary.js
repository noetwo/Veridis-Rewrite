// A sentence with both sources is one regular rewrite, not an extra patch.
export function describeRewrite(run, sources = []) {
    let regular = 0, extra = 0, shared = 0;
    for (const source of sources) {
        const semantic = Array.isArray(source?.semantic) && source.semantic.length;
        if (Array.isArray(source?.rules) && source.rules.length) {
            regular++;
            if (semantic) shared++;
        } else if (semantic) extra++;
    }
    const inspected = run?.mode === 'full' || run?.mode === 'hybrid';
    const title = inspected ? (run.mode === 'full' ? '全文巡检' : '混合巡检') + (run.partial ? '部分完成' : '完成')
        : run?.mode === 'skipped' ? '本次未巡检' : run?.mode === 'precise' ? '精准改写完成' : 'AI 改写';
    const parts = [`常规改写 ${regular} 句` + (shared ? `（含语义 ${shared} 句）` : '')];
    if (inspected || extra) parts.push(`语义补改 ${extra} 句`);
    if (Number.isFinite(run?.ms)) parts.push(`用时 ${(run.ms / 1000).toFixed(1)} 秒`);
    return { title, detail: parts.join(' · ') };
}
