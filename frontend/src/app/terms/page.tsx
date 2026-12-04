import type { Metadata } from 'next'
import Link from 'next/link'
import { TERMS_SECTIONS, TERMS_VERSION, termsHash, toHex } from '@/lib/terms'

export const metadata: Metadata = { title: 'Terms' }

export default async function TermsPage() {
	// The value a launch from this site records on chain as `terms_hash`.
	const hash = toHex(await termsHash())
	return (
		<div className="container my-10 flex flex-col gap-8">
			<Link href="/" className="link-white font-poppins w-max text-[14px]">
				← Back to Tokenator
			</Link>
			<h1 className="text-[28px] text-primary max-sm:text-[16px]">Terms</h1>
			<p className="font-poppins text-[14px] text-[#A4AAB6]">
				Version {TERMS_VERSION}. Draft pending legal review.
			</p>
			<div className="flex flex-col gap-8 rounded-2xl bg-[#1D2C4B] p-8 font-poppins max-sm:p-5">
				{TERMS_SECTIONS.map(([title, paras]) => (
					<section key={title} className="flex flex-col gap-3">
						<h2 className="font-ps2p text-[16px] uppercase max-sm:text-[12px]">{title}</h2>
						{paras.map((p) => (
							<p key={p} className="text-[16px] leading-normal text-[#FDFDFD]/80">
								{p}
							</p>
						))}
					</section>
				))}
			</div>
			<p className="font-poppins break-all text-[12px] text-[#A4AAB6]">SHA-256 of this text: {hash}</p>
		</div>
	)
}
