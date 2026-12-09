//! G3 (independent re-check of 1d7f4a1): NEW attacks on the Classic factory fixes (RCC-06,
//! RCC-07, RCC-08, RCC-10, RCC-14, P3-11) and on the token it spawns. Harness copied from the
//! ORIGINAL re-check PoC `recheck_c_factory.rs` (d90eb60); every test below is new.
//!
//! Ported by stream G4-names (G3 report, Appendix B). The tests of what that stream fixed assert
//! the fixed behaviour: `g3_remove_meme` and `g3_name_squat_cost` (RCC-08: delisting frees the
//! name), `g3_vft_roles_kill_metadata` (RCC-09 / G3-C-03: the token's constructor applies the
//! rules; RCC-05: the setters refuse loopback hosts and Discord off its hosts). The others are
//! G3's records of areas outside that stream: they print what they see and assert only what G3
//! asserted. Run:
//!   cargo +1.91.0 test --release --locked --manifest-path contracts/launchpad/Cargo.toml \
//!     -p classic-factory --test g3_factory_attacks -- --nocapture --test-threads=1
#![allow(dead_code, clippy::large_enum_variant)]
use classic_factory_app::{FactoryChange, InitConfigFactory, MIN_GAS_FOR_REPLY_DEPOSIT, ADMIN_DELAY_BLOCKS, ADMIN_GRACE_BLOCKS, NOMINATION_BLOCKS, MAX_GAS_SETTING};
use gtest::{constants::EXISTENTIAL_DEPOSIT, BlockRunResult, Program, System};
use parity_scale_codec::{Decode, Encode};
use sails_rs::{ActorId, CodeId, MessageId, U256};

const ADMIN: u64 = 10;
const CREATOR: u64 = 11;
const OTHER: u64 = 12;
const HOLDER: u64 = 13;
const FACTORY_ID: u64 = 2_000;
const UNITS: u128 = 1_000_000_000_000;
const ED: u128 = EXISTENTIAL_DEPOSIT;
/// What the live factory is configured with (`GasForProgram` on mainnet, audit log P3).
const GAS_FOR_PROGRAM: u64 = 30_000_000_000;
const TOKEN: u128 = 1_000_000_000_000_000_000;
const IMAGE: &str = "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

// ------------------------------------------------------------------ the live interface's types

/// `Init` and `ExternalLinks` as `indexer/assets/meme-factory.idl` declares them.
#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode)]
struct OldExternalLinks {
    image: String,
    website: Option<String>,
    telegram: Option<String>,
    twitter: Option<String>,
    discord: Option<String>,
    tokenomics: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode)]
struct OldInit {
    name: String,
    symbol: String,
    decimals: u8,
    description: String,
    external_links: OldExternalLinks,
    initial_supply: U256,
    max_supply: U256,
    admin_id: ActorId,
}

#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode)]
struct OldMemeRecord {
    name: String,
    symbol: String,
    decimals: u8,
    meme_program_id: ActorId,
    admins: Vec<ActorId>,
}

/// The factory's events by name, fields as in the live IDL (and the additions).
#[allow(clippy::large_enum_variant)]
#[derive(Debug, PartialEq, Eq)]
enum Ev {
    MemeCreated { meme_id: u64, meme_address: ActorId, init: OldInit },
    MemeRemoved { removed_by: ActorId, meme_id: u64 },
    GasUpdatedSuccessfully { updated_by: ActorId, new_gas_amount: u64 },
    CodeIdUpdatedSuccessfully { updated_by: ActorId, new_code_id: CodeId },
    AdminAdded { updated_by: ActorId, admin_actor_id: ActorId },
    GasForReplyDepositUpdated { updated_by: ActorId, new_gas_amount: u64 },
    AdminRemoved { updated_by: ActorId, admin_actor_id: ActorId },
    SpawnFailed { creator: ActorId, refunded: u128, reason: String },
    ChangeQueued { id: u64, change: FactoryChange, eta: u32 },
    ChangeApplied { id: u64 },
    ChangeCancelled { id: u64 },
    AdminNominated { admin: Option<ActorId>, expires_at: u32 },
    AdminAccepted { previous: ActorId, admin: ActorId },
    SpawnPending { creator: ActorId, program: ActorId, value: u128 },
    Other(String),
}

fn decode_event(payload: &[u8]) -> Ev {
    let mut p = payload;
    assert_eq!(String::decode(&mut p).unwrap(), "MemeFactory");
    let name = String::decode(&mut p).unwrap();
    let ev = match name.as_str() {
        "MemeCreated" => {
            let (meme_id, meme_address, init) = Decode::decode(&mut p).unwrap();
            Ev::MemeCreated { meme_id, meme_address, init }
        }
        "MemeRemoved" => {
            let (removed_by, meme_id) = Decode::decode(&mut p).unwrap();
            Ev::MemeRemoved { removed_by, meme_id }
        }
        "GasUpdatedSuccessfully" => {
            let (updated_by, new_gas_amount) = Decode::decode(&mut p).unwrap();
            Ev::GasUpdatedSuccessfully { updated_by, new_gas_amount }
        }
        "CodeIdUpdatedSuccessfully" => {
            let (updated_by, new_code_id) = Decode::decode(&mut p).unwrap();
            Ev::CodeIdUpdatedSuccessfully { updated_by, new_code_id }
        }
        "AdminAdded" => {
            let (updated_by, admin_actor_id) = Decode::decode(&mut p).unwrap();
            Ev::AdminAdded { updated_by, admin_actor_id }
        }
        "GasForReplyDepositUpdated" => {
            let (updated_by, new_gas_amount) = Decode::decode(&mut p).unwrap();
            Ev::GasForReplyDepositUpdated { updated_by, new_gas_amount }
        }
        "AdminRemoved" => {
            let (updated_by, admin_actor_id) = Decode::decode(&mut p).unwrap();
            Ev::AdminRemoved { updated_by, admin_actor_id }
        }
        "SpawnFailed" => {
            let (creator, refunded, reason) = Decode::decode(&mut p).unwrap();
            Ev::SpawnFailed { creator, refunded, reason }
        }
        "ChangeQueued" => {
            let (id, change, eta) = Decode::decode(&mut p).unwrap();
            Ev::ChangeQueued { id, change, eta }
        }
        "ChangeApplied" => Ev::ChangeApplied { id: Decode::decode(&mut p).unwrap() },
        "ChangeCancelled" => Ev::ChangeCancelled { id: Decode::decode(&mut p).unwrap() },
        "AdminNominated" => {
            let (admin, expires_at) = Decode::decode(&mut p).unwrap();
            Ev::AdminNominated { admin, expires_at }
        }
        "AdminAccepted" => {
            let (previous, admin) = Decode::decode(&mut p).unwrap();
            Ev::AdminAccepted { previous, admin }
        }
        "SpawnPending" => {
            let (creator, program, value) = Decode::decode(&mut p).unwrap();
            Ev::SpawnPending { creator, program, value }
        }
        other => return Ev::Other(other.to_string()),
    };
    assert!(p.is_empty(), "event {name} has trailing bytes");
    ev
}

// ------------------------------------------------------------------ harness

fn actor(id: u64) -> ActorId {
    ActorId::from(id)
}

fn tokens(n: u128) -> U256 {
    U256::from(n) * U256::from(TOKEN)
}

fn encode_call(service: &str, method: &str, args: impl Encode) -> Vec<u8> {
    let mut payload = String::from(service).encode();
    payload.extend(String::from(method).encode());
    payload.extend(args.encode());
    payload
}

struct Outcome {
    ok: bool,
    /// The reply without its `Service`/`Method` prefix on success, the panic text on error.
    reply: Vec<u8>,
    /// Value the block spent on gas (all of it charged to the one sender).
    spent: u128,
    events: Vec<Ev>,
}

impl Outcome {
    fn decode<T: Decode>(&self) -> T {
        assert!(self.ok, "call failed: {}", self.error());
        T::decode(&mut self.reply.as_slice()).expect("decodable reply")
    }

    fn error(&self) -> String {
        String::from_utf8_lossy(&self.reply).into_owned()
    }

    fn assert_err(&self, key: &str) {
        assert!(!self.ok, "expected {key}, the call succeeded");
        assert!(self.error().contains(key), "expected {key}, got: {}", self.error());
    }
}

struct Env {
    sys: System,
    factory: ActorId,
    vft_code: CodeId,
}

impl Env {
    fn new() -> Self {
        Self::with(|_| {})
    }

    fn with(edit: impl FnOnce(&mut InitConfigFactory)) -> Self {
        let sys = System::new();
        for who in [ADMIN, CREATOR, OTHER, HOLDER] {
            sys.mint_to(who, 100_000 * UNITS);
        }
        let vft_code = sys.submit_code(tokenator_vft::WASM_BINARY);
        let factory = Program::from_binary_with_id(&sys, FACTORY_ID, classic_factory::WASM_BINARY);
        let mut config = InitConfigFactory {
            meme_code_id: vft_code,
            factory_admin_account: vec![actor(ADMIN)],
            gas_for_program: GAS_FOR_PROGRAM,
            gas_for_reply_deposit: MIN_GAS_FOR_REPLY_DEPOSIT,
        };
        edit(&mut config);
        let mut ctor = String::from("New").encode();
        ctor.extend(config.encode());
        let mid = factory.send_bytes(ADMIN, ctor);
        let res = sys.run_next_block();
        assert!(res.succeed.contains(&mid), "factory constructor failed: {:?}", res.log());
        let factory = factory.id();
        Self { sys, factory, vft_code }
    }

    fn call(&self, to: ActorId, from: u64, service: &str, method: &str, args: impl Encode, value: u128) -> Outcome {
        let program = self.sys.get_program(to).expect("program exists");
        let mid = program.send_bytes_with_value(from, encode_call(service, method, args), value);
        let res = self.sys.run_next_block();
        outcome(&res, mid, to, service, method)
    }

    fn factory(&self, from: u64, method: &str, args: impl Encode, value: u128) -> Outcome {
        self.call(self.factory, from, "MemeFactory", method, args, value)
    }

    fn query<T: Decode>(&self, method: &str, args: impl Encode) -> T {
        self.factory(ADMIN, method, args, 0).decode()
    }

    fn token_query<T: Decode>(&self, token: ActorId, method: &str, args: impl Encode) -> T {
        self.call(token, ADMIN, "Vft", method, args, 0).decode()
    }

    fn create(&self, from: u64, init: &OldInit, value: u128) -> Outcome {
        self.factory(from, "CreateFungibleProgram", init, value)
    }

    fn balance(&self, who: u64) -> u128 {
        self.sys.balance_of(who)
    }

    fn factory_balance(&self) -> u128 {
        self.sys.balance_of(self.factory)
    }
}

fn outcome(res: &BlockRunResult, mid: MessageId, program: ActorId, service: &str, method: &str) -> Outcome {
    let reply = res.log().iter().find(|l| l.reply_to() == Some(mid)).expect("a reply in the same block");
    let ok = reply.reply_code().is_some_and(|c| c.is_success());
    let mut payload = reply.payload();
    // sails-rs 0.10.2 sends no reply of its own for a `()` result: the runtime's empty auto-reply
    // answers, so only a non-empty reply carries the `Service`/`Method` prefix.
    if ok && !payload.is_empty() {
        assert_eq!(String::decode(&mut payload).unwrap(), service);
        assert_eq!(String::decode(&mut payload).unwrap(), method);
    }
    let events = res
        .log()
        .iter()
        .filter(|l| l.source() == program && l.destination() == ActorId::zero() && service == "MemeFactory")
        .map(|l| decode_event(l.payload()))
        .collect();
    Outcome { ok, reply: payload.to_vec(), spent: res.spent_value(), events }
}

/// `spent_value` counts the gas the block's executions burned. A creation that waits for its
/// token's constructor also pays a few thousand gas that gtest books elsewhere; allow for that,
/// a hundred-thousandth of one existential deposit.
const UNCOUNTED_FEES: u128 = 10_000_000;

/// The account paid the gas of `out` and exactly `kept` more, up to `UNCOUNTED_FEES`.
fn assert_paid(before: u128, after: u128, out: &Outcome, kept: u128, what: &str) {
    let extra = before.checked_sub(after + out.spent + kept);
    assert!(
        extra.is_some_and(|e| e <= UNCOUNTED_FEES),
        "{what}: paid {} for gas {} and an expected {kept}",
        before - after,
        out.spent
    );
}

fn init(name: &str, symbol: &str, admin: u64) -> OldInit {
    OldInit {
        name: name.into(),
        symbol: symbol.into(),
        decimals: 18,
        description: "A Classic token".into(),
        external_links: OldExternalLinks {
            image: IMAGE.into(),
            website: Some("https://example.com".into()),
            telegram: None,
            twitter: Some("https://x.com/example".into()),
            discord: None,
            tokenomics: None,
        },
        initial_supply: tokens(1_000),
        max_supply: tokens(1_000_000),
        admin_id: actor(admin),
    }
}

fn created_address(out: &Outcome) -> ActorId {
    let address: ActorId = out.decode();
    assert_ne!(address, ActorId::zero(), "spawn failed: {:?}", out.events);
    address
}


// ====================================================================== RECHECK helpers

const GIGA: u64 = 1_000_000_000;

struct Settled {
    /// `Some(true)` success reply, `Some(false)` error reply, `None` no reply seen.
    ok: Option<bool>,
    reply: Vec<u8>,
    events: Vec<Ev>,
    /// Programs that announced `Vft.Initialized` meanwhile (tokens that exist).
    tokens: Vec<ActorId>,
    failed: bool,
    burned: u64,
}

impl Settled {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.reply).into_owned()
    }

    fn address(&self) -> ActorId {
        let mut p = self.reply.as_slice();
        assert_eq!(String::decode(&mut p).unwrap(), "MemeFactory");
        assert_eq!(String::decode(&mut p).unwrap(), "CreateFungibleProgram");
        ActorId::decode(&mut p).unwrap()
    }
}

fn is_initialized_event(payload: &[u8]) -> bool {
    let mut p = payload;
    String::decode(&mut p).is_ok_and(|s| s == "Vft") && String::decode(&mut p).is_ok_and(|s| s == "Initialized")
}

impl Env {
    fn send_gas(&self, from: u64, method: &str, args: impl Encode, gas: u64, value: u128) -> MessageId {
        self.sys.get_program(self.factory).unwrap().send_bytes_with_gas(from, encode_call("MemeFactory", method, args), gas, value)
    }

    fn absorb(&self, res: &BlockRunResult, mid: MessageId, s: &mut Settled) {
        s.failed |= res.failed.contains(&mid);
        s.burned += res.gas_burned.get(&mid).copied().unwrap_or(0);
        for l in res.log() {
            if l.reply_to() == Some(mid) {
                s.ok = Some(l.reply_code().is_some_and(|c| c.is_success()));
                s.reply = l.payload().to_vec();
            }
            if l.destination() == ActorId::zero() {
                if l.source() == self.factory {
                    s.events.push(decode_event(l.payload()));
                } else if is_initialized_event(l.payload()) {
                    s.tokens.push(l.source());
                }
            }
        }
    }

    /// Runs up to `max` blocks, stopping once `mid` was answered.
    fn settle(&self, mid: MessageId, max: u32) -> Settled {
        let mut s = Settled { ok: None, reply: vec![], events: vec![], tokens: vec![], failed: false, burned: 0 };
        for _ in 0..max {
            let res = self.sys.run_next_block();
            self.absorb(&res, mid, &mut s);
            if s.ok.is_some() {
                break;
            }
        }
        s
    }
}

/// A name and symbol with a look-alike key of their own for every `n` (letters that no rule
/// folds, strips or reserves).
fn unique(n: u32) -> (String, String) {
    // G3 port: u -> h (zqusdc is a reserved brand). G4: w in place of c (zqbtca holds the strong
    // ticker btc since the stricter rules of RCC-02).
    const ALPHABET: &[u8] = b"abwdefgjkpqshtxyz";
    let mut s = String::from("zq");
    let mut n = n;
    for _ in 0..4 {
        s.push(ALPHABET[(n % 17) as usize] as char);
        n /= 17;
    }
    let symbol = s.to_uppercase();
    (s, symbol)
}

fn big_init(admin: u64) -> OldInit {
    let link = |tag: &str| Some(format!("https://example.com/{tag}/{}", "a".repeat(256 - 21 - tag.len())));
    let mut init = init(&"N".repeat(64), &"S".repeat(16), admin);
    init.description = "\u{1F680}".repeat(500);
    init.external_links = OldExternalLinks {
        image: format!("https://example.com/{}", "i".repeat(256 - 20)),
        website: link("w"),
        telegram: link("t"),
        twitter: link("x"),
        discord: link("d"),
        tokenomics: link("k"),
    };
    assert!(init.external_links.website.as_ref().unwrap().len() == 256);
    init
}

// ====================================================================== G3 helpers

#[derive(Debug, Decode, PartialEq, Eq)]
enum Resolution {
    Listed(u64),
    Refunded(u128),
    Unresolved,
}

type Pending = Option<(ActorId, u128, bool, Option<bool>)>;

impl Env {
    fn resolve(&self, from: u64, program: ActorId, value: u128) -> Settled {
        let mid = self.send_gas(from, "ResolveSpawn", program, 100 * GIGA, value);
        self.settle(mid, 20)
    }

    fn pending(&self, program: ActorId) -> Pending {
        self.query::<Pending>("PendingSpawn", program)
    }

    /// Runs throttled blocks until only `mid` has executed (the token's constructor stays queued).
    fn run_only(&self, mid: MessageId) -> u64 {
        let mut allowance = GIGA;
        loop {
            let res = self.sys.run_next_block_with_allowance(allowance);
            if !res.gas_burned.is_empty() {
                assert!(res.gas_burned.contains_key(&mid) && res.gas_burned.len() == 1, "{:?}", res.gas_burned);
                return res.gas_burned[&mid];
            }
            allowance += GIGA / 4;
            assert!(allowance < 60 * GIGA);
        }
    }

    /// A stalled queue for `blocks` blocks.
    fn stall(&self, blocks: u32) {
        for _ in 0..blocks {
            self.sys.run_next_block_with_allowance(1);
        }
    }

    fn advance_to(&self, height: u32) {
        if self.sys.block_height() < height {
            self.sys.run_to_block(height);
        }
    }
}

fn reply_tail(s: &Settled, method: &str) -> Vec<u8> {
    let mut p = s.reply.as_slice();
    assert_eq!(String::decode(&mut p).unwrap(), "MemeFactory");
    assert_eq!(String::decode(&mut p).unwrap(), method);
    p.to_vec()
}

fn show(out: &Outcome) -> String {
    if out.ok { format!("ok {:?}", out.events) } else { format!("ERR {}", out.error()) }
}

// ====================================================================== G3 tests

/// RCC-14: the timelock and the two-step handover, adversarially, step by step.
#[test]
fn g3_timelock_and_handover() {
    let env = Env::new();
    let q = |who: u64, change: FactoryChange| env.factory(who, "QueueChange", change, 0);
    // Strangers and the nominee-to-be cannot queue, apply, cancel, clear, accept.
    println!("G3 RCC-14 stranger QueueChange(Admin(stranger)): {}", show(&q(HOLDER, FactoryChange::Admin(actor(HOLDER)))));
    println!("G3 RCC-14 stranger AcceptAdmin with nothing pending: {}", show(&env.factory(HOLDER, "AcceptAdmin", (), 0)));
    // Admin calls with value are refused (value would be stuck).
    println!("G3 RCC-14 admin QueueChange with 1 VARA attached: {}", show(&env.factory(ADMIN, "QueueChange", FactoryChange::Admin(actor(OTHER)), ED)));
    // Out-of-bound gas settings are refused at queue time.
    for g in [0u64, 14_999_999_999, MAX_GAS_SETTING + 1, u64::MAX] {
        println!("G3 RCC-14 QueueChange(GasForProgram({g})): {}", show(&q(ADMIN, FactoryChange::GasForProgram(g))));
    }
    println!("G3 RCC-14 QueueChange(GasForReplyDeposit(9_999_999_999)): {}", show(&q(ADMIN, FactoryChange::GasForReplyDeposit(9_999_999_999))));
    println!("G3 RCC-14 QueueChange(Admin(zero)): {}", show(&q(ADMIN, FactoryChange::Admin(ActorId::zero()))));
    // Queue the handover to OTHER.
    let start = env.sys.block_height();
    let out = q(ADMIN, FactoryChange::Admin(actor(OTHER)));
    let id: u64 = out.decode();
    let eta = match out.events.as_slice() {
        [Ev::ChangeQueued { eta, .. }] => *eta,
        e => panic!("{e:?}"),
    };
    println!("G3 RCC-14 queued Admin(OTHER) id {id} at block {start}, eta {eta} (delay {} blocks, constant {ADMIN_DELAY_BLOCKS})", eta - start);
    println!("G3 RCC-14 nominee AcceptAdmin before ApplyChange: {}", show(&env.factory(OTHER, "AcceptAdmin", (), 0)));
    println!("G3 RCC-14 stranger ApplyChange: {}", show(&env.factory(HOLDER, "ApplyChange", id, 0)));
    println!("G3 RCC-14 nominee ApplyChange (not admin yet): {}", show(&env.factory(OTHER, "ApplyChange", id, 0)));
    env.advance_to(eta - 2);
    println!("G3 RCC-14 admin ApplyChange one block early (height {}): {}", env.sys.block_height() + 1, show(&env.factory(ADMIN, "ApplyChange", id, 0)));
    let out = env.factory(ADMIN, "ApplyChange", id, 0);
    println!("G3 RCC-14 admin ApplyChange at height {}: {}", env.sys.block_height(), show(&out));
    let (nominee, expires) = env.query::<Option<(ActorId, u32)>>("PendingAdmin", ()).unwrap();
    println!("G3 RCC-14 PendingAdmin {nominee:?} expires_at {expires} (now {}, NOMINATION_BLOCKS {NOMINATION_BLOCKS})", env.sys.block_height());
    println!("G3 RCC-14 ApplyChange the same id twice: {}", show(&env.factory(ADMIN, "ApplyChange", id, 0)));
    println!("G3 RCC-14 stranger AcceptAdmin: {}", show(&env.factory(HOLDER, "AcceptAdmin", (), 0)));
    // Old admin queues a gas change meanwhile; it must be dropped at the handover.
    let gid: u64 = q(ADMIN, FactoryChange::GasForProgram(40_000_000_000)).decode();
    env.advance_to(expires - 2);
    let out = env.factory(OTHER, "AcceptAdmin", (), 0);
    println!("G3 RCC-14 nominee AcceptAdmin one block before expiry (height {}): {}", env.sys.block_height(), show(&out));
    println!("G3 RCC-14 admins now {:?}; queued {:?}", env.query::<Vec<ActorId>>("Admins", ()), env.query::<Vec<(u64, FactoryChange, u32, u32)>>("QueuedChanges", ()));
    println!("G3 RCC-14 old admin RemoveMeme / QueueChange / ApplyChange(gas id {gid}): {} / {} / {}", show(&env.factory(ADMIN, "RemoveMeme", 1u64, 0)), show(&q(ADMIN, FactoryChange::Admin(actor(ADMIN)))), show(&env.factory(ADMIN, "ApplyChange", gid, 0)));
    // A change applied after its grace period lapses.
    let id2: u64 = q(OTHER, FactoryChange::GasForProgram(40_000_000_000)).decode();
    let q2 = env.query::<Vec<(u64, FactoryChange, u32, u32)>>("QueuedChanges", ());
    let (_, _, eta2, exp2) = q2.iter().find(|c| c.0 == id2).cloned().unwrap();
    println!("G3 RCC-14 gas change eta {eta2} expires_at {exp2} (grace {ADMIN_GRACE_BLOCKS})");
    env.advance_to(exp2 - 1);
    println!("G3 RCC-14 ApplyChange at expires_at (height {}): {}", env.sys.block_height() + 1, show(&env.factory(OTHER, "ApplyChange", id2, 0)));
    // The previous admin's nomination of OTHER lapsing: a fresh env.
    drop(env);
    let env = Env::new();
    let id: u64 = env.factory(ADMIN, "QueueChange", FactoryChange::Admin(actor(OTHER)), 0).decode();
    env.advance_to(env.sys.block_height() + ADMIN_DELAY_BLOCKS);
    env.factory(ADMIN, "ApplyChange", id, 0).decode::<()>();
    let (_, expires) = env.query::<Option<(ActorId, u32)>>("PendingAdmin", ()).unwrap();
    env.advance_to(expires - 1);
    println!("G3 RCC-14 nominee AcceptAdmin at expires_at (height {}): {}", env.sys.block_height() + 1, show(&env.factory(OTHER, "AcceptAdmin", (), 0)));
    // The constructor nominee takes over at once, without the 24 h timelock.
    drop(env);
    let env = Env::with(|c| c.factory_admin_account = vec![actor(ADMIN), actor(OTHER)]);
    println!("G3 RCC-14 constructor nominee AcceptAdmin in the next block: {}", show(&env.factory(OTHER, "AcceptAdmin", (), 0)));
    // Removed d90eb60 powers.
    for (m, args) in [("UpdateCodeId", CodeId::from([3u8; 32]).encode()), ("AddAdminToFactory", actor(OTHER).encode()), ("RemoveAdminFromFactory", actor(ADMIN).encode()), ("UpdateGasForProgram", 0u64.encode()), ("UpdateGasForReplyDeposit", 0u64.encode())] {
        let program = env.sys.get_program(env.factory).unwrap();
        let mut payload = String::from("MemeFactory").encode();
        payload.extend(String::from(m).encode());
        payload.extend(args);
        let mid = program.send_bytes(OTHER, payload);
        let res = env.sys.run_next_block();
        println!("G3 RCC-14 old power {m}: failed {}", res.failed.contains(&mid));
    }
    println!("G3 RCC-14 MemeCodeId is fixed: {:?}", env.query::<CodeId>("MemeCodeId", ()) == env.vft_code);
}

/// RCC-07 / RCC-06: a creation stalled past the factory's wait. Name held, third parties can only
/// settle it in the creator's favour, no double settlement, the factory's balance stays level.
#[test]
fn g3_resolve_spawn_after_a_stall() {
    let env = Env::new();
    let value = 5 * ED;
    let (creator_before, factory_before, other_before) = (env.balance(CREATOR), env.factory_balance(), env.balance(OTHER));
    let mid = env.send_gas(CREATOR, "CreateFungibleProgram", init("Pepe", "PEPE", CREATOR), 100 * GIGA, value);
    env.run_only(mid);
    let token = env.sys.last_program().unwrap().id();
    // While the creation still waits: a third party resolve is refused.
    env.stall(101);
    let s = env.settle(mid, 10);
    println!("G3 RCC-07 creation reply ok {:?} address {:?} events {:?} tokens {:?}", s.ok, s.address(), s.events, s.tokens);
    env.sys.run_to_block(env.sys.block_height() + 3);
    println!("G3 RCC-07 PendingSpawn(token) = {:?}", env.pending(token));
    println!("G3 RCC-07 NameTaken(Pepe) {} SymbolTaken(PEPE) {}", env.query::<bool>("NameTaken", "Pepe".to_string()), env.query::<bool>("SymbolTaken", "PEPE".to_string()));
    println!("G3 RCC-07 twin creation of Pepe/PEPE by OTHER: {}", show(&env.create(OTHER, &init("Pepe", "PEPE", OTHER), ED)));
    println!("G3 RCC-07 twin creation of P3P3 / PEPE2 by OTHER: {}", show(&env.create(OTHER, &init("P3P3", "PEPE2", OTHER), ED)));
    let r = env.resolve(OTHER, token, ED);
    println!("G3 RCC-07 stranger ResolveSpawn with 1 VARA attached: ok {:?} {}", r.ok, r.text());
    println!("G3 RCC-07 ResolveSpawn(unknown program): {}", show(&env.factory(OTHER, "ResolveSpawn", actor(4242), 0)));
    let creator_mid = env.balance(CREATOR);
    let r = env.resolve(OTHER, token, 0);
    let res = Resolution::decode(&mut reply_tail(&r, "ResolveSpawn").as_slice()).unwrap();
    env.sys.run_to_block(env.sys.block_height() + 2);
    println!("G3 RCC-07 stranger ResolveSpawn: {res:?} events {:?}; creator +{} planck; MemeIdOf(token) {:?}", r.events, env.balance(CREATOR) as i128 - creator_mid as i128, env.query::<Option<u64>>("MemeIdOf", token));
    let r2 = env.resolve(OTHER, token, 0);
    println!("G3 RCC-07 second ResolveSpawn: ok {:?} {}", r2.ok, r2.text());
    env.sys.run_to_block(env.sys.block_height() + 2);
    println!(
        "G3 RCC-07 totals: creator paid {} (value {value}, ED {ED}); factory balance {} -> {}; stranger paid {} in gas",
        creator_before - env.balance(CREATOR),
        factory_before,
        env.factory_balance(),
        other_before - env.balance(OTHER)
    );
}

/// The lowest gas limit that creates, and the same with a stall: is the creation always settled
/// (no pending entry left with `timed_out == false`, which `ResolveSpawn` can never settle)?
/// Fine scan around the boundary, 25 Mgas steps.
#[test]
fn g3_fine_gas_scan_for_a_stuck_pending_spawn() {
    let value = 50 * UNITS;
    let mut lowest = None;
    let mut classes: Vec<(u64, String)> = Vec::new();
    let mut gas = GAS_FOR_PROGRAM + MIN_GAS_FOR_REPLY_DEPOSIT + 12 * GIGA;
    while gas <= GAS_FOR_PROGRAM + MIN_GAS_FOR_REPLY_DEPOSIT + 15 * GIGA {
        let env = Env::new();
        let mid = env.send_gas(CREATOR, "CreateFungibleProgram", init("Pepe", "PEPE", CREATOR), gas, value);
        let s = env.settle(mid, 120);
        let token = s.tokens.first().copied();
        let class = match (s.ok, token) {
            (Some(true), Some(_)) if s.address() != ActorId::zero() => "created".to_string(),
            (Some(false), None) => "refused before the spawn".to_string(),
            (ok, t) => {
                let p = t.map(|t| env.pending(t));
                format!("OTHER ok={ok:?} token={t:?} pending={p:?} reply={}", s.text())
            }
        };
        if class == "created" {
            lowest.get_or_insert(gas);
        }
        if classes.last().map(|c| &c.1) != Some(&class) {
            classes.push((gas, class));
        }
        gas += 25_000_000;
    }
    for (g, c) in &classes {
        println!("G3 P3-11 fine scan (reply on time) from {g}: {c}");
    }
    let lowest = lowest.expect("a limit creates");
    // The stall path at the lowest limits: what is left behind, and can anyone settle it?
    let mut gas = lowest.saturating_sub(100_000_000);
    while gas <= lowest + 400_000_000 {
        let env = Env::new();
        let (creator_before, factory_before) = (env.balance(CREATOR), env.factory_balance());
        let mid = env.send_gas(CREATOR, "CreateFungibleProgram", init("Pepe", "PEPE", CREATOR), gas, value);
        let s0 = {
            let mut allowance = GIGA;
            loop {
                let res = env.sys.run_next_block_with_allowance(allowance);
                if !res.gas_burned.is_empty() {
                    break res;
                }
                allowance += GIGA / 4;
                assert!(allowance < 60 * GIGA);
            }
        };
        let replied_early = s0.log().iter().any(|l| l.reply_to() == Some(mid));
        if replied_early {
            println!("G3 P3-11 stall scan gas {gas}: refused before the spawn");
            gas += 50_000_000;
            continue;
        }
        let token = env.sys.last_program().unwrap().id();
        env.stall(101);
        let s = env.settle(mid, 10);
        env.sys.run_to_block(env.sys.block_height() + 3);
        let pending = env.pending(token);
        let r = env.resolve(OTHER, token, 0);
        env.sys.run_to_block(env.sys.block_height() + 2);
        println!(
            "G3 P3-11 stall scan gas {gas}: creation reply ok {:?} events {:?}; pending {pending:?}; ResolveSpawn ok {:?} {:?} events {:?}; factory {:+}; creator down {}; NameTaken {}",
            s.ok,
            s.events,
            r.ok,
            if r.ok == Some(true) { format!("{:?}", Resolution::decode(&mut reply_tail(&r, "ResolveSpawn").as_slice()).ok()) } else { r.text() },
            r.events,
            env.factory_balance() as i128 - factory_before as i128,
            creator_before - env.balance(CREATOR),
            env.query::<bool>("NameTaken", "Pepe".to_string())
        );
        gas += 50_000_000;
    }
}

/// Values that are not a whole number of deposits: the reply's excess and the `pay` in
/// `ResolveSpawn` below the existential deposit.
#[test]
fn g3_sub_deposit_excess() {
    for stalled in [false, true] {
        let env = Env::new();
        let value = ED + ED / 2;
        let (creator_before, factory_before) = (env.balance(CREATOR), env.factory_balance());
        let mid = env.send_gas(CREATOR, "CreateFungibleProgram", init("Pepe", "PEPE", CREATOR), 100 * GIGA, value);
        let token;
        if stalled {
            env.run_only(mid);
            token = env.sys.last_program().unwrap().id();
            env.stall(101);
            let _ = env.settle(mid, 10);
            env.sys.run_to_block(env.sys.block_height() + 3);
            let r = env.resolve(OTHER, token, 0);
            println!("G3 P3-11 sub-ED excess (stalled) resolve ok {:?} {:?}", r.ok, r.events);
        } else {
            let s = env.settle(mid, 10);
            token = s.address();
            println!("G3 P3-11 sub-ED excess reply ok {:?} address {:?}", s.ok, token);
        }
        env.sys.run_to_block(env.sys.block_height() + 3);
        println!(
            "G3 P3-11 sub-ED excess stalled={stalled}: attached {value}; creator down {} (gas incl.); factory {:+}; listed {:?}",
            creator_before - env.balance(CREATOR),
            env.factory_balance() as i128 - factory_before as i128,
            env.query::<Option<u64>>("MemeIdOf", token)
        );
    }
}

/// RemoveMeme (instant, OD-6): what it does and does not do. G4 (RCC-08): it frees the name
/// and symbol, so the name can be created again. G3-C-04 (value attached to a query is kept) is
/// not this stream's: recorded only.
#[test]
fn g3_remove_meme() {
    let env = Env::new();
    let t1 = created_address(&env.create(CREATOR, &init("Pepe", "PEPE", CREATOR), ED));
    let t2 = created_address(&env.create(OTHER, &init("Frog", "FROG", OTHER), ED));
    env.factory(HOLDER, "RemoveMeme", 1u64, 0).assert_err("Unauthorized");
    env.factory(CREATOR, "RemoveMeme", 1u64, 0).assert_err("Unauthorized");
    env.factory(ADMIN, "RemoveMeme", 1u64, ED).assert_err("ValueNotAccepted");
    let out = env.factory(ADMIN, "RemoveMeme", 1u64, 0);
    assert_eq!(out.events, vec![Ev::MemeRemoved { removed_by: actor(ADMIN), meme_id: 1 }]);
    env.factory(ADMIN, "RemoveMeme", 1u64, 0).assert_err("MemeNotFound");
    assert_eq!(env.query::<Option<u64>>("MemeIdOf", t1), None);
    assert_eq!(env.query::<Option<ActorId>>("AddressOf", 1u64), None);
    assert_eq!(env.query::<Option<u64>>("MemeIdOf", t2), Some(2));
    let page: Vec<u64> = env.query::<Vec<(u64, ActorId, OldMemeRecord)>>("MemeCoinsPage", (0u64, 10u32)).iter().map(|r| r.0).collect();
    assert_eq!(page, vec![2]);
    // Was (G3): `NameTaken` stayed true and the re-creation failed with `NameTaken`.
    assert!(!env.query::<bool>("NameTaken", "Pepe".to_string()));
    assert!(!env.query::<bool>("SymbolTaken", "PEPE".to_string()));
    assert!(env.query::<bool>("NameTaken", "Frog".to_string()), "the other token keeps its name");
    assert_eq!(env.token_query::<String>(t1, "Name", ()), "Pepe", "the token program is untouched");
    let again = env.create(CREATOR, &init("Pepe", "PEPE", CREATOR), ED);
    let t3 = created_address(&again);
    assert!(t3 != t1 && t3 != ActorId::zero());
    assert_eq!(env.query::<Option<u64>>("MemeIdOf", t3), Some(3));
    assert!(env.query::<bool>("NameTaken", "Pepe".to_string()));
    // G3-C-04, recorded only: value attached to a query is kept by the factory.
    let before = env.factory_balance();
    let ok = env.factory(CREATOR, "MemNumber", (), 3 * UNITS).ok;
    println!("G3 value attached to MemNumber: ok {ok}; factory {:+}", env.factory_balance() as i128 - before as i128);
    let before = env.factory_balance();
    let ok = env.factory(CREATOR, "MemeCoinsPage", (0u64, 1u32), 2 * UNITS).ok;
    println!("G3 value attached to MemeCoinsPage: ok {ok}; factory {:+}", env.factory_balance() as i128 - before as i128);
}

/// RCC-08 now: what holding a name costs, and how it is freed. `Kill` is gone, so the deposit
/// stays with the token; revoking every role leaves an inert token. G4: the admin's `RemoveMeme`
/// frees the name and symbol (was: held for good). Creating a token still costs only the
/// existential deposit and gas (about 1.95 VARA here): accepted residual, the remedy is delisting.
#[test]
fn g3_name_squat_cost() {
    let env = Env::new();
    let before = env.balance(OTHER);
    let token = created_address(&env.create(OTHER, &init("Pepe", "PEPE", OTHER), ED));
    env.sys.run_to_block(env.sys.block_height() + 2);
    let kill = env.call(token, OTHER, "Vft", "Kill", actor(OTHER), 0);
    assert!(!kill.ok, "Kill exists again");
    env.sys.run_to_block(env.sys.block_height() + 2);
    let cost = before - env.balance(OTHER);
    println!("G3 RCC-08 squat: net cost {cost} planck ({:.4} VARA)", cost as f64 / UNITS as f64);
    assert!(cost >= ED, "the deposit came back");
    assert_eq!(env.sys.balance_of(token), ED);
    assert!(env.sys.is_active_program(token));
    for m in ["RevokeMinterRole", "RevokeBurnerRole", "RevokeAdminRole"] {
        assert!(env.call(token, OTHER, "Vft", m, actor(OTHER), 0).ok, "{m}");
    }
    assert!(env.query::<bool>("NameTaken", "Pepe".to_string()));
    env.factory(ADMIN, "RemoveMeme", 1u64, 0).decode::<()>();
    assert!(!env.query::<bool>("NameTaken", "Pepe".to_string()));
    assert!(!env.query::<bool>("SymbolTaken", "PEPE".to_string()));
    assert!(env.create(CREATOR, &init("Pepe", "PEPE", CREATOR), ED).ok);
}

/// RCC-10: the bounded queries at scale, against the whole-table ones. Records of the largest
/// size the rules allow (64-byte name, 16-byte symbol), each by a different creator.
#[test]
fn g3_page_queries_at_scale() {
    let env = Env::new();
    let program = env.sys.get_program(env.factory).unwrap();
    let mut created = 0u32;
    let mut last = ActorId::zero();
    for target in [100u32, 1_000, 4_000, 10_000] {
        while created < target {
            let mut mids = Vec::new();
            for _ in 0..25 {
                let who = 100_000 + created as u64;
                env.sys.mint_to(who, 100 * UNITS);
                let (name, symbol) = unique(created);
                let mut i = init(&name, &symbol, who);
                i.name = format!("{name}{}", "z".repeat(64 - name.len()));
                i.symbol = format!("{symbol}{}", "Z".repeat(16 - symbol.len()));
                mids.push(program.send_bytes_with_value(who, encode_call("MemeFactory", "CreateFungibleProgram", i), ED));
                created += 1;
            }
            let mut ok = 0;
            for _ in 0..4 {
                let res = env.sys.run_next_block();
                for m in &mids {
                    if res.succeed.contains(m) {
                        ok += 1;
                        if let Some(l) = res.log().iter().find(|l| l.reply_to() == Some(*m)) {
                            let mut p = l.payload();
                            let _ = String::decode(&mut p);
                            let _ = String::decode(&mut p);
                            if let Ok(a) = ActorId::decode(&mut p) {
                                last = a;
                            }
                        }
                    }
                }
                if ok == mids.len() {
                    break;
                }
            }
            assert_eq!(ok, mids.len(), "creations failed at {created}");
        }
        let n = created as u64;
        let mut row = Vec::new();
        let calls: Vec<(&str, Vec<u8>)> = vec![
            ("MemeCoinsPage(1,100)", (1u64, 100u32).encode()),
            ("MemeCoinsPage(N-99,100)", (n - 99, 100u32).encode()),
            ("MemeCoinsPage(0,u32::MAX)", (0u64, u32::MAX).encode()),
            ("AddressOf(N)", n.encode()),
            ("MemeIdOf(last)", last.encode()),
            ("NameTaken", "zzzz".to_string().encode()),
            ("MemNumber", ().encode()),
            ("IdToAddress", ().encode()),
            ("MemeCoins", ().encode()),
        ];
        for (label, args) in calls {
            let method = label.split('(').next().unwrap();
            let mut payload = String::from("MemeFactory").encode();
            payload.extend(String::from(method).encode());
            payload.extend(args);
            let mid = program.send_bytes(ADMIN, payload);
            let res = env.sys.run_next_block();
            let ok = res.succeed.contains(&mid);
            let size = res.log().iter().find(|l| l.reply_to() == Some(mid)).map(|l| l.payload().len()).unwrap_or(0);
            row.push(format!("{label}: {} gas / {size} B{}", res.gas_burned.get(&mid).copied().unwrap_or(0), if ok { "" } else { " FAILED" }));
        }
        println!("G3 RCC-10 at {n} tokens: {}", row.join("; "));
    }
}

/// The token the factory spawns: role cap, no Kill, metadata setters; and the same code
/// instantiated directly. G4 (RCC-09, G3-C-03): the constructor applies the rules, so a direct
/// instantiation of the factory's code with `Vara` / `USDT` / a `javascript:` image fails (was:
/// it succeeded); RCC-05: the setters refuse a loopback wildcard host and a Discord link off
/// Discord's hosts (was: accepted).
#[test]
fn g3_vft_roles_kill_metadata() {
    let env = Env::new();
    let token = created_address(&env.create(CREATOR, &init("Pepe", "PEPE", CREATOR), ED));
    for i in 0..40u64 {
        env.sys.mint_to(5_000 + i, 100 * UNITS);
    }
    let mut granted = 0;
    let mut first_refusal = None;
    for i in 0..20u64 {
        let out = env.call(token, CREATOR, "Vft", "GrantAdminRole", actor(5_000 + i), 0);
        if out.ok {
            granted += 1;
        } else if first_refusal.is_none() {
            first_refusal = Some((i, out.error()));
        }
    }
    assert_eq!(granted, 15);
    assert!(first_refusal.as_ref().is_some_and(|(i, e)| *i == 15 && e.contains("TooManyRoleHolders")), "{first_refusal:?}");
    assert_eq!(env.token_query::<Vec<ActorId>>(token, "Admins", ()).len(), 16);
    assert!(env.call(token, CREATOR, "Vft", "GrantAdminRole", actor(5_000), 0).ok, "re-grant at the cap");
    assert!(env.call(token, CREATOR, "Vft", "RevokeAdminRole", actor(5_000), 0).ok);
    assert!(env.call(token, CREATOR, "Vft", "GrantAdminRole", actor(6_000), 0).ok);
    let mut m = 0;
    for i in 0..20u64 {
        if env.call(token, 5_001 + (i % 3), "Vft", "GrantMinterRole", actor(7_000 + i), 0).ok {
            m += 1;
        }
    }
    assert_eq!(m, 15);
    assert_eq!(env.token_query::<Vec<ActorId>>(token, "Minters", ()).len(), 16);
    assert!(!env.call(token, CREATOR, "Vft", "Kill", actor(CREATOR), 0).ok, "Kill exists again");
    env.call(token, CREATOR, "Vft", "ChangeImageLink", "javascript:alert(1)".to_string(), 0).assert_err("BadLink");
    env.call(token, CREATOR, "Vft", "ChangeImageLink", "https://127.0.0.1.nip.io/x.gif".to_string(), 0).assert_err("BadLink");
    env.call(token, CREATOR, "Vft", "ChangeDescription", "a\u{202E}b".to_string(), 0).assert_err("BadDescription");
    env.call(token, CREATOR, "Vft", "ChangeDescription", "\u{1D173}\u{200D}\u{200D}".repeat(100), 0).assert_err("BadDescription");
    env.call(token, CREATOR, "Vft", "ChangeDescription", "\u{200D}".repeat(100), 0).assert_err("BadDescription");
    let links = OldExternalLinks { image: IMAGE.into(), website: None, telegram: Some("https://evil.example/".into()), twitter: None, discord: Some("https://evil.example/".into()), tokenomics: None };
    env.call(token, CREATOR, "Vft", "ChangeExternalLinks", links, 0).assert_err("BadLink");
    let links = OldExternalLinks { image: IMAGE.into(), website: None, telegram: None, twitter: None, discord: Some("https://discord.gg.evil.example/x".into()), tokenomics: None };
    env.call(token, CREATOR, "Vft", "ChangeExternalLinks", links, 0).assert_err("BadLink");
    let links = OldExternalLinks { image: IMAGE.into(), website: None, telegram: None, twitter: None, discord: Some("https://discord.gg/pepe".into()), tokenomics: None };
    assert!(env.call(token, CREATOR, "Vft", "ChangeExternalLinks", links, 0).ok, "a Discord link on Discord's host");

    // The same code, instantiated directly (not through the factory).
    let mut next_id = 77_777u64;
    let mut direct = |init: OldInit| -> (ActorId, Result<(), String>) {
        let program = Program::from_binary_with_id(&env.sys, next_id, tokenator_vft::WASM_BINARY);
        next_id += 1;
        let mut ctor = String::from("New").encode();
        ctor.extend(init.encode());
        let mid = program.send_bytes(HOLDER, ctor);
        let res = env.sys.run_next_block();
        let reply = res.log().iter().find(|l| l.reply_to() == Some(mid)).map(|l| String::from_utf8_lossy(l.payload()).into_owned()).unwrap_or_default();
        (program.id(), if res.succeed.contains(&mid) { Ok(()) } else { Err(reply) })
    };
    let refused = |out: (ActorId, Result<(), String>), key: &str, what: &str| {
        let err = out.1.expect_err(what);
        assert!(err.contains(key), "{what}: expected {key}, got {err}");
    };
    // G3's attack: every rule broken at once. Was: the constructor succeeded.
    let mut bad = init("Vara", "USDT", HOLDER);
    bad.external_links.image = "javascript:alert(document.domain)".into();
    bad.external_links.telegram = Some("https://evil.example/".into());
    bad.description = "safe \u{202E}txt.exe\u{200B}".into();
    refused(direct(bad), "ReservedName", "all rules broken");
    // Each rule on its own, with the error the factory and the launchpad give.
    refused(direct(init("Vara", "PEPE", HOLDER)), "ReservedName", "reserved name");
    refused(direct(init("Pepe", "USDT", HOLDER)), "ReservedName", "reserved symbol");
    refused(direct(init("Vaara", "VAARA", HOLDER)), "ReservedName", "a doubled-letter brand (RCC-02)");
    refused(direct(init("", "PEPE", HOLDER)), "BadName", "empty name");
    refused(direct(init("Pepe", "PE PE", HOLDER)), "BadSymbol", "symbol with a space");
    let mut i = init("Pepe", "PEPE", HOLDER);
    i.external_links.image = "javascript:alert(1)".into();
    refused(direct(i), "BadLink", "javascript: image");
    let mut i = init("Pepe", "PEPE", HOLDER);
    i.external_links.discord = Some("https://evil.example/".into());
    refused(direct(i), "BadLink", "Discord off its hosts");
    let mut i = init("Pepe", "PEPE", HOLDER);
    i.description = "safe \u{202E}txt.exe".into();
    refused(direct(i), "BadDescription", "bidi override");
    let mut i = init("Pepe", "PEPE", HOLDER);
    i.initial_supply = i.max_supply + U256::one();
    refused(direct(i), "SupplyError", "supply above the cap");
    // Control: valid metadata instantiates directly, as before (uniqueness is the factories').
    let (id, out) = direct(init("Pepe", "PEPE", HOLDER));
    assert_eq!(out, Ok(()));
    assert_eq!(env.token_query::<String>(id, "Name", ()), "Pepe");
    assert_eq!(env.query::<Option<u64>>("MemeIdOf", id), None, "a direct instance is not listed");
}

/// Failed spawns settled by `ResolveSpawn` after a stall: does the factory refund out of its own
/// balance? A factory whose fixed code id does not exist (the constructor checks only that it is
/// non-zero); exact balance deltas.
#[test]
fn g3_failed_spawns_after_a_stall_keep_the_factory_level() {
    let env = Env::with(|c| c.meme_code_id = CodeId::from([9u8; 32]));
    let (a_before, f_before) = (env.balance(CREATOR), env.factory_balance());
    let mid = env.send_gas(CREATOR, "CreateFungibleProgram", init("Pepe", "PEPE", CREATOR), 100 * GIGA, 7 * ED);
    let mut allowance = GIGA;
    loop {
        let res = env.sys.run_next_block_with_allowance(allowance);
        if res.gas_burned.contains_key(&mid) {
            println!("G3 failed-after-stall: first block ran {:?}", res.gas_burned);
            break;
        }
        allowance += GIGA / 4;
        assert!(allowance < 60 * GIGA);
    }
    println!("G3 failed-after-stall: factory while waiting {:+}", env.factory_balance() as i128 - f_before as i128);
    env.stall(101);
    let s = env.settle(mid, 10);
    env.sys.run_to_block(env.sys.block_height() + 3);
    let program = s.events.iter().find_map(|e| if let Ev::SpawnPending { program, .. } = e { Some(*program) } else { None }).expect("SpawnPending");
    println!("G3 failed-after-stall: PendingSpawn {:?}; factory {:+}", env.pending(program), env.factory_balance() as i128 - f_before as i128);
    let r = env.resolve(HOLDER, program, 0);
    env.sys.run_to_block(env.sys.block_height() + 3);
    println!("G3 failed-after-stall: resolve ok {:?} events {:?}", r.ok, r.events);
    println!(
        "G3 failed-after-stall: creator paid {} (attached 7 VARA), factory {:+}, NameTaken {}",
        a_before - env.balance(CREATOR),
        env.factory_balance() as i128 - f_before as i128,
        env.query::<bool>("NameTaken", "Pepe".to_string())
    );
    // Same without a stall.
    let (a_before, f_before) = (env.balance(CREATOR), env.factory_balance());
    let out = env.create(CREATOR, &init("Frog", "FROG", CREATOR), 7 * ED);
    env.sys.run_to_block(env.sys.block_height() + 3);
    println!("G3 failed (no stall): ok {} events {:?}; creator paid {}; factory {:+}", out.ok, out.events, a_before - env.balance(CREATOR), env.factory_balance() as i128 - f_before as i128);
}

/// RCC-06 / RCC-07 at scale: at every table size up to `G3_SCAN_TOKENS` (default 2 000), probe
/// the gas limits just around the lowest one that creates, 50 Mgas apart, each from a new
/// creator. A probe either is refused before the spawn (the value comes back) or creates; any
/// other outcome (a trap after the spawn: token made, no listing, value kept) is printed.
#[test]
fn g3_gas_boundary_scan_at_every_table_size() {
    let n_max: u32 = std::env::var("G3_SCAN_TOKENS").ok().and_then(|v| v.parse().ok()).unwrap_or(2_000);
    let env = Env::new();
    let program = env.sys.get_program(env.factory).unwrap();
    let mut start = 37_500_000_000u64;
    let (mut probes, mut others, mut lowest_seen, mut highest_seen) = (0u32, 0u32, u64::MAX, 0u64);
    let mut last_boundary = 0u64;
    for n in 0..n_max {
        let who = 200_000 + n as u64;
        env.sys.mint_to(who, 200 * UNITS);
        let (name, symbol) = unique(n);
        let mut gas = start;
        loop {
            probes += 1;
            let factory_before = env.factory_balance();
            let mid = program.send_bytes_with_gas(who, encode_call("MemeFactory", "CreateFungibleProgram", init(&name, &symbol, who)), gas, 3 * ED);
            let s = env.settle(mid, 20);
            let created = s.ok == Some(true) && s.address() != ActorId::zero();
            let refused = s.ok == Some(false) && s.tokens.is_empty();
            if created {
                if gas != last_boundary {
                    println!("G3 boundary scan: at {n} tokens the lowest creating limit is {gas}");
                    last_boundary = gas;
                }
                lowest_seen = lowest_seen.min(gas);
                highest_seen = highest_seen.max(gas);
                start = gas.saturating_sub(200_000_000);
                break;
            }
            if !refused {
                others += 1;
                env.sys.run_to_block(env.sys.block_height() + 2);
                println!(
                    "G3 boundary scan OTHER at {n} tokens, gas {gas}: ok {:?} reply {} tokens {:?} events {:?} factory {:+}",
                    s.ok,
                    s.text(),
                    s.tokens,
                    s.events,
                    env.factory_balance() as i128 - factory_before as i128
                );
                if let Some(t) = s.tokens.first() {
                    println!("G3 boundary scan OTHER pending {:?}; resolve {:?}", env.pending(*t), env.resolve(OTHER, *t, 0).text());
                }
            }
            gas += 50_000_000;
            assert!(gas < 60 * GIGA, "no limit creates at {n}");
        }
    }
    println!("G3 boundary scan: {n_max} creations, {probes} probes, {others} outcomes that are neither refused nor created; lowest creating limit ranged {lowest_seen}..{highest_seen}");
}
