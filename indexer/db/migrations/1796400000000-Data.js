// Coin.killedAt / Coin.killedInheritor: the token's Killed event is indexed (audit 2026-12-03, P4B-16).
module.exports = class Data1796400000000 {
    name = 'Data1796400000000'

    async up(db) {
        await db.query(`ALTER TABLE "coin" ADD "killed_at" TIMESTAMP WITH TIME ZONE`)
        await db.query(`ALTER TABLE "coin" ADD "killed_inheritor" text`)
    }

    async down(db) {
        await db.query(`ALTER TABLE "coin" DROP COLUMN "killed_at"`)
        await db.query(`ALTER TABLE "coin" DROP COLUMN "killed_inheritor"`)
    }
}
