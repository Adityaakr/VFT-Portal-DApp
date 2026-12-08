import {Entity as Entity_, Column as Column_, PrimaryColumn as PrimaryColumn_, StringColumn as StringColumn_, Index as Index_, IntColumn as IntColumn_, ManyToOne as ManyToOne_, DateTimeColumn as DateTimeColumn_} from "@subsquid/typeorm-store"
import {Factory} from "./factory.model"

@Entity_()
export class MemcoinFactoryEvent {
    constructor(props?: Partial<MemcoinFactoryEvent>) {
        Object.assign(this, props)
    }

    @PrimaryColumn_()
    id!: string

    @Index_()
    @StringColumn_({nullable: false})
    type!: string

    /**
     * The decoded event as JSON, at most 16 Ki UTF-16 code units (at most 48 KiB once encoded in a response)
     */
    @StringColumn_({nullable: false})
    raw!: string

    @Index_()
    @IntColumn_({nullable: false})
    blockNumber!: number

    @Index_()
    @StringColumn_({nullable: false})
    txHash!: string

    @Index_()
    @ManyToOne_(() => Factory, {nullable: true})
    factory!: Factory | undefined | null

    @Index_()
    @DateTimeColumn_({nullable: false})
    timestamp!: Date
}
