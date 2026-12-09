//! G5 (independent adversarial review of 93cb9b6, sub-review "names"): new attacks on RCC-08
//! (`RemoveMeme` frees the delisted token's name and symbol) and on RCC-09 / G3-C-03 (the token's
//! constructors apply the creation rules). Harness: a trimmed copy of `g3_factory_attacks.rs`.
//! Every test prints its evidence and asserts what it observed. Ported by stream G6-names (G5
//! report, Appendix B.5): `g5_rcc09_direct_instances_and_setters` now asserts that the G5-C-01
//! and G5-C-02 inputs (`EtheriumCat`, `OSETH`) are refused by both constructors and the factory;
//! the other tests are G5's records (G5-C-11 is Info, outside that stream). Run (from contracts/launchpad):
//!   cargo test --release --locked -p classic-factory --test g5_factory_names -- --nocapture --test-threads=1
#![allow(dead_code, clippy::large_enum_variant)]
use classic_factory_app::{InitConfigFactory, MIN_GAS_FOR_REPLY_DEPOSIT};
use gtest::{constants::EXISTENTIAL_DEPOSIT, BlockRunResult, Program, System};
use parity_scale_codec::{Decode, Encode};
use sails_rs::{ActorId, CodeId, MessageId, U256};

const ADMIN: u64 = 10;
const CREATOR: u64 = 11;
const SQUATTER: u64 = 12;
const HOLDER: u64 = 13;
const FACTORY_ID: u64 = 2_000;
const UNITS: u128 = 1_000_000_000_000;
const GIGA: u64 = 1_000_000_000;
const ED: u128 = EXISTENTIAL_DEPOSIT;
const GAS_FOR_PROGRAM: u64 = 30_000_000_000;
const TOKEN: u128 = 1_000_000_000_000_000_000;
const IMAGE: &str = "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode)]
struct Links {
    image: String,
    website: Option<String>,
    telegram: Option<String>,
    twitter: Option<String>,
    discord: Option<String>,
    tokenomics: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode)]
struct Init {
    name: String,
    symbol: String,
    decimals: u8,
    description: String,
    external_links: Links,
    initial_supply: U256,
    max_supply: U256,
    admin_id: ActorId,
}

#[derive(Debug, PartialEq, Eq)]
enum Ev {
    MemeCreated { meme_id: u64, meme_address: ActorId },
    MemeRemoved { removed_by: ActorId, meme_id: u64 },
    SpawnPending { creator: ActorId, program: ActorId, value: u128 },
    Other(String),
}

fn decode_event(payload: &[u8]) -> Ev {
    let mut p = payload;
    assert_eq!(String::decode(&mut p).unwrap(), "MemeFactory");
    let name = String::decode(&mut p).unwrap();
    match name.as_str() {
        "MemeCreated" => {
            let (meme_id, meme_address, _init): (u64, ActorId, Init) = Decode::decode(&mut p).unwrap();
            Ev::MemeCreated { meme_id, meme_address }
        }
        "MemeRemoved" => {
            let (removed_by, meme_id) = Decode::decode(&mut p).unwrap();
            Ev::MemeRemoved { removed_by, meme_id }
        }
        "SpawnPending" => {
            let (creator, program, value) = Decode::decode(&mut p).unwrap();
            Ev::SpawnPending { creator, program, value }
        }
        other => Ev::Other(other.to_string()),
    }
}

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
    reply: Vec<u8>,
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
    fn show(&self) -> String {
        if self.ok {
            "ok".into()
        } else {
            format!("refused: {}", self.error())
        }
    }
}

fn outcome(res: &BlockRunResult, mid: MessageId, program: ActorId, service: &str, method: &str) -> Outcome {
    let reply = res.log().iter().find(|l| l.reply_to() == Some(mid)).expect("a reply in the same block");
    let ok = reply.reply_code().is_some_and(|c| c.is_success());
    let mut payload = reply.payload();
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

struct Env {
    sys: System,
    factory: ActorId,
    vft_code: CodeId,
}

impl Env {
    fn new() -> Self {
        let sys = System::new();
        for who in [ADMIN, CREATOR, SQUATTER, HOLDER] {
            sys.mint_to(who, 100_000 * UNITS);
        }
        let vft_code = sys.submit_code(tokenator_vft::WASM_BINARY);
        let factory = Program::from_binary_with_id(&sys, FACTORY_ID, classic_factory::WASM_BINARY);
        let config = InitConfigFactory {
            meme_code_id: vft_code,
            factory_admin_account: vec![actor(ADMIN)],
            gas_for_program: GAS_FOR_PROGRAM,
            gas_for_reply_deposit: MIN_GAS_FOR_REPLY_DEPOSIT,
        };
        let mut ctor = String::from("New").encode();
        ctor.extend(config.encode());
        let mid = factory.send_bytes(ADMIN, ctor);
        let res = sys.run_next_block();
        assert!(res.succeed.contains(&mid), "factory constructor failed");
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

    fn create(&self, from: u64, init: &Init, value: u128) -> Outcome {
        self.factory(from, "CreateFungibleProgram", init, value)
    }

    fn send_gas(&self, from: u64, method: &str, args: impl Encode, gas: u64, value: u128) -> MessageId {
        self.sys.get_program(self.factory).unwrap().send_bytes_with_gas(from, encode_call("MemeFactory", method, args), gas, value)
    }

    fn balance(&self, who: u64) -> u128 {
        self.sys.balance_of(who)
    }
}

fn init(name: &str, symbol: &str, admin: u64) -> Init {
    Init {
        name: name.into(),
        symbol: symbol.into(),
        decimals: 18,
        description: "A Classic token".into(),
        external_links: Links {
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

/// Sends `msgs` in one block and returns each message's outcome, in order.
fn same_block(env: &Env, msgs: &[(u64, Init)]) -> Vec<Outcome> {
    let program = env.sys.get_program(env.factory).unwrap();
    let mids: Vec<MessageId> = msgs
        .iter()
        .map(|(from, i)| program.send_bytes_with_value(*from, encode_call("MemeFactory", "CreateFungibleProgram", i), ED))
        .collect();
    let res = env.sys.run_next_block();
    mids.iter().map(|m| outcome(&res, *m, env.factory, "MemeFactory", "CreateFungibleProgram")).collect()
}

// ------------------------------------------------------------------------------------ RCC-08

/// `RemoveMeme` frees the name for everyone, the squatter included: a squatter that watches for
/// `MemeRemoved` (or simply sends in the same block) takes the name back before the rightful
/// creator, every round, for the existential deposit and gas.
#[test]
fn g5_rcc08_squatter_takes_the_freed_name_back() {
    let env = Env::new();
    let before = env.balance(SQUATTER);
    let mut squat = created_address(&env.create(SQUATTER, &init("Pepe", "PEPE", SQUATTER), ED));
    let mut squats = vec![squat];
    let mut id = 1u64;
    for round in 1..=3 {
        env.factory(ADMIN, "RemoveMeme", id, 0).decode::<()>();
        // Same block after the removal: the squatter's message is queued first.
        let outs = same_block(&env, &[(SQUATTER, init("Pepe", "PEPE", SQUATTER)), (CREATOR, init("Pepe", "PEPE", CREATOR))]);
        println!("G5 RCC-08 round {round}: squatter {} / rightful creator {}", outs[0].show(), outs[1].show());
        squat = created_address(&outs[0]);
        outs[1].assert_err("NameTaken");
        squats.push(squat);
        id += 1;
        assert_eq!(env.query::<Option<u64>>("MemeIdOf", squat), Some(id));
    }
    env.sys.run_to_block(env.sys.block_height() + 2);
    let cost = before - env.balance(SQUATTER);
    println!(
        "G5 RCC-08: {} squats ({} admin removals) cost the squatter {cost} planck ({:.4} VARA, {:.4} VARA a round); live token programs named Pepe: {}",
        squats.len(),
        squats.len() - 1,
        cost as f64 / UNITS as f64,
        cost as f64 / UNITS as f64 / squats.len() as f64,
        squats.iter().filter(|t| env.sys.is_active_program(**t)).count()
    );
    assert!(squats.iter().all(|t| env.token_query::<String>(*t, "Name", ()) == "Pepe"));
}

/// After `RemoveMeme`, a second token with the same name and symbol is created and listed, while
/// the delisted token (with its holders) is still live: two live programs of the factory's code
/// carry `Moon` / `MOON`; only one is in the registry.
#[test]
fn g5_rcc08_delisted_token_and_its_twin() {
    let env = Env::new();
    let original = created_address(&env.create(CREATOR, &init("Moon", "MOON", CREATOR), ED));
    assert!(env.call(original, CREATOR, "Vft", "Transfer", (actor(HOLDER), tokens(10)), 0).ok);
    env.factory(ADMIN, "RemoveMeme", 1u64, 0).decode::<()>();
    let twin = created_address(&env.create(SQUATTER, &init("M00N", "M00N", SQUATTER), ED));
    let (n1, s1): (String, String) = (env.token_query(original, "Name", ()), env.token_query(original, "Symbol", ()));
    let (n2, s2): (String, String) = (env.token_query(twin, "Name", ()), env.token_query(twin, "Symbol", ()));
    let holder: U256 = env.token_query(original, "BalanceOf", actor(HOLDER));
    println!(
        "G5 RCC-08 twin: original {n1}/{s1} active {} holder balance {holder} MemeIdOf {:?}; twin {n2}/{s2} active {} MemeIdOf {:?}; NameTaken(Moon) {}",
        env.sys.is_active_program(original),
        env.query::<Option<u64>>("MemeIdOf", original),
        env.sys.is_active_program(twin),
        env.query::<Option<u64>>("MemeIdOf", twin),
        env.query::<bool>("NameTaken", "Moon".to_string())
    );
    assert_eq!(env.query::<Option<u64>>("MemeIdOf", original), None);
    assert_eq!(env.query::<Option<u64>>("MemeIdOf", twin), Some(2));
    assert!(env.sys.is_active_program(original) && env.sys.is_active_program(twin));
    // The registry itself stays consistent: one live key per listed token.
    env.create(HOLDER, &init("Moon", "MOON", HOLDER), ED).assert_err("NameTaken");
}

/// A creation stalled past the factory's wait (`SpawnPending`) holds its name; `RemoveMeme`
/// cannot reach it (not listed), and once `ResolveSpawn` lists it, removal frees the name as for
/// any token. No path leaves two registry entries with one key.
#[test]
fn g5_rcc08_pending_spawn_and_remove_meme() {
    let env = Env::new();
    let other = created_address(&env.create(HOLDER, &init("Frog", "FROG", HOLDER), ED));
    let mid = env.send_gas(CREATOR, "CreateFungibleProgram", init("Pepe", "PEPE", CREATOR), 100 * GIGA, 5 * ED);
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
    for _ in 0..101 {
        env.sys.run_next_block_with_allowance(1);
    }
    let mut ghost = None;
    for _ in 0..10 {
        let res = env.sys.run_next_block();
        for l in res.log() {
            if l.source() == env.factory && l.destination() == ActorId::zero() {
                if let Ev::SpawnPending { program, .. } = decode_event(l.payload()) {
                    ghost = Some(program);
                }
            }
        }
        if ghost.is_some() {
            break;
        }
    }
    let ghost = ghost.expect("SpawnPending");
    env.sys.run_to_block(env.sys.block_height() + 3);
    let remove = env.factory(ADMIN, "RemoveMeme", 2u64, 0);
    println!(
        "G5 RCC-08 pending: PendingSpawn {:?}; NameTaken(Pepe) {}; RemoveMeme(2) while pending: {}",
        env.query::<Option<(ActorId, u128, bool, Option<bool>)>>("PendingSpawn", ghost),
        env.query::<bool>("NameTaken", "Pepe".to_string()),
        remove.show(),
    );
    remove.assert_err("MemeNotFound");
    env.create(SQUATTER, &init("Pepe", "PEPE", SQUATTER), ED).assert_err("NameTaken");
    let r = env.factory(SQUATTER, "ResolveSpawn", ghost, 0);
    println!("G5 RCC-08 pending: ResolveSpawn {} events {:?}", r.show(), r.events);
    assert!(r.ok);
    assert_eq!(env.query::<Option<u64>>("MemeIdOf", ghost), Some(2));
    env.factory(ADMIN, "RemoveMeme", 2u64, 0).decode::<()>();
    assert!(!env.query::<bool>("NameTaken", "Pepe".to_string()));
    assert!(env.query::<bool>("NameTaken", "Frog".to_string()), "the other token keeps its name");
    assert_eq!(env.query::<Option<u64>>("MemeIdOf", other), Some(1));
    created_address(&env.create(SQUATTER, &init("Pepe", "PEPE", SQUATTER), ED));
}

// ----------------------------------------------------------------------------- RCC-09 / G3-C-03

/// Both token constructors (`New`, `NewLocked`) refuse what the rules refuse, for a direct
/// instantiation of the factory's code id; what the rules let through (G5 names findings) goes
/// through a direct instance and the setters as well.
#[test]
fn g5_rcc09_direct_instances_and_setters() {
    let env = Env::new();
    let mut next_id = 90_000u64;
    let mut direct = |ctor: &str, init: &Init| -> (ActorId, Result<(), String>) {
        let program = Program::from_binary_with_id(&env.sys, next_id, tokenator_vft::WASM_BINARY);
        next_id += 1;
        let mut payload = String::from(ctor).encode();
        payload.extend(init.encode());
        let mid = program.send_bytes(HOLDER, payload);
        let res = env.sys.run_next_block();
        let reply = res.log().iter().find(|l| l.reply_to() == Some(mid)).map(|l| String::from_utf8_lossy(l.payload()).into_owned()).unwrap_or_default();
        (program.id(), if res.succeed.contains(&mid) { Ok(()) } else { Err(reply) })
    };
    let mut bad: Vec<(&str, Init)> = vec![
        ("reserved name Vara", init("Vara", "OKAY", HOLDER)),
        ("reserved symbol USDT", init("Okay", "USDT", HOLDER)),
        ("Vaara (doubled)", init("Vaara", "OKAY", HOLDER)),
        ("symbol sBTC", init("Okay", "SBTC", HOLDER)),
    ];
    let mut i = init("Okay", "OKAY", HOLDER);
    i.external_links.image = "javascript:alert(1)".into();
    bad.push(("javascript: image", i));
    let mut i = init("Okay", "OKAY", HOLDER);
    i.external_links.discord = Some("https://evil.example/x".into());
    bad.push(("Discord off its hosts", i));
    let mut i = init("Okay", "OKAY", HOLDER);
    i.description = format!("a{}", "\u{0489}".repeat(300));
    bad.push(("300 stacked U+0489", i));
    let mut i = init("Okay", "OKAY", HOLDER);
    i.name = "<b>x</b>".into();
    bad.push(("markup name", i));
    for ctor in ["New", "NewLocked"] {
        for (tag, i) in &bad {
            let (_, r) = direct(ctor, i);
            println!("G5 RCC-09 direct {ctor} {tag}: {:?}", r.as_ref().map_err(|e| e.chars().take(80).collect::<String>()));
            assert!(r.is_err(), "{ctor} {tag}");
        }
    }
    // G6 (G5-C-01, G5-C-02): a one-edit brand glued to a word and a staked ticker as a symbol are
    // refused by both constructors and by the factory. Was (G5): both went through.
    for ctor in ["New", "NewLocked"] {
        for (name, symbol) in [("EtheriumCat", "OKAY"), ("Okay", "OSETH"), ("VaaraSwap", "OKAY"), ("Okay", "SOLVBTC")] {
            let (_, r) = direct(ctor, &init(name, symbol, HOLDER));
            assert!(r.as_ref().is_err_and(|e| e.contains("ReservedName")), "{ctor} {name} / {symbol}: {r:?}");
        }
    }
    env.create(CREATOR, &init("EtheriumCat", "OKAY", CREATOR), ED).assert_err("ReservedName");
    env.create(CREATOR, &init("Okay", "OSETH", CREATOR), ED).assert_err("ReservedName");
    // What the rules still let through (G5's Info findings, not this stream's) goes through a
    // direct instance too.
    let mut i = init("Okay", "OKAY", HOLDER);
    i.description = format!("a{}", "\u{0489}\u{0489}\u{05B0}".repeat(150));
    i.external_links.image = "https://a.localho.st/x.png".into();
    let mut good = Vec::new();
    for ctor in ["New", "NewLocked"] {
        let (id, r) = direct(ctor, &i);
        println!("G5 RCC-09 direct {ctor} Okay / OKAY / 450 interleaved marks / localho.st image: {:?}", r);
        assert!(r.is_ok());
        good.push(id);
    }
    let t = good[0];
    let setters = [
        ("ChangeDescription", format!("a{}", "\u{0EC8}".repeat(400)).encode()),
        ("ChangeImageLink", "https://10-0-0-1.traefik.me/x.png".to_string().encode()),
    ];
    for (m, args) in setters {
        let program = env.sys.get_program(t).unwrap();
        let mut payload = String::from("Vft").encode();
        payload.extend(String::from(m).encode());
        payload.extend(args);
        let mid = program.send_bytes(HOLDER, payload);
        let res = env.sys.run_next_block();
        println!("G5 RCC-09 setter {m} on a direct instance: succeeded {}", res.succeed.contains(&mid));
        assert!(res.succeed.contains(&mid));
    }
    // The direct instance is in no registry: the factory still takes the same name.
    let listed = created_address(&env.create(CREATOR, &init("Okay", "OKAY", CREATOR), ED));
    println!("G5 RCC-09: factory created Okay/OKAY at {listed:?} beside the direct instances {good:?}");
    let _ = env.vft_code;
}
