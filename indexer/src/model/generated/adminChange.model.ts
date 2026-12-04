import {Entity as Entity_, Column as Column_, PrimaryColumn as PrimaryColumn_, StringColumn as StringColumn_, Index as Index_, IntColumn as IntColumn_, DateTimeColumn as DateTimeColumn_} from "@subsquid/typeorm-store"
import {AdminChangeStatus} from "./_adminChangeStatus"

@Entity_()
export class AdminChange {
    constructor(props?: Partial<AdminChange>) {
        Object.assign(this, props)
    }

    /**
     * The change id the launchpad assigned (u64), in decimal
     */
    @PrimaryColumn_()
    id!: string

    /**
     * The AdminChange variant: RaiseTarget, Treasury, Gas, Fees, Limits, LaunchPolicy, LaunchFee, AntiSnipe or Admin
     */
    @Index_()
    @StringColumn_({nullable: false})
    kind!: string

    /**
     * The variant's value as JSON (integers above u32 as decimal strings, addresses as hex); at most 512 characters
     */
    @StringColumn_({nullable: false})
    change!: string

    /**
     * First block at which ApplyChange may apply it
     */
    @IntColumn_({nullable: false})
    eta!: number

    /**
     * First block at which it can no longer be applied: eta + 403200 (14 days), saturating at 2^32 - 1
     */
    @Index_()
    @IntColumn_({nullable: false})
    expiresAt!: number

    @Index_()
    @Column_("varchar", {length: 9, nullable: false})
    status!: AdminChangeStatus

    @Index_()
    @IntColumn_({nullable: false})
    queuedBlock!: number

    @Index_()
    @DateTimeColumn_({nullable: false})
    queuedAt!: Date

    /**
     * Id of the message that carried ChangeQueued
     */
    @StringColumn_({nullable: false})
    queuedTx!: string

    /**
     * Block, time and message id of ChangeApplied or ChangeCancelled
     */
    @IntColumn_({nullable: true})
    resolvedBlock!: number | undefined | null

    @DateTimeColumn_({nullable: true})
    resolvedAt!: Date | undefined | null

    @StringColumn_({nullable: true})
    resolvedTx!: string | undefined | null
}
