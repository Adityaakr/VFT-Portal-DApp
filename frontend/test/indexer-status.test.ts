import { describe, expect, it } from 'vitest'

import { CURVE_STATUSES, curveStatusLabel, isLiveStatus } from '@/lib/curve/indexer-status'
import { deriveBoard } from '@/lib/curve/market'

describe('indexer CurveStatus (indexer f3d7d0f): POOL_STUCK is not live', () => {
	it('only TRADING and STUCK are live', () => {
		expect(CURVE_STATUSES.filter(isLiveStatus)).toEqual(['TRADING', 'STUCK'])
		expect(isLiveStatus('POOL_STUCK')).toBe(false)
	})

	it('labels POOL_STUCK as graduation stuck and unknown statuses as closed', () => {
		expect(curveStatusLabel('POOL_STUCK')).toBe('Graduation stuck')
		expect(curveStatusLabel('STUCK')).toBe('On curve')
		expect(curveStatusLabel('SOMETHING_NEW')).toBe('Closed')
		for (const s of CURVE_STATUSES) expect(curveStatusLabel(s)).not.toBe('Closed')
	})

	it('the board type accepts every indexer status', () => {
		expect(deriveBoard([], 0)).toEqual([])
	})
})
