'use client'

/** Last resort when the root layout itself fails: a plain page with a retry (audit P4C-09). */
export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
	return (
		<html lang="en">
			<body style={{ background: '#0F1B34', color: '#FDFDFD', fontFamily: 'sans-serif', textAlign: 'center', padding: '80px 16px' }}>
				<h1>Something went wrong</h1>
				<p>Tokenator could not be shown. Nothing was sent from your wallet.</p>
				<button type="button" onClick={reset} style={{ marginTop: 24, padding: '12px 24px' }}>
					Try again
				</button>
			</body>
		</html>
	)
}
