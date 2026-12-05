/**
 * A Vara program id as the pages take it from the URL: `0x` and 64 hex digits. Every token page
 * checks it before the server sends anything to the indexer, so `/tokens/<anything>` costs no
 * upstream query (audit re-check RCF-07).
 */
export const isProgramId = (id: unknown): id is `0x${string}` => typeof id === 'string' && /^0x[0-9a-fA-F]{64}$/.test(id)
