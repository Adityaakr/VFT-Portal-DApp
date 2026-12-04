'use client'

import Link from 'next/link'

/**
 * Shown instead of the Next.js crash screen when a page throws while rendering (malformed indexer
 * data, an unexpected value): the header and wallet stay usable (audit P4C-09, P4C-11).
 */
export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
	return (
		<div className="container my-20 flex flex-col items-center gap-6 text-center font-poppins">
			<h1 className="text-[24px] text-primary max-sm:text-[16px]">Something went wrong</h1>
			<p className="max-w-[520px] text-[14px] text-[#FDFDFD]/80">
				This page could not be shown. Nothing was sent from your wallet. Try again, or go back to the token list.
			</p>
			<div className="flex gap-3">
				<button type="button" onClick={reset} className="btn btn--primary px-6 py-3">
					Try again
				</button>
				<Link href="/tokens" className="btn border border-[#2E3B55] bg-[#0F1B34] px-6 py-3 text-[#FDFDFD]">
					All tokens
				</Link>
			</div>
		</div>
	)
}
