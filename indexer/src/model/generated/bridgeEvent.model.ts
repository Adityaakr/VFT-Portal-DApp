import {Entity as Entity_, Column as Column_, PrimaryColumn as PrimaryColumn_, StringColumn as StringColumn_, Index as Index_, IntColumn as IntColumn_, DateTimeColumn as DateTimeColumn_} from "@subsquid/typeorm-store"

@Entity_()
export class BridgeEvent {
    constructor(props?: Partial<BridgeEvent>) {
        Object.assign(this, props)
    }

    /**
     * <blockNumber>-<messageId>
     */
    @PrimaryColumn_()
    id!: string

    /**
     * The wVARA program (WVARA_PROGRAM)
     */
    @StringColumn_({nullable: false})
    program!: string

    /**
     * Paused, Resumed, Exited, AdminChanged, MinterChanged, BurnerChanged, PauserChanged, RoleGranted, RoleRevoked or RoleAdminChanged
     */
    @Index_()
    @StringColumn_({nullable: false})
    kind!: string

    /**
     * admin, minter, burner or pauser, or the role id in hex when it is not one of these
     */
    @StringColumn_({nullable: true})
    role!: string | undefined | null

    /**
     * The account given or stripped of the role, or the inheritor of Exited; null when the event body did not have the expected size
     */
    @StringColumn_({nullable: true})
    account!: string | undefined | null

    /**
     * The account that made the change, when the event names it (dev-chain stand-in only)
     */
    @StringColumn_({nullable: true})
    sender!: string | undefined | null

    /**
     * RoleAdminChanged: the previous and the new admin role
     */
    @StringColumn_({nullable: true})
    detail!: string | undefined | null

    /**
     * The event body after its Sails route, as hex; at most 1 026 characters
     */
    @StringColumn_({nullable: false})
    payload!: string

    @Index_()
    @IntColumn_({nullable: false})
    blockNumber!: number

    @Index_()
    @DateTimeColumn_({nullable: false})
    timestamp!: Date

    /**
     * Id of the message that carried the event
     */
    @StringColumn_({nullable: false})
    txHash!: string
}
