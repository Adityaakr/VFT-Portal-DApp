/**
 * What the holders of a Classic token's roles can still do (contracts/fungible-token
 * `extended_vft`). Classic tokens sit in the same lists as curve tokens, whose pages say their
 * roles are given up; a Classic page must say what is still live (audit M-12, P4C-12, P3-07).
 */

export type ClassicRoles = {
	admins: string[]
	minters: string[]
	burners: string[]
	maxSupply: bigint
	totalSupply: bigint
}

export type ClassicPower = { role: 'Minter' | 'Burner' | 'Admin'; holders: string[]; can: string }

/** Shown when the roles cannot be read from the chain. */
export const CLASSIC_POWERS_NOTICE =
	'Classic tokens keep their creator’s roles. Whoever holds them can mint new tokens up to the max supply, burn tokens from any holder’s balance, change the token’s image, links and description, grant roles to others, and shut the token program down. Check who holds these roles before you trust this token.'

export function classicPowers(r: ClassicRoles): ClassicPower[] {
	const mintable = r.maxSupply > r.totalSupply ? r.maxSupply - r.totalSupply : BigInt(0)
	const powers: ClassicPower[] = []
	if (r.minters.length)
		powers.push({
			role: 'Minter',
			holders: r.minters,
			can: mintable > BigInt(0) ? 'can mint new tokens up to the max supply' : 'can mint, but the max supply is reached',
		})
	if (r.burners.length) powers.push({ role: 'Burner', holders: r.burners, can: 'can burn tokens from any holder’s balance' })
	if (r.admins.length)
		powers.push({
			role: 'Admin',
			holders: r.admins,
			can: 'can change the image, links and description, grant mint, burn and admin roles, and shut the token program down',
		})
	return powers
}

/** Units still mintable (max supply minus total supply), never negative. */
export const mintableUnits = (r: Pick<ClassicRoles, 'maxSupply' | 'totalSupply'>) =>
	r.maxSupply > r.totalSupply ? r.maxSupply - r.totalSupply : BigInt(0)
