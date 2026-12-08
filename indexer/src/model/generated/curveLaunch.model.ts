import {Entity as Entity_, Column as Column_, PrimaryColumn as PrimaryColumn_, OneToOne as OneToOne_, Index as Index_, JoinColumn as JoinColumn_, StringColumn as StringColumn_, BigIntColumn as BigIntColumn_, IntColumn as IntColumn_, BooleanColumn as BooleanColumn_, DateTimeColumn as DateTimeColumn_, OneToMany as OneToMany_} from "@subsquid/typeorm-store"
import {Coin} from "./coin.model"
import {CurveStatus} from "./_curveStatus"
import {CurveTrade} from "./curveTrade.model"
import {CurveCandle} from "./curveCandle.model"

@Entity_()
export class CurveLaunch {
    constructor(props?: Partial<CurveLaunch>) {
        Object.assign(this, props)
    }

    /**
     * Token (VFT) address
     */
    @PrimaryColumn_()
    id!: string

    @Index_({unique: true})
    @OneToOne_(() => Coin, {nullable: true})
    @JoinColumn_()
    coin!: Coin

    @Index_()
    @StringColumn_({nullable: false})
    creator!: string

    @Index_()
    @Column_("varchar", {length: 10, nullable: false})
    status!: CurveStatus

    @BigIntColumn_({nullable: false})
    v0!: bigint

    @BigIntColumn_({nullable: false})
    t0!: bigint

    @BigIntColumn_({nullable: false})
    curveSupply!: bigint

    @BigIntColumn_({nullable: false})
    poolTokens!: bigint

    @BigIntColumn_({nullable: false})
    raiseTargetVara!: bigint

    @BigIntColumn_({nullable: false})
    sold!: bigint

    @BigIntColumn_({nullable: false})
    escrow!: bigint

    @BigIntColumn_({nullable: false})
    priceE18!: bigint

    @IntColumn_({nullable: false})
    progressBps!: number

    @BigIntColumn_({nullable: false})
    volumeVara!: bigint

    @BigIntColumn_({nullable: false})
    feesVara!: bigint

    @IntColumn_({nullable: false})
    tradeCount!: number

    @IntColumn_({nullable: false})
    lastSeq!: number

    @StringColumn_({nullable: true})
    gradStep!: string | undefined | null

    /**
     * At most 500 characters
     */
    @StringColumn_({nullable: true})
    failReason!: string | undefined | null

    @StringColumn_({nullable: true})
    pair!: string | undefined | null

    @BigIntColumn_({nullable: true})
    poolVara!: bigint | undefined | null

    @BigIntColumn_({nullable: true})
    lpBurned!: bigint | undefined | null

    @BooleanColumn_({nullable: true})
    rolesRenounced!: boolean | undefined | null

    /**
     * P3-04: true while the listing's LP waits for BurnDeferredLp (its LP token was paused at BurnLp); false once burned or when it was burned during graduation; null before BurnLp
     */
    @BooleanColumn_({nullable: true})
    lpBurnDeferred!: boolean | undefined | null

    /**
     * When LpBurnDeferred was emitted
     */
    @DateTimeColumn_({nullable: true})
    lpBurnDeferredAt!: Date | undefined | null

    /**
     * When BurnDeferredLp sent the deferred LP to the dead address (LpBurned); null when the LP was burned during graduation
     */
    @DateTimeColumn_({nullable: true})
    lpBurnedAt!: Date | undefined | null

    @DateTimeColumn_({nullable: true})
    graduatedAt!: Date | undefined | null

    /**
     * M-05: launch fee the creator paid (Launched.launch_fee_vara). The launch terms below are null for a launch indexed from a launchpad built before them
     */
    @BigIntColumn_({nullable: true})
    launchFeeVara!: bigint | undefined | null

    /**
     * M-09: anti-snipe window in blocks (Launched)
     */
    @IntColumn_({nullable: true})
    snipeWindowBlocks!: number | undefined | null

    /**
     * M-09: during the window one buy may take at most this share of curveSupply, in bps (Launched)
     */
    @IntColumn_({nullable: true})
    snipeMaxBuyBps!: number | undefined | null

    /**
     * M-09: the creator's buys may take at most this share of curveSupply in total, in bps (Launched)
     */
    @IntColumn_({nullable: true})
    creatorMaxBps!: number | undefined | null

    /**
     * Block of Launched, which is the program's created_at for the launch
     */
    @IntColumn_({nullable: true})
    createdAtBlock!: number | undefined | null

    /**
     * createdAtBlock + snipeWindowBlocks (saturating at 2^32 - 1): where the anti-snipe window ends if buys are never paused. The window's clock stops while buys are paused, so the program's LaunchInfo.snipe_until may be later (G3 N-4). Until then each wallet may buy at most snipeMaxTokens in total
     */
    @IntColumn_({nullable: true})
    snipeUntilBlock!: number | undefined | null

    /**
     * Derived as the program does: curveSupply * snipeMaxBuyBps / 10000, rounded down
     */
    @BigIntColumn_({nullable: true})
    snipeMaxTokens!: bigint | undefined | null

    /**
     * Derived as the program does: curveSupply * creatorMaxBps / 10000, rounded down
     */
    @BigIntColumn_({nullable: true})
    creatorMaxTokens!: bigint | undefined | null

    /**
     * RCA-04: pool VARA that RivrDEX returned after the pool was written off and that Reclaim booked for the holders (sum of Reclaimed); null before the first (G3E-04)
     */
    @BigIntColumn_({nullable: true})
    reclaimedVara!: bigint | undefined | null

    /**
     * Reclaimed VARA paid out to holders by ClaimReclaimed (sum of ReclaimedPaid); null before the first payment (G3E-04)
     */
    @BigIntColumn_({nullable: true})
    reclaimedPaidVara!: bigint | undefined | null

    /**
     * When the last Reclaimed was emitted
     */
    @DateTimeColumn_({nullable: true})
    reclaimedAt!: Date | undefined | null

    @Index_()
    @DateTimeColumn_({nullable: false})
    createdAt!: Date

    @Index_()
    @DateTimeColumn_({nullable: false})
    updatedAt!: Date

    @OneToMany_(() => CurveTrade, e => e.launch)
    trades!: CurveTrade[]

    @OneToMany_(() => CurveCandle, e => e.launch)
    candles!: CurveCandle[]
}
