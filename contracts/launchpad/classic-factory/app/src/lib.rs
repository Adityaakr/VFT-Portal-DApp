//! Classic factory for Tokenator, ported from `contracts/meme-factory` (sails-rs 0.2.0 / gstd 1.4.2)
//! to sails-rs 0.10.2 / gstd 1.10 (owners' decision 2026-12-04 on M-12, P3-10 and P3-11).
//!
//! The interface is the one the frontend (`frontend/src/lib/sails/meme-factory.idl`) and the
//! indexer (`indexer/assets/meme-factory.idl`) are built against, which is the live factory's: one
//! service `MemeFactory`, constructor `New(config)`, `CreateFungibleProgram` replying with the new
//! token's address, errors as panics, and the same events. `tests/idl_compat.rs` checks that every
//! item of that interface is still here with the same shape. Additions: the queries
//! `GasForReplyDeposit`, `NameTaken` and `SymbolTaken`, the command `RemoveAdminFromFactory`, and
//! the events `GasForReplyDepositUpdated`, `AdminRemoved` and `SpawnFailed`, appended last.
//!
//! What changed against the live factory:
//! - The creator's VARA is never kept on an error (P3-11). Every check runs before the spawn, and
//!   a failed check panics there, which returns the attached value with the error reply. A spawn
//!   that fails afterwards is answered with the zero address and the whole value attached to the
//!   reply. On success the factory keeps exactly the existential deposit it paid for the new
//!   program and returns the rest with the reply.
//! - Names are unique up to look-alikes and symbols are unique too, with the launchpad's rules
//!   (`tokenator-names`): `BadName`, `BadSymbol`, `ReservedName`, `NameTaken`, `SymbolTaken`,
//!   `BadLink`, `LinkTooLong`, `BadDescription`. The keys live in hash sets (no scan over records).
//! - The token it spawns is configured by code id (`UpdateCodeId`) and meant to be the curve
//!   token's code (`contracts/launchpad/vft`, constructor `New`), which keeps the sender's share
//!   in `TransferToUsers` (P3-10) and announces its initial supply and role changes (P3-14).
#![no_std]

extern crate alloc;

use gstd::prog::ProgramGenerator;
use sails_rs::{
    cell::RefCell,
    collections::{BTreeMap, HashMap, HashSet},
    gstd::{exec, msg},
    prelude::*,
};
use tokenator_names::{check_link, description_ok, is_reserved, name_key, name_ok, symbol_key, symbol_ok};

pub type MemeId = u64;

/// Lowest gas the factory reserves for the reply to a spawn. Without enough, the reply that wakes
/// `CreateFungibleProgram` cannot be handled, the message only wakes at its timeout and refunds a
/// creator whose token may exist. Same floor as the launchpad's `MIN_REPLY_DEPOSIT`.
pub const MIN_GAS_FOR_REPLY_DEPOSIT: u64 = 10_000_000_000;
/// Blocks `CreateFungibleProgram` waits for the new token's constructor to answer.
pub const SPAWN_REPLY_TIMEOUT_BLOCKS: u32 = 100;
/// Constructor of the token code: `New(init: Init)`, transfers open from the start.
pub const TOKEN_CONSTRUCTOR: &str = "New";

#[derive(Debug, Clone, Encode, Decode, TypeInfo)]
pub struct InitConfigFactory {
    pub meme_code_id: CodeId,
    pub factory_admin_account: Vec<ActorId>,
    pub gas_for_program: u64,
    pub gas_for_reply_deposit: u64,
}

/// The token's constructor argument, field for field the `Init` of `contracts/launchpad/vft`
/// (and of the Classic token before it).
#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, TypeInfo)]
pub struct Init {
    pub name: String,
    pub symbol: String,
    pub decimals: u8,
    pub description: String,
    pub external_links: ExternalLinks,
    pub initial_supply: U256,
    pub max_supply: U256,
    pub admin_id: ActorId,
}

#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, TypeInfo)]
pub struct ExternalLinks {
    pub image: String,
    pub website: Option<String>,
    pub telegram: Option<String>,
    pub twitter: Option<String>,
    pub discord: Option<String>,
    pub tokenomics: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, TypeInfo)]
pub struct MemeRecord {
    pub name: String,
    pub symbol: String,
    pub decimals: u8,
    pub meme_program_id: ActorId,
    pub admins: Vec<ActorId>,
}

// Events are encoded once and never stored, and `MemeCreated` must carry the whole `Init`.
#[allow(clippy::large_enum_variant)]
#[event]
#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, TypeInfo)]
pub enum Event {
    MemeCreated { meme_id: MemeId, meme_address: ActorId, init: Init },
    MemeRemoved { removed_by: ActorId, meme_id: MemeId },
    GasUpdatedSuccessfully { updated_by: ActorId, new_gas_amount: u64 },
    CodeIdUpdatedSuccessfully { updated_by: ActorId, new_code_id: CodeId },
    AdminAdded { updated_by: ActorId, admin_actor_id: ActorId },
    // Additions (the live interface's events above keep their names, fields and order).
    GasForReplyDepositUpdated { updated_by: ActorId, new_gas_amount: u64 },
    AdminRemoved { updated_by: ActorId, admin_actor_id: ActorId },
    /// The token program could not be created; `refunded` went back to `creator` with the reply.
    SpawnFailed { creator: ActorId, refunded: u128, reason: String },
}

struct MemeEntry {
    creator: ActorId,
    address: ActorId,
}

pub struct State {
    meme_number: MemeId,
    meme_code_id: CodeId,
    admins: Vec<ActorId>,
    gas_for_program: u64,
    gas_for_reply_deposit: u64,
    memes: BTreeMap<MemeId, MemeEntry>,
    meme_coins: HashMap<ActorId, Vec<(MemeId, MemeRecord)>>,
    /// Look-alike keys of every name and symbol created or being created (`tokenator-names`).
    names: HashSet<String>,
    symbols: HashSet<String>,
}

impl State {
    fn new(config: InitConfigFactory) -> Self {
        check_reply_deposit(config.gas_for_reply_deposit);
        let mut admins: Vec<ActorId> = Vec::new();
        for admin in config.factory_admin_account {
            if !admins.contains(&admin) {
                admins.push(admin);
            }
        }
        Self {
            meme_number: 0,
            meme_code_id: config.meme_code_id,
            admins,
            gas_for_program: config.gas_for_program,
            gas_for_reply_deposit: config.gas_for_reply_deposit,
            memes: BTreeMap::new(),
            meme_coins: HashMap::new(),
            names: HashSet::new(),
            symbols: HashSet::new(),
        }
    }
}

fn check_reply_deposit(gas: u64) {
    if gas < MIN_GAS_FOR_REPLY_DEPOSIT {
        panic!("BadConfig: reply deposit below {MIN_GAS_FOR_REPLY_DEPOSIT}")
    }
}

/// Admin calls take no VARA: a value sent to them would stay in the factory.
fn ensure_no_value() {
    if msg::value() != 0 {
        panic!("ValueNotAccepted")
    }
}

/// The launchpad's metadata rules (`tokenator-names`), plus the token constructor's own checks so
/// a spawn never fails on input the factory could have refused first. Panics with the reason.
fn check_init(init: &Init) {
    if !name_ok(&init.name) {
        panic!("BadName")
    }
    if !symbol_ok(&init.symbol) {
        panic!("BadSymbol")
    }
    if is_reserved(&name_key(&init.name)) || is_reserved(&symbol_key(&init.symbol)) {
        panic!("ReservedName")
    }
    let l = &init.external_links;
    let links = [&l.website, &l.telegram, &l.twitter, &l.discord, &l.tokenomics];
    if let Err(reason) = check_link(&l.image, true)
        .and_then(|()| links.iter().flat_map(|l| l.as_deref()).try_for_each(|l| check_link(l, false)))
    {
        panic!("{reason}")
    }
    if !description_ok(&init.description) {
        panic!("BadDescription")
    }
    if init.initial_supply > init.max_supply {
        panic!("SupplyError")
    }
}

fn token_init_payload(init: &Init) -> Vec<u8> {
    let mut payload = String::from(TOKEN_CONSTRUCTOR).encode();
    payload.extend(init.encode());
    payload
}

pub struct MemeFactoryService<'a> {
    state: &'a RefCell<State>,
}

impl<'a> MemeFactoryService<'a> {
    pub fn new(state: &'a RefCell<State>) -> Self {
        Self { state }
    }

    /// Panics unless the caller is an admin and sent no value; returns the caller.
    fn ensure_admin(&self) -> ActorId {
        ensure_no_value();
        let source = msg::source();
        if !self.state.borrow().admins.contains(&source) {
            panic!("Unauthorized")
        }
        source
    }
}

#[sails_rs::service(events = Event)]
impl<'a> MemeFactoryService<'a> {
    /// Emits an admin event (before any await, so a failure reverts the call).
    fn emit(&mut self, event: Event) {
        self.emit_event(event).expect("event");
    }

    /// Spawns a token from the configured code with `init` and records it. Attach at least the
    /// existential deposit: the factory pays the new program's deposit from it and returns the
    /// rest with the reply. Every refusal (`InsufficientValue`, `BadName`, `BadSymbol`,
    /// `ReservedName`, `BadLink`, `LinkTooLong`, `BadDescription`, `SupplyError`, `NameTaken`,
    /// `SymbolTaken`) is a panic before the spawn, so the attached value comes back with the error
    /// reply. If the spawn itself fails, the reply is the zero address with the whole attached
    /// value, and `SpawnFailed` is emitted.
    #[export]
    pub async fn create_fungible_program(&mut self, init: Init) -> CommandReply<ActorId> {
        let creator = msg::source();
        let value = msg::value();
        let ed = exec::env_vars().existential_deposit;
        if value < ed {
            panic!("InsufficientValue")
        }
        check_init(&init);
        let (name_key, symbol_key) = (name_key(&init.name), symbol_key(&init.symbol));
        let (code_id, gas_for_program, gas_for_reply_deposit) = {
            let mut st = self.state.borrow_mut();
            if st.names.contains(&name_key) {
                panic!("NameTaken")
            }
            if st.symbols.contains(&symbol_key) {
                panic!("SymbolTaken")
            }
            // Taken now, so a concurrent call with a look-alike is refused while this one waits.
            st.names.insert(name_key.clone());
            st.symbols.insert(symbol_key.clone());
            // Grow the creator table here, in the part paid before the spawn, so the bookkeeping
            // after the await cannot run out of gas on a rehash (as the launchpad, P2C-09).
            st.meme_coins.reserve(1);
            (st.meme_code_id, st.gas_for_program, st.gas_for_reply_deposit)
        };

        // Until the await, a panic undoes everything above and returns the value.
        let spawned = ProgramGenerator::create_program_bytes_with_gas_for_reply(
            code_id,
            token_init_payload(&init),
            gas_for_program,
            0,
            gas_for_reply_deposit,
        )
        .unwrap_or_else(|e| panic!("SpawnFailed: {e:?}"))
        .up_to(Some(SPAWN_REPLY_TIMEOUT_BLOCKS))
        .unwrap_or_else(|_| panic!("ReplyWaitFailed"))
        .await;

        // After the await the value already belongs to the factory and a panic would keep it:
        // nothing below may panic, and a failure refunds explicitly.
        match spawned {
            Ok((address, _)) => {
                let meme_id = {
                    let mut st = self.state.borrow_mut();
                    st.meme_number = st.meme_number.saturating_add(1);
                    let meme_id = st.meme_number;
                    st.memes.insert(meme_id, MemeEntry { creator, address });
                    let record = MemeRecord {
                        name: init.name.clone(),
                        symbol: init.symbol.clone(),
                        decimals: init.decimals,
                        meme_program_id: address,
                        admins: vec![init.admin_id],
                    };
                    st.meme_coins.entry(creator).or_default().push((meme_id, record));
                    meme_id
                };
                // An event that cannot be sent must not cost the creator the token's record.
                let _ = self.emit_event(Event::MemeCreated { meme_id, meme_address: address, init });
                CommandReply::new(address).with_value(value - ed)
            }
            Err(e) => {
                {
                    let mut st = self.state.borrow_mut();
                    st.names.remove(&name_key);
                    st.symbols.remove(&symbol_key);
                }
                // The failed program's deposit returns to the factory with its termination; the
                // bound only keeps the reply itself from failing.
                let refunded = value.min(exec::value_available());
                let reason = format!("{e:?}");
                let _ = self.emit_event(Event::SpawnFailed { creator, refunded, reason });
                CommandReply::new(ActorId::zero()).with_value(refunded)
            }
        }
    }

    /// Admin: adds an admin. Every admin has every admin power.
    #[export]
    pub fn add_admin_to_factory(&mut self, admin_actor_id: ActorId) {
        let source = self.ensure_admin();
        let added = {
            let mut st = self.state.borrow_mut();
            let added = !st.admins.contains(&admin_actor_id);
            if added {
                st.admins.push(admin_actor_id);
            }
            added
        };
        if added {
            self.emit(Event::AdminAdded { updated_by: source, admin_actor_id });
        }
    }

    /// Admin: removes a token from the factory's lists (the token program itself is untouched).
    /// Its name and symbol stay taken, because the token still exists.
    #[export]
    pub fn remove_meme(&mut self, meme_id: u64) {
        let source = self.ensure_admin();
        {
            let mut st = self.state.borrow_mut();
            let Some(entry) = st.memes.remove(&meme_id) else { panic!("MemeNotFound") };
            let emptied = st.meme_coins.get_mut(&entry.creator).is_some_and(|list| {
                list.retain(|(id, _)| *id != meme_id);
                list.is_empty()
            });
            if emptied {
                st.meme_coins.remove(&entry.creator);
            }
        }
        self.emit(Event::MemeRemoved { removed_by: source, meme_id });
    }

    /// Admin: the code every later token is created from. Takes effect at once.
    #[export]
    pub fn update_code_id(&mut self, new_code_id: CodeId) {
        let source = self.ensure_admin();
        self.state.borrow_mut().meme_code_id = new_code_id;
        self.emit(Event::CodeIdUpdatedSuccessfully { updated_by: source, new_code_id });
    }

    /// Admin: gas for the token's constructor. Too little makes every spawn fail (and refund).
    #[export]
    pub fn update_gas_for_program(&mut self, new_gas_amount: u64) {
        let source = self.ensure_admin();
        self.state.borrow_mut().gas_for_program = new_gas_amount;
        self.emit(Event::GasUpdatedSuccessfully { updated_by: source, new_gas_amount });
    }

    /// Admin: gas reserved for handling the spawn's reply, at least `MIN_GAS_FOR_REPLY_DEPOSIT`.
    #[export]
    pub fn update_gas_for_reply_deposit(&mut self, new_gas_amount: u64) {
        let source = self.ensure_admin();
        check_reply_deposit(new_gas_amount);
        self.state.borrow_mut().gas_for_reply_deposit = new_gas_amount;
        self.emit(Event::GasForReplyDepositUpdated { updated_by: source, new_gas_amount });
    }

    /// Admin: removes an admin, for handing the factory to a multisig. The last admin stays.
    #[export]
    pub fn remove_admin_from_factory(&mut self, admin_actor_id: ActorId) {
        let source = self.ensure_admin();
        {
            let mut st = self.state.borrow_mut();
            let Some(pos) = st.admins.iter().position(|a| *a == admin_actor_id) else { panic!("NotAdmin") };
            if st.admins.len() == 1 {
                panic!("LastAdmin")
            }
            st.admins.remove(pos);
        }
        self.emit(Event::AdminRemoved { updated_by: source, admin_actor_id });
    }

    #[export]
    pub fn admins(&self) -> Vec<ActorId> {
        self.state.borrow().admins.clone()
    }

    #[export]
    pub fn gas_for_program(&self) -> u64 {
        self.state.borrow().gas_for_program
    }

    #[export]
    pub fn gas_for_reply_deposit(&self) -> u64 {
        self.state.borrow().gas_for_reply_deposit
    }

    #[export]
    pub fn id_to_address(&self) -> Vec<(u64, ActorId)> {
        self.state.borrow().memes.iter().map(|(id, m)| (*id, m.address)).collect()
    }

    /// Number of tokens created so far (the name keeps the live factory's spelling).
    #[export]
    pub fn mem_number(&self) -> u64 {
        self.state.borrow().meme_number
    }

    #[export]
    pub fn meme_code_id(&self) -> CodeId {
        self.state.borrow().meme_code_id
    }

    #[export]
    pub fn meme_coins(&self) -> Vec<(ActorId, Vec<(u64, MemeRecord)>)> {
        self.state.borrow().meme_coins.iter().map(|(creator, list)| (*creator, list.clone())).collect()
    }

    /// Whether `name` is taken up to look-alikes (as the launchpad's `NameTaken`).
    #[export]
    pub fn name_taken(&self, name: String) -> bool {
        self.state.borrow().names.contains(&name_key(&name))
    }

    /// Whether `symbol` (up to look-alikes) is taken or reserved (as the launchpad's `SymbolTaken`).
    #[export]
    pub fn symbol_taken(&self, symbol: String) -> bool {
        let key = symbol_key(&symbol);
        self.state.borrow().symbols.contains(&key) || is_reserved(&key)
    }
}

pub struct ClassicFactoryProgram {
    state: RefCell<State>,
}

#[sails_rs::program]
impl ClassicFactoryProgram {
    /// `config.gas_for_reply_deposit` must be at least `MIN_GAS_FOR_REPLY_DEPOSIT`. Duplicate
    /// admins are dropped.
    pub fn new(config: InitConfigFactory) -> Self {
        Self { state: RefCell::new(State::new(config)) }
    }

    pub fn meme_factory(&self) -> MemeFactoryService<'_> {
        MemeFactoryService::new(&self.state)
    }
}
