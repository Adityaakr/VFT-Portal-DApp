import {Entity as Entity_, Column as Column_, PrimaryColumn as PrimaryColumn_, StringColumn as StringColumn_, OneToMany as OneToMany_} from "@subsquid/typeorm-store"
import {Coin} from "./coin.model"

@Entity_()
export class Factory {
    constructor(props?: Partial<Factory>) {
        Object.assign(this, props)
    }

    @PrimaryColumn_()
    id!: string

    @StringColumn_({nullable: false})
    address!: string

    /**
     * Static program metadata, about 4 kB
     */
    @StringColumn_({nullable: false})
    meta!: string

    @StringColumn_({nullable: false})
    coinMeta!: string

    /**
     * Curve Launch program this database was first indexed with; the indexer refuses to start with another one
     */
    @StringColumn_({nullable: true})
    launchpadProgram!: string | undefined | null

    @OneToMany_(() => Coin, e => e.factory)
    coins!: Coin[]
}
