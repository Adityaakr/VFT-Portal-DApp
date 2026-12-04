import { NAME_MAX, SYMBOL_MAX, cleanLabel, cleanMultiline } from '@/lib/sanitize'

type Meta = { name: string; symbol: string; description?: string | null }

/**
 * What a curve token page shows as name, symbol and description. Name and symbol come from the
 * launch on chain (`Launch.name` / `Launch.symbol`) once it has loaded, not from the indexer's copy
 * (audit P4C-11); everything is cleaned of control and bidi-override characters first, and the
 * description keeps its line breaks.
 */
export function curveMeta<M extends Meta>(raw: M, onChain?: { name: string; symbol: string } | null): M {
	return {
		...raw,
		name: cleanLabel(onChain?.name ?? raw.name, NAME_MAX * 2),
		symbol: cleanLabel(onChain?.symbol ?? raw.symbol, SYMBOL_MAX),
		description: cleanMultiline(raw.description),
	}
}
