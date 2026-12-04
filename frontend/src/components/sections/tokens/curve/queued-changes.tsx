'use client'

import { pendingChanges } from '@/lib/curve/admin-changes'
import { QUEUED_CHANGES_INTRO } from '@/lib/curve/disclosures'
import { useQueuedChanges, useRaiseTarget } from '@/lib/sails/use-launchpad'
import { cn } from '@/lib/utils'

/** The launchpad's queued admin changes (H-03, M-06); nothing while the queue is empty. */
export function QueuedChangesNotice({ className }: { className?: string }) {
	const { data: queued } = useQueuedChanges()
	const { data: cfg } = useRaiseTarget()
	const pending = queued ? pendingChanges(queued, cfg?.headBlock) : []
	if (pending.length === 0) return null
	return (
		<div
			className={cn(
				'font-poppins flex flex-col gap-2 rounded-xl border border-[#FFB547]/40 bg-[#FFB547]/[6%] p-4 text-[12px] leading-relaxed text-[#FDFDFD]/85',
				className
			)}
		>
			<p className="font-semibold text-[#FFB547]">Pending launchpad changes</p>
			<p>{QUEUED_CHANGES_INTRO}</p>
			<ul className="flex list-disc flex-col gap-1 pl-4">
				{pending.map((c) => (
					<li key={c.id}>
						{c.text} · {c.when}
					</li>
				))}
			</ul>
		</div>
	)
}
