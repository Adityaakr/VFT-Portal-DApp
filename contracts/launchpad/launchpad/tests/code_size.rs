//! Gear refuses to store a program whose code, once instrumented for gas and stack metering, is
//! larger than the schedule's `code_len`: 524,288 bytes on Vara's runtime 2.1.1, where the upload
//! fails with `CodeTooLarge`. gtest does not check it, so every other test passes on code the chain
//! would refuse: after the G4 names merge the launchpad came to about 532,000 instrumented bytes
//! and `deploy:local` failed on a 2.1.1 dev node.
//!
//! This test instruments every deployable wasm as the node does: gear-core 1.10's `Code::try_new`
//! with the node's limits (the same as gear-core's defaults) and its instruction weights, read
//! from a 2.1.1 dev node's `gear.schedule` on 2026-12-08 (they change the size of the inserted gas
//! charges). It was checked against the node: a launchpad it put at 522,545 bytes was accepted,
//! one at 532,158 refused. It fails above `MAX_INSTRUMENTED`, which leaves 12 KiB for the
//! estimate's error and for the next fix.

use gear_core::code::Code;
use gear_core::gas_metering::Schedule;

/// The runtime's `gear.schedule.limits.codeLen` (Vara runtime 2.1.1).
const NODE_CODE_LEN: usize = 524_288;
/// What this test allows: 500 KiB.
const MAX_INSTRUMENTED: usize = 500 * 1024;

/// Vara runtime 2.1.1's schedule: gear-core's default limits (equal to the node's) and the node's
/// instruction weights (version 2000; gear-core 1.10's defaults are an older set).
fn node_schedule() -> Schedule {
    let mut schedule = Schedule::default();
    let w = &mut schedule.instruction_weights;
    w.version = 2000;
    w.i64const = 539;
    w.i64load = 4950;
    w.i32load = 6194;
    w.i64store = 8649;
    w.i32store = 9571;
    w.select = 2359;
    w.r#if = 4660;
    w.br = 75;
    w.br_if = 2817;
    w.br_table = 14024;
    w.br_table_per_entry = 101;
    w.call = 3113;
    w.call_indirect = 31333;
    w.call_indirect_per_param = 715;
    w.call_per_local = 0;
    w.local_get = 766;
    w.local_set = 1569;
    w.local_tee = 1917;
    w.global_get = 647;
    w.global_set = 982;
    w.memory_current = 342;
    w.i64clz = 785;
    w.i32clz = 310;
    w.i64ctz = 931;
    w.i32ctz = 375;
    w.i64popcnt = 881;
    w.i32popcnt = 394;
    w.i64eqz = 1591;
    w.i32eqz = 976;
    w.i32extend8s = 310;
    w.i32extend16s = 321;
    w.i64extend8s = 936;
    w.i64extend16s = 978;
    w.i64extend32s = 680;
    w.i64extendsi32 = 277;
    w.i64extendui32 = 226;
    w.i32wrapi64 = 627;
    w.i64eq = 2003;
    w.i32eq = 1199;
    w.i64ne = 1895;
    w.i32ne = 1117;
    w.i64lts = 2232;
    w.i32lts = 1099;
    w.i64ltu = 1793;
    w.i32ltu = 1175;
    w.i64gts = 1743;
    w.i32gts = 1320;
    w.i64gtu = 1714;
    w.i32gtu = 1052;
    w.i64les = 1754;
    w.i32les = 1242;
    w.i64leu = 2914;
    w.i32leu = 1298;
    w.i64ges = 2305;
    w.i32ges = 1167;
    w.i64geu = 1722;
    w.i32geu = 1184;
    w.i64add = 1062;
    w.i32add = 460;
    w.i64sub = 1165;
    w.i32sub = 439;
    w.i64mul = 1240;
    w.i32mul = 506;
    w.i64divs = 2715;
    w.i32divs = 1028;
    w.i64divu = 1949;
    w.i32divu = 716;
    w.i64rems = 8224;
    w.i32rems = 5862;
    w.i64remu = 2082;
    w.i32remu = 898;
    w.i64and = 1074;
    w.i32and = 422;
    w.i64or = 1014;
    w.i32or = 540;
    w.i64xor = 1688;
    w.i32xor = 520;
    w.i64shl = 867;
    w.i32shl = 497;
    w.i64shrs = 939;
    w.i32shrs = 407;
    w.i64shru = 840;
    w.i32shru = 314;
    w.i64rotl = 879;
    w.i32rotl = 310;
    w.i64rotr = 1083;
    w.i32rotr = 273;
    assert_eq!(schedule.limits.code_len as usize, NODE_CODE_LEN, "gear-core's default limit is the node's");
    schedule
}

/// The size of `wasm` once the node has instrumented it.
fn instrumented_len(schedule: &Schedule, wasm: &[u8]) -> usize {
    let l = &schedule.limits;
    let code = Code::try_new(
        wasm.to_vec(),
        schedule.instruction_weights.version,
        |module| schedule.rules(module),
        l.stack_height,
        l.data_segments_amount.into(),
        l.type_section_len.into(),
        l.parameters.into(),
    )
    .unwrap_or_else(|e| panic!("the node would refuse the code: {e:?}"));
    code.instrumented_code().bytes().len()
}

#[test]
fn deployable_wasm_fits_the_node_code_limit() {
    let schedule = node_schedule();
    let mut over = Vec::new();
    for (name, wasm) in [
        ("launchpad", launchpad::WASM_BINARY),
        ("tokenator_vft", tokenator_vft::WASM_BINARY),
        ("classic_factory", classic_factory::WASM_BINARY),
    ] {
        let len = instrumented_len(&schedule, wasm);
        println!(
            "{name}: {} bytes raw, {len} instrumented, {} below the node's limit",
            wasm.len(),
            NODE_CODE_LEN as i64 - len as i64
        );
        if len > MAX_INSTRUMENTED {
            over.push(format!("{name}: {len} instrumented bytes (limit here {MAX_INSTRUMENTED}, node {NODE_CODE_LEN})"));
        }
    }
    assert!(over.is_empty(), "too large to deploy safely: {over:?}");
}
