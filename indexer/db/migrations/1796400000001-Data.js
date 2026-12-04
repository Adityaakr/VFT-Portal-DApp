// Indexes for the columns the API lets clients filter on with equality (audit 2026-12-03,
// P4B-09): transfers by sender or recipient, coins by creator (the "My tokens" page), and the
// factory event log by type, block, transaction and time. Substring filters and filters or sorts
// on large text columns are refused by lib/server-extension/check.js instead.
module.exports = class Data1796400000001 {
    name = 'Data1796400000001'

    async up(db) {
        await db.query(`CREATE INDEX "IDX_be54ea276e0f665ffc38630fc0" ON "transfer" ("from") `)
        await db.query(`CREATE INDEX "IDX_4cbc37e8c3b47ded161f44c24f" ON "transfer" ("to") `)
        await db.query(`CREATE INDEX "IDX_f0242263ce84c338b09c72684f" ON "coin" ("created_by") `)
        await db.query(`CREATE INDEX "IDX_71edf2535158bd72d69cb67d57" ON "memcoin_factory_event" ("type") `)
        await db.query(`CREATE INDEX "IDX_b83e5ee2b9f3000fc5c9e2e5fd" ON "memcoin_factory_event" ("block_number") `)
        await db.query(`CREATE INDEX "IDX_0ea203ea43ef52315b1aac417c" ON "memcoin_factory_event" ("tx_hash") `)
        await db.query(`CREATE INDEX "IDX_d70fcca9e66db54a856990ff01" ON "memcoin_factory_event" ("timestamp") `)
    }

    async down(db) {
        await db.query(`DROP INDEX "public"."IDX_d70fcca9e66db54a856990ff01"`)
        await db.query(`DROP INDEX "public"."IDX_0ea203ea43ef52315b1aac417c"`)
        await db.query(`DROP INDEX "public"."IDX_b83e5ee2b9f3000fc5c9e2e5fd"`)
        await db.query(`DROP INDEX "public"."IDX_71edf2535158bd72d69cb67d57"`)
        await db.query(`DROP INDEX "public"."IDX_f0242263ce84c338b09c72684f"`)
        await db.query(`DROP INDEX "public"."IDX_4cbc37e8c3b47ded161f44c24f"`)
        await db.query(`DROP INDEX "public"."IDX_be54ea276e0f665ffc38630fc0"`)
    }
}
