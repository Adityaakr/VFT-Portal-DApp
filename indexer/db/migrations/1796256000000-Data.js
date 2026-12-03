module.exports = class Data1796256000000 {
    name = 'Data1796256000000'

    // The launchpad id this database was first indexed with (LocalStorage.checkLaunchpadProgram).
    // Nullable, so it is safe on a populated database.
    async up(db) {
        await db.query(`ALTER TABLE "factory" ADD "launchpad_program" text`)
    }

    async down(db) {
        await db.query(`ALTER TABLE "factory" DROP COLUMN "launchpad_program"`)
    }
}
