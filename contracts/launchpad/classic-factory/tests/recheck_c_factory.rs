//! RECHECK (slice c) — the new Classic factory, adversarially. The harness (types, `Env`,
//! `outcome`) is copied from the team's `classic_factory.rs`; every test below is ours.
//!
//! Stream S3 of the fix plan inverts the PoCs of RCC-06, RCC-07, RCC-08, RCC-09, RCC-10 and
//! RCC-14: each keeps its name and its attack, and asserts that the attack no longer works
//! ("was:" notes say what d90eb60 did). Tests that recorded sound behaviour are unchanged.
//! Run:
//!   cargo +1.91.0 test --release --locked --manifest-path contracts/launchpad/Cargo.toml \
//!     -p classic-factory --test recheck_c_factory -- --nocapture --test-threads=1
#![allow(dead_code, clippy::large_enum_variant)]
use classic_factory_app::{FactoryChange, InitConfigFactory, MIN_GAS_FOR_REPLY_DEPOSIT};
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
const GAS_FOR_PROGRAM: u64 = 15_000_000_000;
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
    // S3 (RCC-14, RCC-07).
    ChangeQueued { id: u64, change: FactoryChange, eta: u32 },
    ChangeApplied { id: u64 },
    ChangeCancelled { id: u64 },
    AdminNominated { admin: Option<ActorId>, expires_at: u32 },
    AdminAccepted { previous: ActorId, admin: ActorId },
    SpawnPending { creator: ActorId, program: ActorId, value: u128 },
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
        other => panic!("unknown event {other}"),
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

    fn resolve(&self, from: u64, program: ActorId) -> Settled {
        let mid = self.send_gas(from, "ResolveSpawn", program, 100 * GIGA, 0);
        self.settle(mid, 120)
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
    // S3: `h` in place of `u`, which spelled the brand `usdc` at n = 10 893 (`zqusdc`, refused
    // since RCC-01). G4: `w` in place of `c`, which spelled the strong ticker `btc` at n = 800
    // (`zqbtca`, refused since the stricter rules of RCC-02). No name of this alphabet contains a
    // brand or ticker (checked over all 83 521 names).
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
    // S3 (RCC-05): the Telegram and X links must use their own hosts.
    let on = |host: &str| Some(format!("https://{host}/{}", "a".repeat(256 - 9 - host.len())));
    let mut init = init(&"N".repeat(64), &"S".repeat(16), admin);
    init.description = "\u{1F680}".repeat(500);
    init.external_links = OldExternalLinks {
        image: format!("https://example.com/{}", "i".repeat(256 - 20)),
        website: link("w"),
        telegram: on("t.me"),
        twitter: on("x.com"),
        // G4 (RCC-05): Discord links must use Discord's hosts too.
        discord: on("discord.gg"),
        tokenomics: link("k"),
    };
    assert!(init.external_links.website.as_ref().unwrap().len() == 256);
    assert!(init.external_links.telegram.as_ref().unwrap().len() == 256 && init.external_links.twitter.as_ref().unwrap().len() == 256);
    init
}

// ====================================================================== RECHECK tests

/// "The factory never keeps a creator's VARA": the creator chooses the gas limit, so we look for a
/// limit that pays for the spawn but not for the continuation (a trap after the await would keep
/// the whole value). Scan in 0.1 Ggas steps: with the reply arriving normally there is NO such
/// limit. (The first execution must afford the constructor gas, the 10 Ggas reply deposit and
/// gstd's 10 Ggas system reserve; the continuation then runs on what the reply deposit leaves.)
/// Returns the lowest limit that creates the token.
fn lowest_creating_gas_limit() -> u64 {
    let value = 50 * UNITS;
    let mut classes: Vec<(u64, &'static str)> = Vec::new();
    let mut lowest = None;
    for tenth in 250..=420u64 {
        let gas = tenth * GIGA / 10;
        let env = Env::new();
        let (creator_before, factory_before) = (env.balance(CREATOR), env.factory_balance());
        let mid = env.send_gas(CREATOR, "CreateFungibleProgram", init("Pepe", "PEPE", CREATOR), gas, value);
        let s = env.settle(mid, 120);
        let token_exists = !s.tokens.is_empty();
        let class = match (s.ok, token_exists) {
            (Some(true), true) if s.address() != ActorId::zero() => "created",
            (Some(true), _) => "spawn failed, refunded",
            (Some(false), false) => "refused before the spawn",
            (Some(false), true) => "TRAPPED AFTER THE SPAWN",
            (None, _) => "no reply",
        };
        if classes.last().map(|c| c.1) != Some(class) {
            classes.push((gas, class));
        }
        match class {
            "created" => {
                lowest.get_or_insert(gas);
                assert_eq!(env.factory_balance(), factory_before);
            }
            "refused before the spawn" => {
                assert_eq!(env.factory_balance(), factory_before, "gas {gas}: the factory kept value");
                assert!(creator_before - env.balance(CREATOR) < ED, "gas {gas}: value not returned");
                assert!(!env.query::<bool>("NameTaken", "Pepe".to_string()), "gas {gas}: name left reserved");
            }
            other => panic!("gas limit {gas}: {other} ({})", s.text()),
        }
    }
    for (gas, class) in &classes {
        println!("RECHECK gas-limit scan, from {gas}: {class}");
    }
    lowest.expect("some limit creates the token")
}

#[test]
fn recheck_c_no_gas_limit_traps_after_the_spawn_when_the_reply_arrives() {
    let lowest = lowest_creating_gas_limit();
    println!("RECHECK lowest gas limit that creates a token: {lowest} (the frontend adds 10 %)");
}

/// The same question on the timeout path: the queue stalls past the factory's 100-block wait, so
/// the message wakes on its timeout before the constructor's reply is handled. At the lowest gas
/// limit that gets past the first execution, and above it, the continuation completes. Was: it
/// refunded and freed the name, leaving the ghost token of RCC-07. Now (RCC-07 inverted) it
/// keeps the name and the value pending, and `ResolveSpawn` lists the token and pays the creator
/// back all but the deposit: the factory keeps nothing either way.
#[test]
fn recheck_c_a_stall_past_the_timeout_still_refunds_at_every_gas_limit() {
    let lowest = lowest_creating_gas_limit();
    let value = 50 * UNITS;
    for (label, gas) in [("lowest limit", lowest), ("+2 %", lowest / 100 * 102), ("+5 %", lowest / 100 * 105), ("+10 % (frontend)", lowest / 100 * 110)] {
        let env = Env::new();
        let (creator_before, factory_before) = (env.balance(CREATOR), env.factory_balance());
        let mid = env.send_gas(CREATOR, "CreateFungibleProgram", init("Pepe", "PEPE", CREATOR), gas, value);
        let mut allowance = GIGA;
        let first = loop {
            let res = env.sys.run_next_block_with_allowance(allowance);
            if !res.gas_burned.is_empty() {
                assert!(res.gas_burned.contains_key(&mid) && res.gas_burned.len() == 1);
                break res.gas_burned[&mid];
            }
            allowance += GIGA / 4;
            assert!(allowance < 30 * GIGA);
        };
        for _ in 0..101 {
            env.sys.run_next_block_with_allowance(1);
        }
        let s = env.settle(mid, 10);
        env.sys.run_to_block(env.sys.block_height() + 3);
        let name_taken = env.query::<bool>("NameTaken", "Pepe".to_string());
        println!(
            "RECHECK stall, gas {label} ({gas}): first execution burned {first}, continuation {}; reply ok {:?}; token created {}; events {:?}; name still taken {name_taken}",
            s.burned,
            s.ok,
            !s.tokens.is_empty(),
            s.events,
        );
        assert_eq!(s.ok, Some(true), "{}", s.text());
        assert_eq!(s.address(), ActorId::zero());
        assert!(matches!(s.events.as_slice(), [Ev::SpawnPending { value: v, .. }] if *v == value), "{:?}", s.events);
        assert!(name_taken, "the name is held while the spawn is pending");
        let token = s.tokens[0];
        let r = env.resolve(OTHER, token);
        assert!(r.ok == Some(true), "{}", r.text());
        env.sys.run_to_block(env.sys.block_height() + 2);
        assert_eq!(env.query::<Option<u64>>("MemeIdOf", token), Some(1));
        assert_eq!(env.factory_balance(), factory_before, "the factory keeps nothing");
        let lost = creator_before - env.balance(CREATOR);
        assert!((ED..2 * ED).contains(&lost), "the creator paid the deposit and gas only: {lost}");
    }
}

/// RCC-07, inverted. The async path under a queue stall longer than the factory's 100-block
/// wait: the creation message wakes on its timeout BEFORE the constructor's reply is handled, and
/// the token is then created anyway. Was: the factory refunded, freed the name, and the same name
/// could be created again: two live tokens with one name and symbol, the first in no list. Now
/// the name stays taken while the spawn is pending, a twin is refused, and anyone's
/// `ResolveSpawn` lists the token and pays the creator its excess.
#[test]
fn recheck_c_a_spawn_that_succeeds_after_the_timeout_leaves_a_ghost_token() {
    let env = Env::new();
    let value = 5 * ED;
    let (creator_before, factory_before) = (env.balance(CREATOR), env.factory_balance());
    let mid = env.send_gas(CREATOR, "CreateFungibleProgram", init("Pepe", "PEPE", CREATOR), 100 * GIGA, value);
    // Run throttled blocks until exactly the factory's message has executed (the token's
    // constructor stays queued).
    let mut allowance = GIGA;
    loop {
        let res = env.sys.run_next_block_with_allowance(allowance);
        if !res.gas_burned.is_empty() {
            assert!(res.gas_burned.contains_key(&mid) && res.gas_burned.len() == 1);
            break;
        }
        allowance += GIGA / 4;
        assert!(allowance < 30 * GIGA);
    }
    // Nothing is processed for 101 blocks (a stalled queue).
    for _ in 0..101 {
        env.sys.run_next_block_with_allowance(1);
    }
    let s = env.settle(mid, 10);
    assert_eq!(s.ok, Some(true));
    assert_eq!(s.address(), ActorId::zero(), "the factory answered 'pending'");
    println!("RECHECK RCC-07 events {:?}", s.events);
    assert_eq!(s.tokens.len(), 1, "the token was created all the same");
    let ghost = s.tokens[0];
    assert_eq!(s.events, vec![Ev::SpawnPending { creator: actor(CREATOR), program: ghost, value }]);
    env.sys.run_to_block(env.sys.block_height() + 3);
    assert_eq!(env.token_query::<String>(ghost, "Name", ()), "Pepe");
    // The name and symbol stay taken: no twin.
    assert!(env.query::<bool>("NameTaken", "Pepe".to_string()), "the name is held");
    env.create(OTHER, &init("Pepe", "PEPE", OTHER), ED).assert_err("NameTaken");
    env.create(OTHER, &init("Frog", "PEPE", OTHER), ED).assert_err("SymbolTaken");
    // The creation's own reply came after the wait; `handle_reply` recorded it.
    let pending = env.query::<Option<(ActorId, u128, bool, Option<bool>)>>("PendingSpawn", ghost);
    assert_eq!(pending, Some((actor(CREATOR), value, true, Some(true))));
    // ResolveSpawn takes no value, and needs a pending spawn.
    let bad = env.sys.get_program(env.factory).unwrap().send_bytes_with_value(OTHER, encode_call("MemeFactory", "ResolveSpawn", ghost), ED);
    let res = env.sys.run_next_block();
    outcome(&res, bad, env.factory, "MemeFactory", "ResolveSpawn").assert_err("ValueNotAccepted");
    // Anyone resolves it: the token is listed and the creator gets all but the deposit back.
    let creator_mid = env.balance(CREATOR);
    let r = env.resolve(OTHER, ghost);
    assert_eq!(r.ok, Some(true), "{}", r.text());
    let mut reply = r.reply.as_slice();
    assert_eq!(String::decode(&mut reply).unwrap(), "MemeFactory");
    assert_eq!(String::decode(&mut reply).unwrap(), "ResolveSpawn");
    assert_eq!(classic_factory_app::SpawnResolution::decode(&mut reply).unwrap(), classic_factory_app::SpawnResolution::Listed(1));
    assert!(matches!(r.events.as_slice(), [Ev::MemeCreated { meme_id: 1, meme_address, .. }] if *meme_address == ghost), "{:?}", r.events);
    env.sys.run_to_block(env.sys.block_height() + 2);
    assert_eq!(env.balance(CREATOR) - creator_mid, value - ED, "the creator got its excess");
    assert_eq!(env.query::<u64>("MemNumber", ()), 1);
    assert_eq!(env.query::<Option<u64>>("MemeIdOf", ghost), Some(1));
    assert_eq!(env.query::<Option<(ActorId, u128, bool, Option<bool>)>>("PendingSpawn", ghost), None);
    assert_eq!(env.factory_balance(), factory_before, "the factory keeps nothing");
    let lost = creator_before - env.balance(CREATOR);
    assert!((ED..2 * ED).contains(&lost), "the creator paid the deposit and gas only: {lost}");
    assert_eq!(env.resolve(OTHER, ghost).ok, Some(false), "resolved once");
}

/// RCC-07, the other outcome: the stalled spawn fails (here the code id names no code, so the
/// program is never created). `ResolveSpawn` frees the name and refunds the whole value.
#[test]
fn recheck_c_a_stalled_spawn_that_failed_is_refunded_by_resolve() {
    let env = Env::with(|c| c.meme_code_id = CodeId::from([9u8; 32]));
    let value = 5 * ED;
    let (creator_before, factory_before) = (env.balance(CREATOR), env.factory_balance());
    let mid = env.send_gas(CREATOR, "CreateFungibleProgram", init("Pepe", "PEPE", CREATOR), 100 * GIGA, value);
    let mut allowance = GIGA;
    loop {
        let res = env.sys.run_next_block_with_allowance(allowance);
        if !res.gas_burned.is_empty() {
            assert!(res.gas_burned.contains_key(&mid));
            break;
        }
        allowance += GIGA / 4;
        assert!(allowance < 30 * GIGA);
    }
    for _ in 0..101 {
        env.sys.run_next_block_with_allowance(1);
    }
    let s = env.settle(mid, 10);
    let program = match s.events.as_slice() {
        [Ev::SpawnPending { program, .. }] => *program,
        other => panic!("expected SpawnPending, got {other:?}"),
    };
    env.sys.run_to_block(env.sys.block_height() + 3);
    assert!(env.query::<bool>("NameTaken", "Pepe".to_string()));
    // The program was never created, so it cannot be asked; the creation's own error reply,
    // recorded by `handle_reply`, decides.
    let pending = env.query::<Option<(ActorId, u128, bool, Option<bool>)>>("PendingSpawn", program);
    assert_eq!(pending, Some((actor(CREATOR), value, true, Some(false))));
    let r = env.resolve(OTHER, program);
    assert_eq!(r.ok, Some(true), "{}", r.text());
    println!("RECHECK RCC-07 failed spawn: resolve reply {:?} events {:?}", r.reply, r.events);
    assert!(matches!(r.events.as_slice(), [Ev::SpawnFailed { refunded, .. }] if *refunded == value), "{:?}", r.events);
    env.sys.run_to_block(env.sys.block_height() + 2);
    assert!(!env.query::<bool>("NameTaken", "Pepe".to_string()), "the name is free again");
    assert!(creator_before - env.balance(CREATOR) < value, "the whole value came back: the creator paid gas only");
    assert!(env.factory_balance() <= factory_before);
}

/// RCC-07, the refusals: `ResolveSpawn` settles only a creation that stopped waiting. One that
/// is still waiting is refused (`SpawnInFlight`) and then settles itself; an unknown program is
/// refused (`NotPending`). Neither changes anything.
#[test]
fn recheck_c_resolve_refuses_a_creation_still_waiting() {
    let env = Env::new();
    let value = 5 * ED;
    let mid = env.send_gas(CREATOR, "CreateFungibleProgram", init("Pepe", "PEPE", CREATOR), 100 * GIGA, value);
    // Only the creation message runs; the token's constructor stays queued.
    let mut allowance = GIGA;
    loop {
        let res = env.sys.run_next_block_with_allowance(allowance);
        if !res.gas_burned.is_empty() {
            assert!(res.gas_burned.contains_key(&mid) && res.gas_burned.len() == 1);
            break;
        }
        allowance += GIGA / 4;
        assert!(allowance < 30 * GIGA);
    }
    let token = env.sys.last_program().expect("the token program exists, its constructor queued").id();
    assert_ne!(token, env.factory);
    // (No query here: a query runs a block, and the constructor with it.)
    // Queued behind the constructor: it runs before the constructor's reply wakes the creation.
    let early = env.send_gas(OTHER, "ResolveSpawn", token, 100 * GIGA, 0);
    let unknown = env.send_gas(OTHER, "ResolveSpawn", ActorId::from(424_242u64), 100 * GIGA, 0);
    let blank = || Settled { ok: None, reply: vec![], events: vec![], tokens: vec![], failed: false, burned: 0 };
    let (mut s, mut e, mut u) = (blank(), blank(), blank());
    for _ in 0..10 {
        let res = env.sys.run_next_block();
        env.absorb(&res, mid, &mut s);
        env.absorb(&res, early, &mut e);
        env.absorb(&res, unknown, &mut u);
        if s.ok.is_some() && e.ok.is_some() && u.ok.is_some() {
            break;
        }
    }
    assert_eq!(s.ok, Some(true));
    assert_eq!(s.address(), token, "the creation settled itself");
    assert!(matches!(s.events.as_slice(), [Ev::MemeCreated { meme_id: 1, .. }]), "{:?}", s.events);
    for (r, err) in [(&e, "SpawnInFlight"), (&u, "NotPending")] {
        assert_eq!(r.ok, Some(false), "{err}");
        assert!(r.text().contains(err), "expected {err}, got {}", r.text());
    }
    assert_eq!(env.query::<u64>("MemNumber", ()), 1, "listed once");
    assert_eq!(env.query::<Option<(ActorId, u128, bool, Option<bool>)>>("PendingSpawn", token), None);
}

/// A code id that does not exist. Was: an admin could set one at any time with `UpdateCodeId`
/// (RCC-14). Now `UpdateCodeId` is gone and the code id is the constructor's; a factory deployed
/// with a code id that names no code refunds every creator in full and frees the name.
#[test]
fn recheck_c_unknown_code_id() {
    let env = Env::new();
    assert!(!env.factory(ADMIN, "UpdateCodeId", CodeId::from([9u8; 32]), 0).ok, "UpdateCodeId is gone");
    assert_eq!(env.query::<CodeId>("MemeCodeId", ()), env.vft_code);
    drop(env);
    let env = Env::with(|c| c.meme_code_id = CodeId::from([9u8; 32]));
    let (before, factory_before) = (env.balance(CREATOR), env.factory_balance());
    let value = 4 * ED;
    let mid = env.send_gas(CREATOR, "CreateFungibleProgram", init("Pepe", "PEPE", CREATOR), 100 * GIGA, value);
    let s = env.settle(mid, 120);
    println!("RECHECK unknown code id: ok {:?} events {:?} failed {}", s.ok, s.events, s.failed);
    assert_eq!(s.ok, Some(true));
    assert!(matches!(s.events.as_slice(), [Ev::SpawnFailed { refunded, .. }] if *refunded == value));
    assert!(before - env.balance(CREATOR) < value, "refunded: the creator paid gas only");
    assert_eq!(env.factory_balance(), factory_before);
    assert!(!env.query::<bool>("NameTaken", "Pepe".to_string()));
}

/// Largest metadata the rules allow (64-byte name, 500 four-byte characters, six 256-byte links)
/// against the gas the live factory gives the constructor (15 Ggas).
#[test]
fn recheck_c_largest_metadata_fits_the_constructor_gas() {
    let env = Env::new();
    let program = env.sys.get_program(env.factory).unwrap();
    let big = big_init(CREATOR);
    println!("RECHECK largest Init is {} bytes", big.encode().len());
    let mid = program.send_bytes_with_value(CREATOR, encode_call("MemeFactory", "CreateFungibleProgram", &big), ED);
    let res = env.sys.run_next_block();
    let total: u64 = res.gas_burned.values().sum();
    let own = res.gas_burned.get(&mid).copied().unwrap_or(0);
    let out = outcome(&res, mid, env.factory, "MemeFactory", "CreateFungibleProgram");
    println!("RECHECK largest metadata: ok {} address {:?}; factory message burned {own}, everything in the block {total}", out.ok, out.decode::<ActorId>());
    assert_ne!(out.decode::<ActorId>(), ActorId::zero(), "largest allowed metadata cannot be created with 15 Ggas");
}

/// RCC-08, inverted. Was: a name or symbol could be reserved for good by anyone for gas only:
/// create the token with exactly the deposit, then `Kill` it with yourself as inheritor, and the
/// deposit came back while the name stayed taken. Now the token has no `Kill` (owners' decision
/// OD-6): the call is refused, the program lives on, and its deposit stays with it. The name is
/// taken while the token is listed. G4: `RemoveMeme` frees it, so the admin can give a squatted
/// name back (creating one still costs only the existential deposit and gas: accepted residual).
#[test]
fn recheck_c_a_name_is_squatted_for_gas_only() {
    let env = Env::new();
    let before = env.balance(OTHER);
    let out = env.create(OTHER, &init("Pepe", "PEPE", OTHER), ED);
    let token = created_address(&out);
    let after_create = env.balance(OTHER);
    let kill = env.call(token, OTHER, "Vft", "Kill", actor(OTHER), 0);
    assert!(!kill.ok, "Kill still exists");
    env.sys.run_to_block(env.sys.block_height() + 2);
    let after_kill = env.balance(OTHER);
    println!("RECHECK RCC-08: create cost {} planck, the refused Kill cost {} planck of gas", before - after_create, after_create - after_kill);
    assert!(after_kill <= after_create, "no deposit came back");
    assert!(env.sys.is_active_program(token), "the token program lives on");
    assert_eq!(env.sys.balance_of(token), ED, "its deposit stays with it");
    assert!(env.query::<bool>("NameTaken", "Pepe".to_string()));
    assert_eq!(env.query::<Vec<(u64, ActorId)>>("IdToAddress", ()), vec![(1, token)], "a live program is listed");
    for (name, symbol, key) in [("Pepe", "PEPE2", "NameTaken"), ("Pepe Coin", "PPC", "NameTaken"), ("Frog", "PEPE", "SymbolTaken"), ("Frog", "P3P3", "SymbolTaken")] {
        env.create(CREATOR, &init(name, symbol, CREATOR), ED).assert_err(key);
    }
    // G4 (RCC-08): the admin delists it and the name and symbol are free again (was: taken for
    // good, because the token exists). The squatter's token lives on, unlisted.
    env.factory(ADMIN, "RemoveMeme", 1u64, 0).decode::<()>();
    assert!(!env.query::<bool>("NameTaken", "Pepe".to_string()));
    assert!(!env.query::<bool>("SymbolTaken", "PEPE".to_string()));
    let honest = env.create(CREATOR, &init("Pepe", "PEPE", CREATOR), ED);
    let second = created_address(&honest);
    assert_ne!(second, token);
    assert_eq!(env.query::<Option<u64>>("MemeIdOf", second), Some(2));
    assert_eq!(env.query::<Option<u64>>("MemeIdOf", token), None, "the delisted token is not the name's holder");
    assert!(env.sys.is_active_program(token));
}

/// RCC-09, inverted. Was: the factory checked name, links and description only at creation, and
/// the token let its admin replace description, image and links afterwards with no check. Now the
/// token's setters apply the same rules (`tokenator-names`); valid changes still go through.
#[test]
fn recheck_c_metadata_rules_are_bypassed_after_creation() {
    let env = Env::new();
    let token = created_address(&env.create(CREATOR, &init("Pepe", "PEPE", CREATOR), ED));
    // Refused at creation ...
    let mut bad = init("Frog", "FROG", CREATOR);
    bad.external_links.image = "javascript:alert(document.domain)".into();
    env.create(CREATOR, &bad, ED).assert_err("BadLink");
    let mut bad = init("Frog", "FROG", CREATOR);
    bad.description = "safe \u{202E}txt.exe".into();
    env.create(CREATOR, &bad, ED).assert_err("BadDescription");
    // ... and now refused one message later too.
    let image = "javascript:alert(document.domain)".to_string();
    env.call(token, CREATOR, "Vft", "ChangeImageLink", image, 0).assert_err("BadLink");
    let description = format!("<img src=x onerror=alert(1)>\u{202E}\u{200B}{}", "\u{0E47}".repeat(2_000));
    env.call(token, CREATOR, "Vft", "ChangeDescription", description, 0).assert_err("BadDescription");
    let links = OldExternalLinks {
        image: "http://127.0.0.1/track.gif".into(),
        website: Some("https://tokenator.club@evil.example/claim".into()),
        telegram: Some("javascript:alert(1)".into()),
        twitter: Some("data:text/html,<script>alert(1)</script>".into()),
        discord: Some("x".repeat(100_000)),
        tokenomics: Some("\u{202E}".into()),
    };
    env.call(token, CREATOR, "Vft", "ChangeExternalLinks", links.clone(), 0).assert_err("BadLink");
    // One bad field is enough.
    let mut one_bad = init("Frog", "FROG", CREATOR).external_links;
    one_bad.discord = Some(format!("https://example.com/{}", "a".repeat(300)));
    env.call(token, CREATOR, "Vft", "ChangeExternalLinks", one_bad, 0).assert_err("LinkTooLong");
    let mut one_bad = init("Frog", "FROG", CREATOR).external_links;
    one_bad.telegram = Some("https://evil.example/join".into());
    env.call(token, CREATOR, "Vft", "ChangeExternalLinks", one_bad, 0).assert_err("BadLink");
    assert_eq!(env.token_query::<String>(token, "Description", ()), "A Classic token");
    assert_eq!(env.token_query::<OldExternalLinks>(token, "ExternalLinks", ()), init("Pepe", "PEPE", CREATOR).external_links);
    // Valid changes pass, with the events the indexer applies.
    assert!(env.call(token, CREATOR, "Vft", "ChangeDescription", "We \u{2764}\u{FE0F} Vara".to_string(), 0).ok);
    let mut good = init("Frog", "FROG", CREATOR).external_links;
    good.telegram = Some("https://t.me/pepe".into());
    assert!(env.call(token, CREATOR, "Vft", "ChangeExternalLinks", good.clone(), 0).ok);
    assert!(env.call(token, CREATOR, "Vft", "ChangeImageLink", "https://example.com/pepe.png".to_string(), 0).ok);
    good.image = "https://example.com/pepe.png".into();
    assert_eq!(env.token_query::<OldExternalLinks>(token, "ExternalLinks", ()), good);
    // Only the admin may change them, as before.
    env.call(token, OTHER, "Vft", "ChangeDescription", "x".to_string(), 0).assert_err("Not admin");
}

/// M-12 on the new factory's tokens: the creator still mints up to the cap it chose, burns any
/// holder's balance and kills the token. Nothing on-chain changed; the page discloses it.
#[test]
fn recheck_c_m12_creator_powers_are_unchanged_on_new_classic_tokens() {
    let env = Env::new();
    let mut pepe = init("Pepe", "PEPE", CREATOR);
    pepe.max_supply = U256::MAX;
    let token = created_address(&env.create(CREATOR, &pepe, ED));
    assert!(env.call(token, CREATOR, "Vft", "Transfer", (actor(HOLDER), tokens(400)), 0).decode::<bool>());
    // Unbounded mint.
    assert!(env.call(token, CREATOR, "Vft", "Mint", (actor(CREATOR), U256::MAX - tokens(1_000)), 0).decode::<bool>());
    assert_eq!(env.token_query::<U256>(token, "TotalSupply", ()), U256::MAX);
    // Burn of a holder who never approved anything.
    assert!(env.call(token, CREATOR, "Vft", "Burn", (actor(HOLDER), tokens(400)), 0).decode::<bool>());
    assert_eq!(env.token_query::<U256>(token, "BalanceOf", actor(HOLDER)), U256::zero());
    // A second, quiet admin; the factory's record still shows only the first.
    assert!(env.call(token, CREATOR, "Vft", "GrantAdminRole", actor(OTHER), 0).ok);
    assert!(env.call(token, CREATOR, "Vft", "GrantMinterRole", actor(OTHER), 0).ok);
    let coins = env.query::<Vec<(ActorId, Vec<(u64, OldMemeRecord)>)>>("MemeCoins", ());
    assert_eq!(coins[0].1[0].1.admins, vec![actor(CREATOR)], "MemeCoins never follows role changes");
    // Kill: was possible; the token has no `Kill` any more (RCC-08, OD-6).
    assert!(!env.call(token, OTHER, "Vft", "Kill", actor(OTHER), 0).ok);
    env.sys.run_to_block(env.sys.block_height() + 2);
    assert!(env.sys.is_active_program(token));
    println!("RECHECK M-12 new Classic token: unbounded mint, burn-any and a second admin still work for the creator (accepted, M-12); Kill is gone; roles are capped at 16");
}

/// Shapes the factory does not check: any `decimals`, a zero or foreign `admin_id`, a zero cap.
#[test]
fn recheck_c_unchecked_init_fields() {
    let env = Env::new();
    let mut odd = init("Odd One", "ODD1", CREATOR);
    odd.decimals = 255;
    let token = created_address(&env.create(CREATOR, &odd, ED));
    assert_eq!(env.token_query::<u8>(token, "Decimals", ()), 255);
    // The caller is recorded as creator, somebody else holds every role and the supply.
    let other = created_address(&env.create(CREATOR, &init("Odd Two", "ODD2", HOLDER), ED));
    assert_eq!(env.token_query::<Vec<ActorId>>(other, "Admins", ()), vec![actor(HOLDER)]);
    assert_eq!(env.token_query::<U256>(other, "BalanceOf", actor(CREATOR)), U256::zero());
    let coins = env.query::<Vec<(ActorId, Vec<(u64, OldMemeRecord)>)>>("MemeCoins", ());
    assert_eq!(coins.len(), 1, "both are listed under the caller");
    // Zero admin: the supply goes to the zero address and nobody holds a role.
    let mut zero = init("Odd Three", "ODD3", CREATOR);
    zero.admin_id = ActorId::zero();
    let z = created_address(&env.create(CREATOR, &zero, ED));
    assert_eq!(env.token_query::<U256>(z, "BalanceOf", ActorId::zero()), tokens(1_000));
    // Zero supply and zero cap.
    let mut empty = init("Odd Four", "ODD4", CREATOR);
    empty.initial_supply = U256::zero();
    empty.max_supply = U256::zero();
    created_address(&env.create(CREATOR, &empty, ED));
    println!("RECHECK unchecked Init fields: decimals 255, foreign admin, zero admin, zero cap all accepted");
}

/// RCE-07 (producer side). Was: a token's admin, minter or burner list grew without bound, and
/// the indexer stored every holder (`Coin.admins`). Now a role is held by at most 16 accounts
/// (`MAX_ROLE_HOLDERS`), so the list the indexer keeps is bounded at the source. The creator
/// holds the admin role; 15 more fit, the 17th is refused; a freed place can be taken again.
#[test]
fn s3_rce07_a_role_holds_at_most_16_accounts() {
    let env = Env::new();
    let token = created_address(&env.create(CREATOR, &init("Pepe", "PEPE", CREATOR), ED));
    for role in ["Admin", "Minter", "Burner"] {
        let grant = format!("Grant{role}Role");
        let revoke = format!("Revoke{role}Role");
        let holders = env.token_query::<Vec<ActorId>>(token, &format!("{role}s"), ()).len() as u64;
        for i in holders..16 {
            assert!(env.call(token, CREATOR, "Vft", &grant, actor(50_000 + i), 0).ok, "{role} {i}");
        }
        assert_eq!(env.token_query::<Vec<ActorId>>(token, &format!("{role}s"), ()).len(), 16, "{role}");
        env.call(token, CREATOR, "Vft", &grant, actor(60_000), 0).assert_err("TooManyRoleHolders");
        assert!(env.call(token, CREATOR, "Vft", &grant, actor(50_015), 0).ok, "a holder may be granted again (no-op)");
        assert!(env.call(token, CREATOR, "Vft", &revoke, actor(50_015), 0).ok);
        assert!(env.call(token, CREATOR, "Vft", &grant, actor(60_000), 0).ok, "a freed place can be taken");
    }
}

/// Constructor and admin model, inverted (RCC-14). Was: no admin at all and zero constructor gas
/// were accepted, and any one admin could remove the others and repoint the code at once. Now
/// the constructor wants one admin (and optionally a nominee) and gas within its bounds; there is
/// no `RemoveAdminFromFactory` and no `UpdateCodeId`. Unchanged (Info, not in the fix plan): a
/// value attached to a query stays in the factory.
#[test]
fn recheck_c_constructor_and_admin_model() {
    let refused = |edit: &dyn Fn(&mut InitConfigFactory)| {
        let sys = System::new();
        sys.mint_to(ADMIN, 100 * UNITS);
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
        sys.run_next_block().failed.contains(&mid)
    };
    assert!(refused(&|c| {
        c.factory_admin_account = vec![];
        c.gas_for_program = 0;
    }));
    assert!(refused(&|c| c.factory_admin_account = vec![]), "an admin-less factory");
    assert!(refused(&|c| c.gas_for_program = 0), "zero constructor gas");
    assert!(refused(&|c| c.factory_admin_account = vec![actor(ADMIN), actor(OTHER), actor(HOLDER)]), "several admins");

    // One admin, so nobody removes anybody, and nobody repoints the code.
    let env = Env::with(|c| c.factory_admin_account = vec![actor(ADMIN), actor(OTHER)]);
    for who in [ADMIN, OTHER] {
        assert!(!env.factory(who, "RemoveAdminFromFactory", actor(ADMIN), 0).ok);
        assert!(!env.factory(who, "UpdateCodeId", CodeId::from([3u8; 32]), 0).ok);
        assert!(!env.factory(who, "AddAdminToFactory", actor(HOLDER), 0).ok);
    }
    assert_eq!(env.query::<Vec<ActorId>>("Admins", ()), vec![actor(ADMIN)]);
    assert_eq!(env.query::<CodeId>("MemeCodeId", ()), env.vft_code);
    // Value sent with a query stays in the factory (Info, unchanged).
    let factory_before = env.factory_balance();
    assert!(env.factory(CREATOR, "MemNumber", (), 3 * UNITS).ok);
    assert_eq!(env.factory_balance(), factory_before + 3 * UNITS, "value attached to a query is kept");
}

/// Value paths that the team's tests do not cover: several creations in one block, a large
/// excess, and the factory's own balance staying level through all of them.
#[test]
fn recheck_c_value_paths_in_one_block() {
    let env = Env::new();
    let factory_before = env.factory_balance();
    let program = env.sys.get_program(env.factory).unwrap();
    let mut mids = Vec::new();
    let before: Vec<u128> = [CREATOR, OTHER, HOLDER].iter().map(|u| env.balance(*u)).collect();
    for (i, who) in [CREATOR, OTHER, HOLDER].into_iter().enumerate() {
        let (name, symbol) = unique(i as u32);
        let value = ED + i as u128 * 1_000 * UNITS;
        mids.push((who, value, program.send_bytes_with_value(who, encode_call("MemeFactory", "CreateFungibleProgram", init(&name, &symbol, who)), value)));
    }
    // A fourth with a symbol already in flight in this block.
    let dup = program.send_bytes_with_value(HOLDER, encode_call("MemeFactory", "CreateFungibleProgram", init("Other Name", &unique(0).1, HOLDER)), 7 * ED);
    let res = env.sys.run_next_block();
    for (_, _, mid) in &mids {
        created_address(&outcome(&res, *mid, env.factory, "MemeFactory", "CreateFungibleProgram"));
    }
    outcome(&res, dup, env.factory, "MemeFactory", "CreateFungibleProgram").assert_err("SymbolTaken");
    env.sys.run_to_block(env.sys.block_height() + 2);
    assert_eq!(env.factory_balance(), factory_before, "the factory's balance is level");
    for (i, who) in [CREATOR, OTHER].into_iter().enumerate() {
        let paid = before[i] - env.balance(who);
        assert!((ED..ED + UNITS).contains(&paid), "{who} paid {paid}: one deposit and gas, whatever was attached");
    }
    assert_eq!(env.query::<u64>("MemNumber", ()), 3);
    println!("RECHECK three creations and one refusal in one block: factory balance level, excess returned");
}

/// RCC-10. `MemeCoins` and `IdToAddress` return the whole table. Measures what a query costs as
/// the table grows, with the cheapest records an attacker can make. Inverted (S3): the live
/// interface's whole-table queries still grow (kept for their consumers), and the bounded ones
/// the frontend now uses (`AddressOf`, `MemeIdOf`, `MemeCoinsPage`) stay flat. A record no longer
/// costs gas only (RCC-08 inverted: no `Kill`, the deposit stays in the token). The plan's
/// 25 000-token point runs with `RECHECK_RCC10_TOKENS=25000`.
#[test]
fn recheck_c_whole_table_queries_grow_without_bound() {
    let env = Env::new();
    let program = env.sys.get_program(env.factory).unwrap();
    let mut created = 0u32;
    let mut points = Vec::new();
    let mut costliest = (0u64, 0u32);
    let mut bounded: Vec<(u32, [u64; 3])> = Vec::new();
    let mut targets = vec![250u32, 500, 1_000, 2_000];
    if let Some(n) = std::env::var("RECHECK_RCC10_TOKENS").ok().and_then(|v| v.parse::<u32>().ok()).filter(|n| *n > 2_000) {
        targets.push(n);
    }
    let mut first_token = None;
    for target in targets {
        while created < target {
            // 20 creations a block, each by a different account so `MemeCoins` grows by a key each.
            let mut mids = Vec::new();
            for _ in 0..20 {
                let who = 100_000 + created as u64;
                env.sys.mint_to(who, 100 * UNITS);
                let (name, symbol) = unique(created);
                let mut i = init(&name, &symbol, who);
                i.name = format!("{name}{}", "z".repeat(64 - name.len()));
                mids.push(program.send_bytes_with_value(who, encode_call("MemeFactory", "CreateFungibleProgram", i), ED));
                created += 1;
            }
            let mut ok = 0;
            for _ in 0..4 {
                let res = env.sys.run_next_block();
                ok += mids.iter().filter(|m| res.succeed.contains(m)).count();
                // The costliest creation message so far: a table that has to grow after the await
                // is paid for by the continuation (`reserve(1)` covers one concurrent creator).
                for m in &mids {
                    let burned = res.gas_burned.get(m).copied().unwrap_or(0);
                    if burned > costliest.0 {
                        costliest = (burned, created);
                    }
                }
                if ok == mids.len() {
                    break;
                }
            }
            assert_eq!(ok, mids.len(), "creations failed at {created}");
        }
        // Past about 20 000 tokens `MemeCoins` no longer fits a block (the point of RCC-10): from
        // there only the bounded queries are measured.
        let whole_table_fits = created <= 20_000;
        let mut row = vec![created as u64];
        for method in ["MemeCoins", "IdToAddress", "MemNumber"].into_iter().filter(|_| whole_table_fits) {
            let mid = program.send_bytes(ADMIN, encode_call("MemeFactory", method, ()));
            let res = env.sys.run_next_block();
            assert!(res.succeed.contains(&mid), "{method} failed at {created} tokens");
            let size = res.log().iter().find(|l| l.reply_to() == Some(mid)).unwrap().payload().len();
            row.push(res.gas_burned[&mid]);
            row.push(size as u64);
        }
        if whole_table_fits {
            println!(
                "RECHECK RCC-10 tokens {:>5}: MemeCoins {:>14} gas / {:>8} bytes; IdToAddress {:>13} gas / {:>7} bytes; MemNumber {} gas",
                row[0], row[1], row[2], row[3], row[4], row[5]
            );
            points.push(row);
        }
        let first = *first_token.get_or_insert_with(|| env.query::<Option<ActorId>>("AddressOf", 1u64).expect("token 1"));
        let mut gas = [0u64; 3];
        for (i, payload) in [
            encode_call("MemeFactory", "AddressOf", created as u64 / 2),
            encode_call("MemeFactory", "MemeIdOf", first),
            encode_call("MemeFactory", "MemeCoinsPage", (created as u64 / 2, 100u32)),
        ]
        .into_iter()
        .enumerate()
        {
            let mid = program.send_bytes(ADMIN, payload);
            let res = env.sys.run_next_block();
            assert!(res.succeed.contains(&mid));
            gas[i] = res.gas_burned[&mid];
        }
        println!("RECHECK RCC-10 tokens {created:>5}: AddressOf {} gas, MemeIdOf {} gas, MemeCoinsPage(100) {} gas", gas[0], gas[1], gas[2]);
        bounded.push((created, gas));
    }
    // Bounded: each query stays under 10 Ggas at any size and within 1.5 times its smallest
    // measurement; only the B-tree depth grows, logarithmically (measured: MemeCoinsPage(100) 6.1
    // Ggas at 260 tokens, 7.0 at 2 000, 7.6 at 25 000; MemeCoins grows by about 35 Mgas a token).
    for i in 0..3 {
        let (lo, hi) = (bounded.iter().map(|b| b.1[i]).min().unwrap(), bounded.iter().map(|b| b.1[i]).max().unwrap());
        assert!(hi < 10 * GIGA && hi <= lo + lo / 2, "bounded query {i} grew from {lo} to {hi} gas");
    }
    println!("RECHECK costliest creation message among {created} (20 concurrent per block): {} gas, near token {}", costliest.0, costliest.1);
    let (a, b) = (&points[points.len() - 2], &points[points.len() - 1]);
    let per_token_gas = (b[1] - a[1]) / (b[0] - a[0]);
    let per_token_bytes = (b[2] - a[2]) / (b[0] - a[0]);
    println!(
        "RECHECK RCC-10 MemeCoins: {per_token_gas} gas and {per_token_bytes} bytes per token => 750 Ggas block limit at about {} tokens, 8 MiB reply limit at about {} tokens",
        750 * GIGA / per_token_gas,
        8 * 1024 * 1024 / per_token_bytes
    );
}

/// What a creation costs as the tables grow, one creation per block. `one creator`: only the
/// name and symbol sets grow (before the await) and the creator's own record list (after it).
#[test]
fn recheck_c_table_growth_costs() {
    let env = Env::new();
    let program = env.sys.get_program(env.factory).unwrap();
    env.sys.mint_to(77_000u64, 1_000_000 * UNITS);
    let mut usual = 0u64;
    for n in 0..2_100u32 {
        let (name, symbol) = unique(n);
        let mid = program.send_bytes_with_value(77_000u64, encode_call("MemeFactory", "CreateFungibleProgram", init(&name, &symbol, 77_000)), ED);
        let res = env.sys.run_next_block();
        assert!(res.succeed.contains(&mid), "creation {n} failed");
        let burned = res.gas_burned[&mid];
        if n == 100 {
            usual = burned;
        }
        if n > 100 && burned > usual + usual / 2 {
            println!("RECHECK growth (one creator) creation #{}: {} gas (usual {})", n + 1, burned, usual);
        }
    }
}

/// RCC-06. `CreateFungibleProgram` reserves room in the creators table for ONE new creator
/// before the await (`st.meme_coins.reserve(1)`), "so the bookkeeping after the await cannot run
/// out of gas on a rehash". Two first-time creators in flight at once both see the same free
/// slot. The first continuation takes it; the second has to grow the table AFTER the await, on
/// whatever gas its creator's limit left. With the limit the frontend uses (estimate + 10 %) that
/// continuation runs out of gas: the token exists, but the factory keeps the WHOLE attached
/// value (it has no way to pay it out later), sends no event, lists nothing, and the name and
/// symbol stay reserved for good.
fn concurrent_first_time_creators_at(boundary: u32) -> bool {
    let env = Env::new();
    let program = env.sys.get_program(env.factory).unwrap();
    env.sys.mint_to(77_000u64, 1_000_000 * UNITS);
    let mut n = 0u32;
    let create = |who: u64, n: u32, gas: Option<u64>, value: u128| {
        let (name, symbol) = unique(n);
        let payload = encode_call("MemeFactory", "CreateFungibleProgram", init(&name, &symbol, who));
        match gas {
            Some(gas) => program.send_bytes_with_gas(who, payload, gas, value),
            None => program.send_bytes_with_value(who, payload, value),
        }
    };
    // 300 tokens by one creator first, so the name and symbol sets are nowhere near a boundary
    // of their own when the creators table is.
    for _ in 0..15 {
        let mids: Vec<_> = (0..20).map(|i| create(77_000, n + i, None, ED)).collect();
        n += 20;
        let res = env.sys.run_next_block();
        assert!(mids.iter().all(|m| res.succeed.contains(m)));
    }
    // Creators up to one below the table's capacity (7/8 of a power of two): 20 a block, then
    // one a block for the last stretch so the count is exact.
    let mut creators = 1u32;
    while creators < boundary - 1 {
        let batch = if boundary - 1 - creators > 40 { 20 } else { 1 };
        let mids: Vec<_> = (0..batch)
            .map(|i| {
                let who = 100_000 + (creators + i) as u64;
                env.sys.mint_to(who, 100 * UNITS);
                create(who, n + i, None, ED)
            })
            .collect();
        n += batch;
        creators += batch;
        // A full block may carry some over to the next one (S3: the tables are B-trees now, and a
        // creation costs a little more as they grow): wait for every message, none may fail.
        let mut open: Vec<_> = mids;
        for _ in 0..5 {
            let res = env.sys.run_next_block();
            assert!(!open.iter().any(|m| res.failed.contains(m)), "setup creation failed at {creators} creators");
            open.retain(|m| !res.succeed.contains(m));
            if open.is_empty() {
                break;
            }
        }
        assert!(open.is_empty(), "setup creation not processed at {creators} creators");
    }
    assert_eq!(env.query::<Vec<(u64, ActorId)>>("IdToAddress", ()).len() as u32, 300 + boundary - 2);
    // What a creation costs right now (an existing creator, so the table is not touched).
    let control = create(77_000, n, None, ED);
    n += 1;
    let res = env.sys.run_next_block();
    assert!(res.succeed.contains(&control));
    let burned = res.gas_burned[&control];
    // The frontend's limit: `calculateGas(true, 10)`, the estimate plus 10 %. The estimate is the
    // constructor gas, the reply deposit, gstd's system reserve and the message's own execution.
    let estimate = GAS_FOR_PROGRAM + MIN_GAS_FOR_REPLY_DEPOSIT + 10 * GIGA + burned;
    let limit = estimate / 100 * 110;

    let (attacker, victim) = (500_001u64, 500_002u64);
    env.sys.mint_to(attacker, 100 * UNITS);
    env.sys.mint_to(victim, 1_000 * UNITS);
    let value = 50 * UNITS;
    let (victim_before, factory_before) = (env.balance(victim), env.factory_balance());
    let first = create(attacker, n, None, ED);
    let (victim_name, victim_symbol) = unique(n + 1);
    let second = create(victim, n + 1, Some(limit), value);
    let mut s = Settled { ok: None, reply: vec![], events: vec![], tokens: vec![], failed: false, burned: 0 };
    let res = env.sys.run_next_block();
    assert!(res.succeed.contains(&first), "the first creator's message failed");
    env.absorb(&res, second, &mut s);
    env.sys.run_to_block(env.sys.block_height() + 2);
    let kept = env.factory_balance() as i128 - factory_before as i128;
    let lost = victim_before - env.balance(victim);
    println!(
        "RECHECK RCC-06 at {} creators: usual creation burns {burned}, frontend limit {limit}; second creator's message burned {} and replied ok={:?} {:?}",
        boundary - 1,
        s.burned,
        s.ok,
        if s.ok == Some(false) { s.text() } else { String::new() }
    );
    let trapped = s.ok == Some(false);
    if trapped {
        let token = *s.tokens.last().expect("the victim's token was created");
        println!("RECHECK RCC-06 victim's token {token:?} exists (admins {:?}); factory kept {kept} of the {value} attached; victim is down {lost}", env.token_query::<Vec<ActorId>>(token, "Admins", ()));
        assert_eq!(kept, (value - ED) as i128, "the factory keeps everything but the token's deposit");
        assert!(lost >= value);
        assert!(s.events.iter().all(|e| !matches!(e, Ev::MemeCreated { meme_address, .. } if *meme_address == token)), "no MemeCreated for the victim's token");
        assert!(env.query::<Vec<(u64, ActorId)>>("IdToAddress", ()).iter().all(|(_, a)| *a != token), "not listed");
        assert!(env.query::<bool>("NameTaken", victim_name.clone()) && env.query::<bool>("SymbolTaken", victim_symbol.clone()));
        env.create(victim, &init(&victim_name, &victim_symbol, victim), ED).assert_err("NameTaken");
        println!("RECHECK RCC-06 name {victim_name:?} and symbol {victim_symbol:?} are reserved for good; no event, no record");
    } else {
        assert!(kept == 0, "factory balance moved by {kept}");
    }
    trapped
}

#[test]
fn recheck_c_rcc06_second_concurrent_first_time_creator_traps_after_the_spawn() {
    // RCC-06, inverted. Was: from 7 168 creators the second first-time creator in flight trapped
    // after its spawn, and the factory kept its value and burned its name. Now the creation is
    // recorded before the await and every table is a B-tree: no boundary, no trap.
    for boundary in [3_584u32, 7_168, 14_336] {
        let trapped = concurrent_first_time_creators_at(boundary);
        println!("RECHECK RCC-06 creators table boundary {boundary}: second creator trapped after the spawn = {trapped}");
        assert!(!trapped, "RCC-06 still reproduces at {boundary} creators");
    }
}
