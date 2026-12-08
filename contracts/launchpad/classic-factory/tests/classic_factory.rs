//! gtests for the new Classic factory (owners' decision 2026-12-04 on M-12, P3-10 and P3-11).
//!
//! The factory spawns the curve token's code (`tokenator_vft`, constructor `New`). Every message is
//! sent as raw bytes and decoded with types written here from the live interface
//! (`indexer/assets/meme-factory.idl`), so the tests also check the wire format consumers rely on.

use classic_factory_app::{
    FactoryChange, InitConfigFactory, ADMIN_DELAY_BLOCKS, ADMIN_GRACE_BLOCKS, MAX_GAS_SETTING, MIN_GAS_FOR_REPLY_DEPOSIT, NOMINATION_BLOCKS,
};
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

    /// Runs empty blocks until the next message executes in block `height`.
    fn advance_to(&self, height: u32) {
        if self.sys.block_height() < height {
            self.sys.run_to_block(height);
        }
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

// ------------------------------------------------------------------ tests

/// The token is the curve token's code with constructor `New`: the creator holds the initial
/// supply and every role, transfers are open, and `MemeCreated` decodes with the live IDL's
/// types. The factory keeps exactly the deposit it paid for the new program and returns the
/// rest of the attached value with the reply.
#[test]
fn creates_a_token_for_the_creator_and_returns_the_excess_value() {
    let env = Env::new();
    let (creator_before, factory_before) = (env.balance(CREATOR), env.factory_balance());
    let pepe = init("Pepe", "PEPE", CREATOR);

    let out = env.create(CREATOR, &pepe, 3 * ED);
    let token = created_address(&out);

    assert_eq!(out.events, vec![Ev::MemeCreated { meme_id: 1, meme_address: token, init: pepe.clone() }]);
    assert_paid(creator_before, env.balance(CREATOR), &out, ED, "the creator pays one deposit");
    assert_eq!(env.factory_balance(), factory_before, "the factory keeps nothing");
    assert_eq!(env.sys.balance_of(token), ED, "the deposit went to the new program");

    let creator = vec![actor(CREATOR)];
    assert_eq!(env.token_query::<U256>(token, "BalanceOf", actor(CREATOR)), tokens(1_000));
    assert_eq!(env.token_query::<U256>(token, "TotalSupply", ()), tokens(1_000));
    assert_eq!(env.token_query::<U256>(token, "MaxSupply", ()), tokens(1_000_000));
    assert_eq!(env.token_query::<String>(token, "Name", ()), "Pepe");
    assert_eq!(env.token_query::<String>(token, "Symbol", ()), "PEPE");
    assert_eq!(env.token_query::<u8>(token, "Decimals", ()), 18);
    assert_eq!(env.token_query::<Vec<ActorId>>(token, "Admins", ()), creator);
    assert_eq!(env.token_query::<Vec<ActorId>>(token, "Minters", ()), creator);
    assert_eq!(env.token_query::<Vec<ActorId>>(token, "Burners", ()), creator);
    assert!(!env.token_query::<bool>(token, "TransfersLocked", ()));

    assert_eq!(env.query::<u64>("MemNumber", ()), 1);
    assert_eq!(env.query::<Vec<(u64, ActorId)>>("IdToAddress", ()), vec![(1, token)]);
    let record = OldMemeRecord {
        name: "Pepe".into(),
        symbol: "PEPE".into(),
        decimals: 18,
        meme_program_id: token,
        admins: creator.clone(),
    };
    assert_eq!(env.query::<Vec<(ActorId, Vec<(u64, OldMemeRecord)>)>>("MemeCoins", ()), vec![(actor(CREATOR), vec![(1, record)])]);
    assert!(env.query::<bool>("NameTaken", "PEPE coin".to_string()));
    assert!(env.query::<bool>("SymbolTaken", "PEP3".to_string()));
    assert!(!env.query::<bool>("NameTaken", "Frog".to_string()));

    // Exactly the deposit is enough, and nothing is returned then.
    let factory_before = env.factory_balance();
    let out = env.create(OTHER, &init("Frog", "FROG", OTHER), ED);
    created_address(&out);
    assert_eq!(env.factory_balance(), factory_before);
}

/// P3-11: names are unique up to look-alikes and filler words, symbols are unique too, and a
/// refused creator gets the whole attached value back.
#[test]
fn look_alike_names_and_taken_symbols_are_refused_and_refunded() {
    let env = Env::new();
    created_address(&env.create(CREATOR, &init("Pepe", "PEPE", CREATOR), ED));

    for (name, symbol, key) in [
        ("PEPE", "AAA", "NameTaken"),
        ("P3pe Coin", "BBB", "NameTaken"),
        ("The Real Pepe", "CCC", "NameTaken"),
        ("pepe-official", "DDD", "NameTaken"),
        ("Frog", "PEPE", "SymbolTaken"),
        ("Frog", "pep3", "SymbolTaken"),
    ] {
        let (before, factory_before) = (env.balance(OTHER), env.factory_balance());
        let out = env.create(OTHER, &init(name, symbol, OTHER), 5 * ED);
        out.assert_err(key);
        assert_eq!(env.balance(OTHER), before - out.spent, "{name}/{symbol}: value not refunded");
        assert_eq!(env.factory_balance(), factory_before);
        assert!(out.events.is_empty());
    }
    assert_eq!(env.query::<u64>("MemNumber", ()), 1);
}

/// Two creations with look-alike names in one block: the second is refused while the first is
/// still waiting for its token's constructor.
#[test]
fn a_name_is_taken_while_its_spawn_is_in_flight() {
    let env = Env::new();
    let program = env.sys.get_program(env.factory).unwrap();
    let first = program.send_bytes_with_value(CREATOR, encode_call("MemeFactory", "CreateFungibleProgram", init("Moon Cat", "MCAT", CREATOR)), ED);
    let second = program.send_bytes_with_value(OTHER, encode_call("MemeFactory", "CreateFungibleProgram", init("MoonCat", "MCAT2", OTHER)), ED);
    let res = env.sys.run_next_block();
    created_address(&outcome(&res, first, env.factory, "MemeFactory", "CreateFungibleProgram"));
    outcome(&res, second, env.factory, "MemeFactory", "CreateFungibleProgram").assert_err("NameTaken");
    assert_eq!(env.query::<u64>("MemNumber", ()), 1);
}

/// Reserved names, the launchpad's text and link rules, the token's supply rule and the deposit
/// rule are all checked before the spawn, and each refusal returns the attached value.
#[test]
fn reserved_and_malformed_metadata_is_refused_and_refunded() {
    let env = Env::new();
    let mut cases: Vec<(OldInit, u128, &str)> = vec![
        (init("Tokenator Moon", "TMOON", OTHER), ED, "ReservedName"),
        (init("Vara", "VCOIN", OTHER), ED, "ReservedName"),
        (init("W4ras Fan", "WVARA", OTHER), ED, "ReservedName"),
        (init("<b>Moon</b>", "MOON", OTHER), ED, "BadName"),
        (init("Moon", "MO ON", OTHER), ED, "BadSymbol"),
        (init("Moon", "MOON", OTHER), ED - 1, "InsufficientValue"),
    ];
    let mut link = init("Moon", "MOON", OTHER);
    link.external_links.image = "http://example.com/moon.png".into();
    cases.push((link, ED, "BadLink"));
    let mut link = init("Moon", "MOON", OTHER);
    link.external_links.website = Some("https://tokenator.club@evil.example".into());
    cases.push((link, ED, "BadLink"));
    let mut link = init("Moon", "MOON", OTHER);
    link.external_links.discord = Some(format!("https://example.com/{}", "a".repeat(300)));
    cases.push((link, ED, "LinkTooLong"));
    let mut text = init("Moon", "MOON", OTHER);
    text.description = "Moon \u{202E}gnp.exe".into();
    cases.push((text, ED, "BadDescription"));
    let mut supply = init("Moon", "MOON", OTHER);
    supply.initial_supply = supply.max_supply + 1;
    cases.push((supply, ED, "SupplyError"));

    for (init, value, key) in cases {
        let (before, factory_before) = (env.balance(OTHER), env.factory_balance());
        let out = env.create(OTHER, &init, value);
        out.assert_err(key);
        assert_eq!(env.balance(OTHER), before - out.spent, "{key}: value not refunded");
        assert_eq!(env.factory_balance(), factory_before);
    }
    assert_eq!(env.query::<u64>("MemNumber", ()), 0);
    assert!(env.query::<bool>("SymbolTaken", "wvara".to_string()), "reserved symbols read as taken");
    assert!(!env.query::<bool>("NameTaken", "Moon".to_string()));
}

/// P3-11: a spawn that fails after the await (here the factory's code id names no code, so the
/// program is never created) answers with the zero address and the whole attached value, frees
/// the name, and records nothing. (The admin can no longer starve the constructor: the gas
/// settings have floors and wait out the timelock, RCC-14.)
#[test]
fn a_failed_spawn_refunds_the_whole_value_and_frees_the_name() {
    let env = Env::with(|c| c.meme_code_id = CodeId::from([9u8; 32]));

    let (before, factory_before) = (env.balance(CREATOR), env.factory_balance());
    let out = env.create(CREATOR, &init("Pepe", "PEPE", CREATOR), 4 * ED);
    let address: ActorId = out.decode();
    assert_eq!(address, ActorId::zero());
    match out.events.as_slice() {
        [Ev::SpawnFailed { creator, refunded, .. }] => {
            assert_eq!(*creator, actor(CREATOR));
            assert_eq!(*refunded, 4 * ED);
        }
        other => panic!("expected SpawnFailed, got {other:?}"),
    }
    assert_paid(before, env.balance(CREATOR), &out, 0, "the creator got the whole value back");
    assert_eq!(env.factory_balance(), factory_before, "the failed program's deposit came back");
    assert_eq!(env.query::<u64>("MemNumber", ()), 0);
    assert!(env.query::<Vec<(u64, ActorId)>>("IdToAddress", ()).is_empty());
    assert!(!env.query::<bool>("NameTaken", "Pepe".to_string()));
    assert!(!env.query::<bool>("SymbolTaken", "PEPE".to_string()));
}

/// P3-10 on a token the factory spawned: a sender listed among the recipients keeps its share,
/// and the balances still add up to the total supply.
#[test]
fn transfer_to_users_on_a_spawned_token_keeps_the_senders_share() {
    let env = Env::new();
    let token = created_address(&env.create(CREATOR, &init("Pepe", "PEPE", CREATOR), ED));

    let recipients = vec![actor(CREATOR), actor(OTHER), actor(HOLDER)];
    let moved: bool = env.call(token, CREATOR, "Vft", "TransferToUsers", (recipients, tokens(100)), 0).decode();
    assert!(moved);

    let balance = |who: u64| env.token_query::<U256>(token, "BalanceOf", actor(who));
    assert_eq!(balance(CREATOR), tokens(1_000 - 300 + 100));
    assert_eq!(balance(OTHER), tokens(100));
    assert_eq!(balance(HOLDER), tokens(100));
    assert_eq!(balance(CREATOR) + balance(OTHER) + balance(HOLDER), env.token_query::<U256>(token, "TotalSupply", ()));
}

/// RCC-14: one admin. Gas settings and the admin itself change only through the 24-hour
/// timelock, the new admin must accept, and the instant powers of the live factory are gone
/// (`UpdateCodeId`, `AddAdminToFactory`, `RemoveAdminFromFactory`, `UpdateGasForProgram`,
/// `UpdateGasForReplyDeposit`). Delisting stays instant and announced (OD-6).
#[test]
fn admin_functions_keep_their_events_and_refuse_everyone_else() {
    let env = Env::new();
    let token = created_address(&env.create(CREATOR, &init("Pepe", "PEPE", CREATOR), ED));
    let admin = actor(ADMIN);

    // The live factory's instant setters are gone, for everyone.
    for (method, args) in [
        ("UpdateGasForProgram", 1u64.encode()),
        ("UpdateGasForReplyDeposit", MIN_GAS_FOR_REPLY_DEPOSIT.encode()),
        ("UpdateCodeId", CodeId::from([7u8; 32]).encode()),
        ("AddAdminToFactory", actor(OTHER).encode()),
        ("RemoveAdminFromFactory", actor(ADMIN).encode()),
    ] {
        for who in [ADMIN, OTHER] {
            let out = env.call(env.factory, who, "MemeFactory", method, RawArgs(args.clone()), 0);
            assert!(!out.ok, "{method} still exists");
        }
    }
    assert_eq!(env.query::<CodeId>("MemeCodeId", ()), env.vft_code);

    // Nobody else may call the admin functions, and they take no value.
    for (method, args) in [
        ("QueueChange", FactoryChange::GasForProgram(20_000_000_000).encode()),
        ("ApplyChange", 0u64.encode()),
        ("CancelChange", 0u64.encode()),
        ("ClearAdminNomination", vec![]),
        ("RemoveMeme", 1u64.encode()),
    ] {
        env.call(env.factory, OTHER, "MemeFactory", method, RawArgs(args), 0).assert_err("Unauthorized");
    }
    let before = env.balance(ADMIN);
    let out = env.factory(ADMIN, "QueueChange", FactoryChange::GasForProgram(20_000_000_000), 7 * UNITS);
    out.assert_err("ValueNotAccepted");
    assert_eq!(env.balance(ADMIN), before - out.spent);

    // Floors and ceilings are checked when a change is queued.
    for change in [
        FactoryChange::GasForProgram(GAS_FOR_PROGRAM - 1),
        FactoryChange::GasForProgram(MAX_GAS_SETTING + 1),
        FactoryChange::GasForReplyDeposit(MIN_GAS_FOR_REPLY_DEPOSIT - 1),
        FactoryChange::GasForReplyDeposit(MAX_GAS_SETTING + 1),
    ] {
        env.factory(ADMIN, "QueueChange", change, 0).assert_err("BadConfig");
    }
    env.factory(ADMIN, "QueueChange", FactoryChange::Admin(ActorId::zero()), 0).assert_err("ZeroAddress");

    // A gas change waits 24 hours, then applies with the live event.
    let out = env.factory(ADMIN, "QueueChange", FactoryChange::GasForProgram(20_000_000_000), 0);
    let id: u64 = out.decode();
    let queued_at = env.sys.block_height();
    let eta = queued_at + ADMIN_DELAY_BLOCKS;
    assert_eq!(out.events, vec![Ev::ChangeQueued { id, change: FactoryChange::GasForProgram(20_000_000_000), eta }]);
    env.factory(ADMIN, "ApplyChange", id, 0).assert_err("ChangeNotReady");
    // The next message runs in the block after the current one: one block early, then at eta.
    env.advance_to(eta - 2);
    env.factory(ADMIN, "ApplyChange", id, 0).assert_err("ChangeNotReady");
    let out = env.factory(ADMIN, "ApplyChange", id, 0);
    assert!(out.ok, "{}", out.error());
    assert_eq!(out.events, vec![Ev::GasUpdatedSuccessfully { updated_by: admin, new_gas_amount: 20_000_000_000 }, Ev::ChangeApplied { id }]);
    assert_eq!(env.query::<u64>("GasForProgram", ()), 20_000_000_000);
    env.factory(ADMIN, "ApplyChange", id, 0).assert_err("ChangeNotFound");

    // A change can be cancelled, and lapses 14 days after its eta.
    let id: u64 = env.factory(ADMIN, "QueueChange", FactoryChange::GasForReplyDeposit(2 * MIN_GAS_FOR_REPLY_DEPOSIT), 0).decode();
    let out = env.factory(ADMIN, "CancelChange", id, 0);
    assert_eq!(out.events, vec![Ev::ChangeCancelled { id }]);
    env.factory(ADMIN, "ApplyChange", id, 0).assert_err("ChangeNotFound");
    let id: u64 = env.factory(ADMIN, "QueueChange", FactoryChange::GasForReplyDeposit(2 * MIN_GAS_FOR_REPLY_DEPOSIT), 0).decode();
    env.advance_to(env.sys.block_height() + ADMIN_DELAY_BLOCKS + ADMIN_GRACE_BLOCKS);
    env.factory(ADMIN, "ApplyChange", id, 0).assert_err("ChangeExpired");
    assert_eq!(env.query::<u64>("GasForReplyDeposit", ()), MIN_GAS_FOR_REPLY_DEPOSIT);

    // Handover in two steps: queue, wait, apply (nominates), then the nominee accepts.
    let id: u64 = env.factory(ADMIN, "QueueChange", FactoryChange::Admin(actor(OTHER)), 0).decode();
    env.factory(OTHER, "AcceptAdmin", (), 0).assert_err("NotPendingAdmin");
    env.advance_to(env.sys.block_height() + ADMIN_DELAY_BLOCKS);
    let out = env.factory(ADMIN, "ApplyChange", id, 0);
    let expires_at = env.sys.block_height() + NOMINATION_BLOCKS;
    assert_eq!(out.events, vec![Ev::AdminNominated { admin: Some(actor(OTHER)), expires_at }, Ev::ChangeApplied { id }]);
    assert_eq!(env.query::<Option<(ActorId, u32)>>("PendingAdmin", ()), Some((actor(OTHER), expires_at)));
    assert_eq!(env.query::<Vec<ActorId>>("Admins", ()), vec![admin], "still the old admin until the nominee accepts");
    env.factory(HOLDER, "AcceptAdmin", (), 0).assert_err("NotPendingAdmin");
    // A change the old admin queued is dropped at the handover.
    let stale: u64 = env.factory(ADMIN, "QueueChange", FactoryChange::GasForProgram(GAS_FOR_PROGRAM), 0).decode();
    let out = env.factory(OTHER, "AcceptAdmin", (), 0);
    assert_eq!(out.events, vec![Ev::ChangeCancelled { id: stale }, Ev::AdminAccepted { previous: admin, admin: actor(OTHER) }]);
    assert_eq!(env.query::<Vec<ActorId>>("Admins", ()), vec![actor(OTHER)]);
    assert!(env.query::<Vec<classic_factory_app::QueuedChange>>("QueuedChanges", ()).is_empty());
    env.factory(ADMIN, "QueueChange", FactoryChange::GasForProgram(GAS_FOR_PROGRAM), 0).assert_err("Unauthorized");

    // Removing a token drops the record, at once and with an event, and frees its name and
    // symbol (G4, RCC-08: was, the name stayed taken for good); the token program is untouched.
    assert!(env.query::<bool>("NameTaken", "Pepe".to_string()));
    let out = env.factory(OTHER, "RemoveMeme", 1u64, 0);
    assert_eq!(out.events, vec![Ev::MemeRemoved { removed_by: actor(OTHER), meme_id: 1 }]);
    assert!(env.query::<Vec<(u64, ActorId)>>("IdToAddress", ()).is_empty());
    assert!(env.query::<Vec<(ActorId, Vec<(u64, OldMemeRecord)>)>>("MemeCoins", ()).is_empty());
    assert_eq!(env.query::<Option<u64>>("MemeIdOf", token), None);
    assert!(!env.query::<bool>("NameTaken", "Pepe".to_string()));
    assert!(!env.query::<bool>("NameTaken", "P3P3".to_string()));
    env.factory(OTHER, "RemoveMeme", 1u64, 0).assert_err("MemeNotFound");
    assert_eq!(env.token_query::<String>(token, "Name", ()), "Pepe");
}

/// RCC-14: a nomination lapses after 14 days (OD-12), and the admin can withdraw it at once.
#[test]
fn a_nomination_lapses_and_can_be_withdrawn() {
    let env = Env::with(|c| c.factory_admin_account = vec![actor(ADMIN), actor(OTHER)]);
    let (nominee, expires_at) = env.query::<Option<(ActorId, u32)>>("PendingAdmin", ()).unwrap();
    assert_eq!(nominee, actor(OTHER));
    let out = env.factory(ADMIN, "ClearAdminNomination", (), 0);
    assert_eq!(out.events, vec![Ev::AdminNominated { admin: None, expires_at: 0 }]);
    env.factory(OTHER, "AcceptAdmin", (), 0).assert_err("NotPendingAdmin");
    drop(env);

    let env = Env::with(|c| c.factory_admin_account = vec![actor(ADMIN), actor(OTHER)]);
    env.advance_to(expires_at - 1);
    env.factory(OTHER, "AcceptAdmin", (), 0).assert_err("NominationExpired");
    assert_eq!(env.query::<Vec<ActorId>>("Admins", ()), vec![actor(ADMIN)]);
}

/// The constructor wants one admin, optionally followed by a different nominee (who may accept
/// without the timelock, to hand a fresh factory to a multisig), and gas settings within their
/// bounds (RCC-14).
#[test]
fn constructor_checks_the_reply_deposit_and_dedupes_admins() {
    let env = Env::with(|c| c.factory_admin_account = vec![actor(ADMIN), actor(OTHER)]);
    assert_eq!(env.query::<Vec<ActorId>>("Admins", ()), vec![actor(ADMIN)]);
    assert_eq!(env.query::<u64>("GasForReplyDeposit", ()), MIN_GAS_FOR_REPLY_DEPOSIT);
    let out = env.factory(OTHER, "AcceptAdmin", (), 0);
    assert_eq!(out.events, vec![Ev::AdminAccepted { previous: actor(ADMIN), admin: actor(OTHER) }]);
    assert_eq!(env.query::<Vec<ActorId>>("Admins", ()), vec![actor(OTHER)]);
    drop(env);

    let refused = |edit: &dyn Fn(&mut InitConfigFactory)| {
        let sys = System::new();
        sys.mint_to(ADMIN, 100 * UNITS);
        let factory = Program::from_binary_with_id(&sys, FACTORY_ID, classic_factory::WASM_BINARY);
        let mut config = InitConfigFactory {
            meme_code_id: CodeId::from([1u8; 32]),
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
    assert!(!refused(&|_| {}));
    assert!(refused(&|c| c.gas_for_reply_deposit = MIN_GAS_FOR_REPLY_DEPOSIT - 1), "a too small reply deposit must be refused");
    assert!(refused(&|c| c.gas_for_program = GAS_FOR_PROGRAM - 1));
    assert!(refused(&|c| c.gas_for_program = 0));
    assert!(refused(&|c| c.gas_for_program = MAX_GAS_SETTING + 1));
    assert!(refused(&|c| c.factory_admin_account = vec![]));
    assert!(refused(&|c| c.factory_admin_account = vec![actor(ADMIN), actor(ADMIN)]));
    assert!(refused(&|c| c.factory_admin_account = vec![actor(ADMIN), actor(OTHER), actor(HOLDER)]));
    assert!(refused(&|c| c.factory_admin_account = vec![ActorId::zero()]));
    assert!(refused(&|c| c.meme_code_id = CodeId::zero()));
}

/// RCC-10: the bounded queries answer the frontend's questions without reading the table.
#[test]
fn bounded_queries_find_a_token_by_id_and_by_address() {
    let env = Env::new();
    let mut tokens = Vec::new();
    for (i, who) in [CREATOR, OTHER, CREATOR].into_iter().enumerate() {
        let name = ["Moon", "Frog", "Star"][i];
        tokens.push(created_address(&env.create(who, &init(name, &name.to_uppercase(), who), ED)));
    }
    assert_eq!(env.query::<Option<ActorId>>("AddressOf", 2u64), Some(tokens[1]));
    assert_eq!(env.query::<Option<ActorId>>("AddressOf", 9u64), None);
    assert_eq!(env.query::<Option<u64>>("MemeIdOf", tokens[2]), Some(3));
    assert_eq!(env.query::<Option<u64>>("MemeIdOf", actor(HOLDER)), None);
    let page = env.query::<Vec<(u64, ActorId, OldMemeRecord)>>("MemeCoinsPage", (2u64, 1u32));
    assert_eq!(page.len(), 1);
    assert_eq!((page[0].0, page[0].1, page[0].2.meme_program_id), (2, actor(OTHER), tokens[1]));
    let page = env.query::<Vec<(u64, ActorId, OldMemeRecord)>>("MemeCoinsPage", (0u64, 1_000u32));
    assert_eq!(page.iter().map(|r| r.0).collect::<Vec<_>>(), vec![1, 2, 3]);
    // The grouped live query still answers, creators in order.
    let coins = env.query::<Vec<(ActorId, Vec<(u64, OldMemeRecord)>)>>("MemeCoins", ());
    assert_eq!(coins.iter().map(|(c, l)| (*c, l.iter().map(|r| r.0).collect::<Vec<_>>())).collect::<Vec<_>>(), {
        let mut v = vec![(actor(CREATOR), vec![1, 3]), (actor(OTHER), vec![2])];
        v.sort();
        v
    });
}

/// Already-encoded call arguments.
struct RawArgs(Vec<u8>);

impl Encode for RawArgs {
    fn size_hint(&self) -> usize {
        self.0.len()
    }

    fn encode_to<T: parity_scale_codec::Output + ?Sized>(&self, dest: &mut T) {
        dest.write(&self.0);
    }
}
