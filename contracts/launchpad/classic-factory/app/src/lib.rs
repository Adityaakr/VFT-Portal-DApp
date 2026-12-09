//! Classic factory for Tokenator, ported from `contracts/meme-factory` (sails-rs 0.2.0 / gstd 1.4.2)
//! to sails-rs 0.10.2 / gstd 1.10 (owners' decision 2026-12-04 on M-12, P3-10 and P3-11).
//!
//! The interface keeps what the frontend (`frontend/src/lib/sails/meme-factory.idl`) and the
//! indexer (`indexer/assets/meme-factory.idl`) use of the live factory: one service
//! `MemeFactory`, constructor `New(config)`, `CreateFungibleProgram` replying with the new token's
//! address, `RemoveMeme`, the queries, errors as panics, and the same events in the same order.
//! `tests/idl_compat.rs` checks every kept item and lists what was removed and added.
//!
//! What changed against the live factory:
//! - The creator's VARA is never kept on an error (P3-11). Every check runs before the spawn, and
//!   a failed check panics there, which returns the attached value with the error reply. A spawn
//!   that fails afterwards is answered with the zero address and the whole value attached to the
//!   reply. On success the factory keeps exactly the existential deposit it paid for the new
//!   program and returns the rest with the reply.
//! - Names are unique up to look-alikes and symbols are unique too, with the launchpad's rules
//!   (`tokenator-names`): `BadName`, `BadSymbol`, `ReservedName`, `NameTaken`, `SymbolTaken`,
//!   `BadLink`, `LinkTooLong`, `BadDescription`.
//! - The token it spawns is the curve token's code (`contracts/launchpad/vft`, constructor `New`),
//!   which keeps the sender's share in `TransferToUsers` (P3-10), announces its initial supply and
//!   role changes (P3-14), has no `Kill` and checks its metadata setters (RCC-08, RCC-09).
//!
//! Re-check of 2026-12-04 (stream S3; owners' decisions OD-6 (a), instant delisting, no `Kill`):
//! - RCC-14: the code id is set by the constructor only; a new token code means a new factory.
//!   One admin, handed over in two steps (`QueueChange(Admin)`, then the nominee's
//!   `AcceptAdmin`) behind a 24-hour timelock, as the launchpad's admin. The gas settings that
//!   could stop every spawn are timelocked too and have floors and ceilings. `AddAdminToFactory`,
//!   `RemoveAdminFromFactory`, `UpdateCodeId`, `UpdateGasForProgram` and
//!   `UpdateGasForReplyDeposit` are gone. Delisting (`RemoveMeme`) stays instant and announced.
//! - RCC-06 / BTC-20 / BTC-22 / BTC-41: the spawn's program id is known before the await, so the
//!   creation is recorded as pending before it, and every table is a B-tree. `MIN_GAS_FOR_PROGRAM`
//!   is 30 Ggas so even worst-case accepted metadata leaves ample unused constructor gas for the
//!   continuation, and a `gstd::critical` trap hook plus a block-height expiry ensure that any
//!   creation whose message dies after the spawn (waitlist removal or trap) is resolvable via
//!   `ResolveSpawn`.
//! - RCC-07 / BTC-21: a spawn whose reply does not come within `SPAWN_REPLY_TIMEOUT_BLOCKS` stays
//!   pending with its name, symbol and the creator's value held. The creation's own reply, when it
//!   comes later, is recorded by `handle_reply`. Anyone may then call `ResolveSpawn`: a token that
//!   was created is listed (`MemeCreated`, the creator gets the excess); a program that was never
//!   created or failed its constructor frees the name and refunds. Payouts from `ResolveSpawn`
//!   carry a reply deposit; if a transfer bounces (e.g. a program creator that cannot execute a
//!   gasless message) or is below the existential deposit, it is parked in `payouts` and the
//!   creator claims it via `ClaimPayout` (value travels on the reply).
//! - RCC-10: `MemeCoinsPage`, `AddressOf` and `MemeIdOf` answer in bounded gas; `MemeCoins` and
//!   `IdToAddress` stay for the live interface's consumers but grow with the table.
//!
//! G3 review (stream G4-names):
//! - RCC-08: `RemoveMeme` frees the delisted token's name and symbol, so a name squatted for the
//!   price of one existential deposit can be given back by the admin (delisting stays instant
//!   and announced, OD-6). The token program itself is untouched; once a look-alike is created
//!   again, the delisted one is no longer the factory's (`MemeIdOf` answers `None` for it).
//! - RCC-09: the token code applies the creation rules in its own constructor too, so a program
//!   of this code id carries metadata the rules allow even when nobody created it through a
//!   factory.
#![no_std]

extern crate alloc;

use alloc::rc::Rc;
use gstd::prog::ProgramGenerator;
use sails_rs::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    gstd::{exec, msg},
    prelude::*,
};
use tokenator_names::{
    check_external_links, description_ok, name_keys, name_ok, name_reserved, symbol_keys, symbol_ok, symbol_reserved,
};

pub type MemeId = u64;

/// Lowest gas the factory reserves for the reply to a spawn. Without enough, the reply that wakes
/// `CreateFungibleProgram` cannot be handled, the message only wakes at its timeout and refunds a
/// creator whose token may exist. Same floor as the launchpad's `MIN_REPLY_DEPOSIT`.
pub const MIN_GAS_FOR_REPLY_DEPOSIT: u64 = 10_000_000_000;
/// Lowest gas for the token's constructor: covers the worst-shaped accepted metadata (~16.9 Ggas
/// in gtest, ~14.7 Ggas on node) plus continuation headroom at scale so the creation continuation
/// is not starved of unused constructor gas (RCC-14, BTC-22, BTC-41).
pub const MIN_GAS_FOR_PROGRAM: u64 = 30_000_000_000;
/// Highest value of either gas setting: a creation must still fit a block with room to spare.
pub const MAX_GAS_SETTING: u64 = 100_000_000_000;
/// Blocks `CreateFungibleProgram` waits for the token to answer.
pub const SPAWN_REPLY_TIMEOUT_BLOCKS: u32 = 100;
/// Blocks past `SPAWN_REPLY_TIMEOUT_BLOCKS` after which `ResolveSpawn` accepts a pending entry
/// even if the creation message died without marking `timed_out` (BTC-20).
pub const SPAWN_RESOLVE_MARGIN_BLOCKS: u32 = 10;
/// Constructor of the token code: `New(init: Init)`, transfers open from the start.
pub const TOKEN_CONSTRUCTOR: &str = "New";
/// One day at 3-second blocks.
pub const DAY_BLOCKS: u32 = 28_800;
/// Blocks an admin change waits between `QueueChange` and `ApplyChange` (24 hours), as the
/// launchpad's timelock. A constant, so no admin call can shorten it.
pub const ADMIN_DELAY_BLOCKS: u32 = DAY_BLOCKS;
/// Blocks after its eta during which a queued change may still be applied (14 days).
pub const ADMIN_GRACE_BLOCKS: u32 = 14 * DAY_BLOCKS;
/// Blocks a nomination stays open for the nominee's `AcceptAdmin` (14 days, OD-12).
pub const NOMINATION_BLOCKS: u32 = 14 * DAY_BLOCKS;
/// Most admin changes queued at once.
pub const MAX_QUEUED_CHANGES: usize = 16;
/// Most records one page query returns.
pub const MAX_PAGE: u32 = 100;

#[derive(Debug, Clone, Encode, Decode, TypeInfo)]
pub struct InitConfigFactory {
    /// The token code. Fixed for the life of the factory (RCC-14).
    pub meme_code_id: CodeId,
    /// The admin, optionally followed by a nominee who takes over with `AcceptAdmin` without the
    /// timelock (for handing a freshly deployed factory to a multisig). One or two distinct,
    /// non-zero accounts.
    pub factory_admin_account: Vec<ActorId>,
    /// `MIN_GAS_FOR_PROGRAM` to `MAX_GAS_SETTING`.
    pub gas_for_program: u64,
    /// `MIN_GAS_FOR_REPLY_DEPOSIT` to `MAX_GAS_SETTING`.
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

/// An admin change waiting out the timelock (RCC-14).
#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, TypeInfo)]
pub enum FactoryChange {
    /// Nominates the next admin; it takes over when it calls `AcceptAdmin`.
    Admin(ActorId),
    /// Gas for the token's constructor, `MIN_GAS_FOR_PROGRAM` to `MAX_GAS_SETTING`.
    GasForProgram(u64),
    /// Gas reserved for the spawn's reply, `MIN_GAS_FOR_REPLY_DEPOSIT` to `MAX_GAS_SETTING`.
    GasForReplyDeposit(u64),
}

#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, TypeInfo)]
pub struct QueuedChange {
    pub id: u64,
    pub change: FactoryChange,
    /// First block at which `ApplyChange` accepts it.
    pub eta: u32,
    /// First block at which it has lapsed.
    pub expires_at: u32,
}

/// A creation whose token has not answered yet (RCC-06, RCC-07).
#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, TypeInfo)]
pub struct PendingSpawn {
    pub creator: ActorId,
    /// What the creator attached, held until the spawn is resolved.
    pub value: u128,
    /// The creation's own wait ran out: `ResolveSpawn` settles it once the reply is in.
    pub timed_out: bool,
    /// The creation's reply, recorded by `handle_reply` when it came: `true` the token was
    /// created, `false` the creation failed. `None`: no reply yet.
    pub created: Option<bool>,
}

/// What `ResolveSpawn` found.
#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, TypeInfo)]
pub enum SpawnResolution {
    /// The token exists: it is listed under this id and the creator got the excess value.
    Listed(MemeId),
    /// The token was never created or failed its constructor: the name is free again and the
    /// creator got this much back.
    Refunded(u128),
    /// No clear answer (the query timed out or the token is not initialised yet): try again.
    Unresolved,
}

// Events are encoded once and never stored, and `MemeCreated` must carry the whole `Init`.
#[allow(clippy::large_enum_variant)]
#[event]
#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, TypeInfo)]
pub enum Event {
    MemeCreated { meme_id: MemeId, meme_address: ActorId, init: Init },
    /// A token was delisted (`RemoveMeme`, instant). The token program is untouched.
    MemeRemoved { removed_by: ActorId, meme_id: MemeId },
    /// A timelocked `GasForProgram` change was applied.
    GasUpdatedSuccessfully { updated_by: ActorId, new_gas_amount: u64 },
    /// Never emitted: the code id is fixed (RCC-14). Kept so later events keep their index.
    CodeIdUpdatedSuccessfully { updated_by: ActorId, new_code_id: CodeId },
    /// Never emitted: there is one admin (RCC-14); see `AdminAccepted`. Kept for the index.
    AdminAdded { updated_by: ActorId, admin_actor_id: ActorId },
    // Additions (the live interface's events above keep their names, fields and order).
    /// A timelocked `GasForReplyDeposit` change was applied.
    GasForReplyDepositUpdated { updated_by: ActorId, new_gas_amount: u64 },
    /// Never emitted: there is one admin (RCC-14). Kept for the index.
    AdminRemoved { updated_by: ActorId, admin_actor_id: ActorId },
    /// The token program could not be created; `refunded` went back to `creator`.
    SpawnFailed { creator: ActorId, refunded: u128, reason: String },
    /// An admin change entered the timelock; it can be applied from block `eta`.
    ChangeQueued { id: u64, change: FactoryChange, eta: u32 },
    ChangeApplied { id: u64 },
    ChangeCancelled { id: u64 },
    /// `admin` may take over with `AcceptAdmin` until block `expires_at`; `None` withdraws it.
    AdminNominated { admin: Option<ActorId>, expires_at: u32 },
    AdminAccepted { previous: ActorId, admin: ActorId },
    /// The token did not answer in time: the name and the creator's `value` are held until
    /// `ResolveSpawn(program)`.
    SpawnPending { creator: ActorId, program: ActorId, value: u128 },
}

struct Meme {
    creator: ActorId,
    record: MemeRecord,
}

/// What the factory keeps of a pending creation besides `PendingSpawn`.
struct Spawn {
    info: PendingSpawn,
    /// The creation message, whose reply `handle_reply` records.
    message: MessageId,
    /// Block the creation started waiting; used as a time-based fallback for `ResolveSpawn`
    /// if the creation message dies without marking `timed_out` (BTC-20).
    created_at: u32,
    init: Init,
    name_keys: (String, Option<String>),
    symbol_keys: (String, Option<String>),
}

pub struct State {
    meme_number: MemeId,
    meme_code_id: CodeId,
    admin: ActorId,
    /// The nominee and the block its nomination lapses at.
    pending_admin: Option<(ActorId, u32)>,
    queued_changes: Vec<QueuedChange>,
    next_change_id: u64,
    gas_for_program: u64,
    gas_for_reply_deposit: u64,
    memes: BTreeMap<MemeId, Meme>,
    by_creator: BTreeSet<(ActorId, MemeId)>,
    by_address: BTreeMap<ActorId, MemeId>,
    pending: BTreeMap<ActorId, Spawn>,
    /// Creation message of each pending spawn, to the program.
    pending_by_message: BTreeMap<MessageId, ActorId>,
    /// Look-alike keys of every name and symbol created or being created (`tokenator-names`).
    names: BTreeSet<String>,
    symbols: BTreeSet<String>,
    /// Parked payouts for creators whose `ResolveSpawn` transfer bounced (e.g. program creators)
    /// or was below the existential deposit (BTC-21). Claimed via `ClaimPayout`.
    payouts: BTreeMap<ActorId, u128>,
    /// `ResolveSpawn` value sends awaiting their reply; an error reply re-credits `payouts`.
    payouts_in_flight: BTreeMap<MessageId, (ActorId, u128)>,
    /// Sum of values currently parked in `payouts`.
    total_payouts: u128,
}

impl State {
    fn new(config: InitConfigFactory) -> Self {
        check_gas_for_program(config.gas_for_program);
        check_reply_deposit(config.gas_for_reply_deposit);
        let accounts = config.factory_admin_account;
        let (admin, nominee) = match accounts.as_slice() {
            [admin] => (*admin, None),
            [admin, nominee] if admin != nominee => (*admin, Some(*nominee)),
            _ => panic!("BadConfig: one admin, optionally followed by a different nominee"),
        };
        if admin.is_zero() || nominee.is_some_and(|n| n.is_zero()) {
            panic!("BadConfig: zero admin")
        }
        if config.meme_code_id == CodeId::zero() {
            panic!("BadConfig: zero code id")
        }
        let expires_at = exec::block_height().saturating_add(NOMINATION_BLOCKS);
        Self {
            meme_number: 0,
            meme_code_id: config.meme_code_id,
            admin,
            pending_admin: nominee.map(|n| (n, expires_at)),
            queued_changes: Vec::new(),
            next_change_id: 0,
            gas_for_program: config.gas_for_program,
            gas_for_reply_deposit: config.gas_for_reply_deposit,
            memes: BTreeMap::new(),
            by_creator: BTreeSet::new(),
            by_address: BTreeMap::new(),
            pending: BTreeMap::new(),
            pending_by_message: BTreeMap::new(),
            names: BTreeSet::new(),
            symbols: BTreeSet::new(),
            payouts: BTreeMap::new(),
            payouts_in_flight: BTreeMap::new(),
            total_payouts: 0,
        }
    }

    /// Takes a pending spawn out of both tables. B-tree removals only: safe after an await.
    fn take_pending(&mut self, program: &ActorId) -> Option<Spawn> {
        let spawn = self.pending.remove(program)?;
        self.pending_by_message.remove(&spawn.message);
        Some(spawn)
    }

    /// Takes a pending spawn whose creation failed and frees its name and symbol.
    fn take_failed(&mut self, program: &ActorId) -> Option<Spawn> {
        let spawn = self.take_pending(program)?;
        self.names.remove(&spawn.name_keys.0);
        if let Some(k) = &spawn.name_keys.1 {
            self.names.remove(k);
        }
        self.symbols.remove(&spawn.symbol_keys.0);
        if let Some(k) = &spawn.symbol_keys.1 {
            self.symbols.remove(k);
        }
        Some(spawn)
    }

    /// From `handle_reply`: records the reply to a creation message, or re-credits a bounced
    /// `ResolveSpawn` payout (BTC-21).
    fn on_reply(&mut self, reply_to: MessageId, is_error: bool) {
        if let Some((to, amount)) = self.payouts_in_flight.remove(&reply_to) {
            if is_error {
                self.credit_payout(to, amount);
            }
            return;
        }
        if let Some(program) = self.pending_by_message.get(&reply_to) {
            if let Some(spawn) = self.pending.get_mut(program) {
                spawn.info.created = Some(!is_error);
            }
        }
    }

    fn credit_payout(&mut self, to: ActorId, amount: u128) {
        if amount == 0 {
            return;
        }
        let entry = self.payouts.entry(to).or_default();
        *entry = entry.saturating_add(amount);
        self.total_payouts = self.total_payouts.saturating_add(amount);
    }

    /// Lists a created token. B-tree inserts only: safe after an await.
    fn list(&mut self, creator: ActorId, address: ActorId, init: &Init) -> MemeId {
        self.meme_number = self.meme_number.saturating_add(1);
        let meme_id = self.meme_number;
        let record = MemeRecord {
            name: init.name.clone(),
            symbol: init.symbol.clone(),
            decimals: init.decimals,
            meme_program_id: address,
            admins: vec![init.admin_id],
        };
        self.memes.insert(meme_id, Meme { creator, record });
        self.by_creator.insert((creator, meme_id));
        self.by_address.insert(address, meme_id);
        meme_id
    }
}

fn check_reply_deposit(gas: u64) {
    if !(MIN_GAS_FOR_REPLY_DEPOSIT..=MAX_GAS_SETTING).contains(&gas) {
        panic!("BadConfig: reply deposit outside {MIN_GAS_FOR_REPLY_DEPOSIT}..={MAX_GAS_SETTING}")
    }
}

fn check_gas_for_program(gas: u64) {
    if !(MIN_GAS_FOR_PROGRAM..=MAX_GAS_SETTING).contains(&gas) {
        panic!("BadConfig: constructor gas outside {MIN_GAS_FOR_PROGRAM}..={MAX_GAS_SETTING}")
    }
}

/// Calls that move no VARA: a value sent to them would stay in the factory.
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
    if name_reserved(&init.name) || symbol_reserved(&init.symbol) {
        panic!("ReservedName")
    }
    let l = &init.external_links;
    if let Err(reason) = check_external_links(
        &l.image,
        l.website.as_deref(),
        l.telegram.as_deref(),
        l.twitter.as_deref(),
        l.discord.as_deref(),
        l.tokenomics.as_deref(),
    ) {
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

/// Sends `value` to `to` with a reply deposit so a bounced transfer (e.g. to a program creator)
/// is caught in `handle_reply` and parked for `ClaimPayout` (BTC-21). Sub-ED amounts or refused
/// sends are parked directly. Panics `ReplyDepositFailed` if the send was queued but the reply
/// deposit could not be paid (caller has no awaits, so panic reverts cleanly).
fn pay_or_park(st: &mut State, to: ActorId, value: u128, ed: u128, reply_deposit: u64) {
    if value == 0 {
        return;
    }
    if value < ed {
        st.credit_payout(to, value);
        return;
    }
    let Ok(id) = msg::send_bytes_with_gas(to, [], 0, value) else {
        st.credit_payout(to, value);
        return;
    };
    if reply_deposit != 0 {
        exec::reply_deposit(id, reply_deposit).unwrap_or_else(|_| panic!("ReplyDepositFailed"));
    }
    st.payouts_in_flight.insert(id, (to, value));
}

pub struct MemeFactoryService<'a> {
    state: &'a Rc<RefCell<State>>,
}

impl<'a> MemeFactoryService<'a> {
    pub fn new(state: &'a Rc<RefCell<State>>) -> Self {
        Self { state }
    }

    /// Panics unless the caller is the admin and sent no value; returns the caller.
    fn ensure_admin(&self) -> ActorId {
        ensure_no_value();
        let source = msg::source();
        if self.state.borrow().admin != source {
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

    /// Spawns a token from the factory's code with `init` and records it. Attach at least the
    /// existential deposit: the factory pays the new program's deposit from it and returns the
    /// rest with the reply. Every refusal (`InsufficientValue`, `BadName`, `BadSymbol`,
    /// `ReservedName`, `BadLink`, `LinkTooLong`, `BadDescription`, `SupplyError`, `NameTaken`,
    /// `SymbolTaken`) is a panic before the spawn, so the attached value comes back with the error
    /// reply. If the spawn itself fails, the reply is the zero address with the whole attached
    /// value, and `SpawnFailed` is emitted. If the token does not answer within
    /// `SPAWN_REPLY_TIMEOUT_BLOCKS`, the reply is the zero address without value, `SpawnPending`
    /// is emitted, and `ResolveSpawn` settles it later.
    #[export]
    pub async fn create_fungible_program(&mut self, init: Init) -> CommandReply<ActorId> {
        let creator = msg::source();
        let value = msg::value();
        let ed = exec::env_vars().existential_deposit;
        if value < ed {
            panic!("InsufficientValue")
        }
        check_init(&init);
        let (name_k, symbol_k) = (name_keys(&init.name), symbol_keys(&init.symbol));
        let (code_id, gas_for_program, gas_for_reply_deposit) = {
            let st = self.state.borrow();
            if st.names.contains(&name_k.0) || name_k.1.as_ref().is_some_and(|k| st.names.contains(k)) {
                panic!("NameTaken")
            }
            if st.symbols.contains(&symbol_k.0) || symbol_k.1.as_ref().is_some_and(|k| st.symbols.contains(k)) {
                panic!("SymbolTaken")
            }
            (st.meme_code_id, st.gas_for_program, st.gas_for_reply_deposit)
        };

        let spawn = ProgramGenerator::create_program_bytes_with_gas_for_reply(
            code_id,
            token_init_payload(&init),
            gas_for_program,
            0,
            gas_for_reply_deposit,
        )
        .unwrap_or_else(|e| panic!("SpawnFailed: {e:?}"))
        .up_to(Some(SPAWN_REPLY_TIMEOUT_BLOCKS))
        .unwrap_or_else(|_| panic!("ReplyWaitFailed"));
        let (program, message) = (spawn.program_id, spawn.waiting_reply_to);

        // Recorded before the await (RCC-06): the name and symbol are taken, so a concurrent call
        // with a look-alike is refused while this one waits, and the creation is known even if
        // the reply never wakes this message (RCC-07). Until the await, a panic undoes all of it
        // and returns the value.
        let created_at = exec::block_height();
        {
            let mut st = self.state.borrow_mut();
            st.names.insert(name_k.0.clone());
            if let Some(k) = &name_k.1 {
                st.names.insert(k.clone());
            }
            st.symbols.insert(symbol_k.0.clone());
            if let Some(k) = &symbol_k.1 {
                st.symbols.insert(k.clone());
            }
            let info = PendingSpawn { creator, value, timed_out: false, created: None };
            st.pending.insert(
                program,
                Spawn { info, message, created_at, init, name_keys: name_k, symbol_keys: symbol_k },
            );
            st.pending_by_message.insert(message, program);
        }

        // If this message traps or is removed from the waitlist after the await, mark the pending
        // entry timed out so `ResolveSpawn` can settle it immediately (BTC-20, BTC-22).
        let hook_state = Rc::clone(self.state);
        gstd::critical::set_hook(move || {
            if let Some(spawn) = hook_state.borrow_mut().pending.get_mut(&program) {
                spawn.info.timed_out = true;
            }
        });

        let spawned = spawn.await;

        // After the await the value already belongs to the factory and a panic would keep it:
        // nothing below may panic, and every table is a B-tree, so no insert rehashes.
        match spawned {
            Ok((address, _)) => {
                let (meme_id, init) = {
                    let mut st = self.state.borrow_mut();
                    let Some(spawn) = st.take_pending(&program) else {
                        // Already settled by `ResolveSpawn`.
                        return CommandReply::new(address);
                    };
                    (st.list(creator, address, &spawn.init), spawn.init)
                };
                // An event that cannot be sent must not cost the creator the token's record.
                let _ = self.emit_event(Event::MemeCreated { meme_id, meme_address: address, init });
                CommandReply::new(address).with_value(value - ed)
            }
            Err(e) if e.timed_out() => {
                if let Some(spawn) = self.state.borrow_mut().pending.get_mut(&program) {
                    spawn.info.timed_out = true;
                }
                let _ = self.emit_event(Event::SpawnPending { creator, program, value });
                CommandReply::new(ActorId::zero())
            }
            Err(e) => {
                let Some(refunded) = ({
                    let mut st = self.state.borrow_mut();
                    // Only refund if this creation is still pending: `ResolveSpawn` may have
                    // already settled it after expiry (BTC-20).
                    st.take_failed(&program).map(|_| {
                        let available = exec::value_available().saturating_sub(st.total_payouts);
                        value.min(available)
                    })
                }) else {
                    return CommandReply::new(ActorId::zero());
                };
                let reason = format!("{e:?}");
                let _ = self.emit_event(Event::SpawnFailed { creator, refunded, reason });
                CommandReply::new(ActorId::zero()).with_value(refunded)
            }
        }
    }

    /// Settles a creation whose token did not answer in time (`SpawnPending`), or whose creation
    /// message died after the spawn (BTC-20), from the creation's own reply recorded by
    /// `handle_reply`. Anyone may call it; attach no value. It does not wait for anything.
    /// - Created: the token is listed (`MemeCreated`) and the creator gets its value minus the
    ///   existential deposit, as a normal creation would have.
    /// - Failed: the name and symbol are free again and the creator gets its whole value back
    ///   (`SpawnFailed`).
    /// - No reply yet: nothing changes (`Unresolved`); call it again later.
    ///
    /// If the payout transfer bounces (e.g. a program creator) or is below ED, the value is parked
    /// and the creator claims it via `ClaimPayout` (BTC-21).
    ///
    /// Refused: `NotPending` (no such pending creation), `SpawnInFlight` (the creation is still
    /// waiting and will settle itself).
    #[export]
    pub fn resolve_spawn(&mut self, program: ActorId) -> SpawnResolution {
        ensure_no_value();
        let ed = exec::env_vars().existential_deposit;
        let now = exec::block_height();
        let mut st = self.state.borrow_mut();
        let Some(spawn) = st.pending.get(&program) else { panic!("NotPending") };
        let expired = now
            > spawn
                .created_at
                .saturating_add(SPAWN_REPLY_TIMEOUT_BLOCKS)
                .saturating_add(SPAWN_RESOLVE_MARGIN_BLOCKS);
        if !spawn.info.timed_out && !expired {
            panic!("SpawnInFlight")
        }
        let reply_deposit = st.gas_for_reply_deposit;
        match spawn.info.created {
            None => SpawnResolution::Unresolved,
            Some(true) => {
                let Some(spawn) = st.take_pending(&program) else { return SpawnResolution::Unresolved };
                let creator = spawn.info.creator;
                let meme_id = st.list(creator, program, &spawn.init);
                pay_or_park(&mut st, creator, spawn.info.value.saturating_sub(ed), ed, reply_deposit);
                drop(st);
                let _ = self.emit_event(Event::MemeCreated { meme_id, meme_address: program, init: spawn.init });
                SpawnResolution::Listed(meme_id)
            }
            Some(false) => {
                let Some(spawn) = st.take_failed(&program) else { return SpawnResolution::Unresolved };
                let creator = spawn.info.creator;
                let available = exec::value_available().saturating_sub(st.total_payouts);
                let refunded = spawn.info.value.min(available);
                pay_or_park(&mut st, creator, refunded, ed, reply_deposit);
                drop(st);
                let reason = String::from("creation failed after the wait");
                let _ = self.emit_event(Event::SpawnFailed { creator, refunded, reason });
                SpawnResolution::Refunded(refunded)
            }
        }
    }

    /// Claims value parked for the caller from a bounced or sub-ED `ResolveSpawn` payout (BTC-21).
    /// Because value travels on the reply, program creators (multisigs, DAOs, contracts) receive it
    /// directly without bouncing.
    #[export]
    pub fn claim_payout(&mut self) -> CommandReply<u128> {
        ensure_no_value();
        let caller = msg::source();
        let ed = exec::env_vars().existential_deposit;
        let amount = {
            let mut st = self.state.borrow_mut();
            let amount = st.payouts.remove(&caller).unwrap_or(0);
            if amount == 0 {
                panic!("NothingToClaim")
            }
            if amount < ed {
                panic!("BelowExistentialDeposit")
            }
            st.total_payouts = st.total_payouts.saturating_sub(amount);
            amount
        };
        CommandReply::new(amount).with_value(amount)
    }

    /// VARA parked for `who` from bounced or sub-ED `ResolveSpawn` payouts (BTC-21).
    #[export]
    pub fn pending_payout(&self, who: ActorId) -> u128 {
        self.state.borrow().payouts.get(&who).copied().unwrap_or(0)
    }

    /// Admin: delists a token at once (owners' decision OD-6) and announces it with
    /// `MemeRemoved`. The token program is untouched. Its name and symbol are free again (RCC-08):
    /// delisting is how a name held for squatting goes back to everyone, and a token the factory
    /// no longer lists is not shown as the name's holder.
    #[export]
    pub fn remove_meme(&mut self, meme_id: u64) {
        let source = self.ensure_admin();
        {
            let mut st = self.state.borrow_mut();
            let Some(meme) = st.memes.remove(&meme_id) else { panic!("MemeNotFound") };
            st.by_creator.remove(&(meme.creator, meme_id));
            st.by_address.remove(&meme.record.meme_program_id);
            let (nk0, nk1) = name_keys(&meme.record.name);
            st.names.remove(&nk0);
            if let Some(k) = nk1 {
                st.names.remove(&k);
            }
            let (sk0, sk1) = symbol_keys(&meme.record.symbol);
            st.symbols.remove(&sk0);
            if let Some(k) = sk1 {
                st.symbols.remove(&k);
            }
        }
        self.emit(Event::MemeRemoved { removed_by: source, meme_id });
    }

    /// Admin: puts a change in the timelock. It can be applied `ADMIN_DELAY_BLOCKS` (24 hours)
    /// from now by the admin, and lapses `ADMIN_GRACE_BLOCKS` after that. A gas value outside its
    /// bounds is refused here.
    #[export]
    pub fn queue_change(&mut self, change: FactoryChange) -> u64 {
        self.ensure_admin();
        match &change {
            FactoryChange::Admin(admin) if admin.is_zero() => panic!("ZeroAddress"),
            FactoryChange::Admin(_) => {}
            FactoryChange::GasForProgram(gas) => check_gas_for_program(*gas),
            FactoryChange::GasForReplyDeposit(gas) => check_reply_deposit(*gas),
        }
        let now = exec::block_height();
        let queued = {
            let mut st = self.state.borrow_mut();
            st.queued_changes.retain(|q| now < q.expires_at);
            if st.queued_changes.len() >= MAX_QUEUED_CHANGES {
                panic!("TooManyQueuedChanges")
            }
            let eta = now.saturating_add(ADMIN_DELAY_BLOCKS);
            let queued =
                QueuedChange { id: st.next_change_id, change, eta, expires_at: eta.saturating_add(ADMIN_GRACE_BLOCKS) };
            st.next_change_id += 1;
            st.queued_changes.push(queued.clone());
            queued
        };
        self.emit(Event::ChangeQueued { id: queued.id, change: queued.change, eta: queued.eta });
        queued.id
    }

    /// Admin: applies a queued change once its timelock has passed. A gas change takes effect
    /// for the next creation; an admin change nominates the new admin, who takes over with
    /// `AcceptAdmin`.
    #[export]
    pub fn apply_change(&mut self, id: u64) {
        let source = self.ensure_admin();
        let now = exec::block_height();
        let change = {
            let mut st = self.state.borrow_mut();
            let at = st.queued_changes.iter().position(|q| q.id == id).unwrap_or_else(|| panic!("ChangeNotFound"));
            let q = &st.queued_changes[at];
            if now < q.eta {
                panic!("ChangeNotReady")
            }
            if now >= q.expires_at {
                panic!("ChangeExpired")
            }
            st.queued_changes.remove(at).change
        };
        match change {
            FactoryChange::Admin(admin) => {
                let nominee = {
                    let mut st = self.state.borrow_mut();
                    let expires_at = now.saturating_add(NOMINATION_BLOCKS);
                    st.pending_admin = (admin != st.admin).then_some((admin, expires_at));
                    st.pending_admin
                };
                self.emit(Event::AdminNominated { admin: nominee.map(|n| n.0), expires_at: nominee.map_or(0, |n| n.1) });
            }
            FactoryChange::GasForProgram(gas) => {
                self.state.borrow_mut().gas_for_program = gas;
                self.emit(Event::GasUpdatedSuccessfully { updated_by: source, new_gas_amount: gas });
            }
            FactoryChange::GasForReplyDeposit(gas) => {
                self.state.borrow_mut().gas_for_reply_deposit = gas;
                self.emit(Event::GasForReplyDepositUpdated { updated_by: source, new_gas_amount: gas });
            }
        }
        self.emit(Event::ChangeApplied { id });
    }

    /// Admin: drops a queued change before it is applied.
    #[export]
    pub fn cancel_change(&mut self, id: u64) {
        self.ensure_admin();
        {
            let mut st = self.state.borrow_mut();
            let at = st.queued_changes.iter().position(|q| q.id == id).unwrap_or_else(|| panic!("ChangeNotFound"));
            st.queued_changes.remove(at);
        }
        self.emit(Event::ChangeCancelled { id });
    }

    /// Admin: withdraws a pending nomination at once (it only takes power away).
    #[export]
    pub fn clear_admin_nomination(&mut self) {
        self.ensure_admin();
        self.state.borrow_mut().pending_admin = None;
        self.emit(Event::AdminNominated { admin: None, expires_at: 0 });
    }

    /// The nominee takes over as admin, before its nomination lapses. Changes the previous admin
    /// queued are dropped, so the new admin starts from an empty timelock.
    #[export]
    pub fn accept_admin(&mut self) {
        ensure_no_value();
        let admin = msg::source();
        let now = exec::block_height();
        let (previous, dropped) = {
            let mut st = self.state.borrow_mut();
            match st.pending_admin {
                Some((nominee, expires_at)) if nominee == admin && now < expires_at => {}
                Some((nominee, _)) if nominee == admin => panic!("NominationExpired"),
                _ => panic!("NotPendingAdmin"),
            }
            let previous = core::mem::replace(&mut st.admin, admin);
            st.pending_admin = None;
            (previous, core::mem::take(&mut st.queued_changes))
        };
        for q in dropped {
            self.emit(Event::ChangeCancelled { id: q.id });
        }
        self.emit(Event::AdminAccepted { previous, admin });
    }

    /// The admin, as a list of one (the live interface's shape).
    #[export]
    pub fn admins(&self) -> Vec<ActorId> {
        vec![self.state.borrow().admin]
    }

    /// The nominee and the block its nomination lapses at.
    #[export]
    pub fn pending_admin(&self) -> Option<(ActorId, u32)> {
        self.state.borrow().pending_admin
    }

    /// Changes waiting out the timelock, oldest first (lapsed ones included until the next
    /// `QueueChange` prunes them).
    #[export]
    pub fn queued_changes(&self) -> Vec<QueuedChange> {
        self.state.borrow().queued_changes.clone()
    }

    #[export]
    pub fn gas_for_program(&self) -> u64 {
        self.state.borrow().gas_for_program
    }

    #[export]
    pub fn gas_for_reply_deposit(&self) -> u64 {
        self.state.borrow().gas_for_reply_deposit
    }

    /// Every listed token. Grows with the table: use `AddressOf`, `MemeIdOf` or `MemeCoinsPage`
    /// (RCC-10).
    #[export]
    pub fn id_to_address(&self) -> Vec<(u64, ActorId)> {
        self.state.borrow().memes.iter().map(|(id, m)| (*id, m.record.meme_program_id)).collect()
    }

    /// The address of a listed token.
    #[export]
    pub fn address_of(&self, meme_id: u64) -> Option<ActorId> {
        self.state.borrow().memes.get(&meme_id).map(|m| m.record.meme_program_id)
    }

    /// The id under which a token address is listed, if this factory lists it.
    #[export]
    pub fn meme_id_of(&self, address: ActorId) -> Option<u64> {
        self.state.borrow().by_address.get(&address).copied()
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

    /// Every listed token by creator. Grows with the table: use `MemeCoinsPage` (RCC-10).
    #[export]
    pub fn meme_coins(&self) -> Vec<(ActorId, Vec<(u64, MemeRecord)>)> {
        let st = self.state.borrow();
        let mut out: Vec<(ActorId, Vec<(u64, MemeRecord)>)> = Vec::new();
        for (creator, id) in &st.by_creator {
            let record = st.memes[id].record.clone();
            match out.last_mut() {
                Some((c, list)) if c == creator => list.push((*id, record)),
                _ => out.push((*creator, vec![(*id, record)])),
            }
        }
        out
    }

    /// Listed tokens with ids from `from_id` on, at most `limit` (up to `MAX_PAGE`), each with
    /// its creator. Continue from the last id plus one.
    #[export]
    pub fn meme_coins_page(&self, from_id: u64, limit: u32) -> Vec<(u64, ActorId, MemeRecord)> {
        let st = self.state.borrow();
        st.memes
            .range(from_id..)
            .take(limit.min(MAX_PAGE) as usize)
            .map(|(id, m)| (*id, m.creator, m.record.clone()))
            .collect()
    }

    /// A creation waiting for its token's answer (`SpawnPending`), by the token's address.
    #[export]
    pub fn pending_spawn(&self, program: ActorId) -> Option<PendingSpawn> {
        self.state.borrow().pending.get(&program).map(|s| s.info.clone())
    }

    /// Whether `name` is taken up to look-alikes (as the launchpad's `NameTaken`).
    #[export]
    pub fn name_taken(&self, name: String) -> bool {
        let (k0, k1) = name_keys(&name);
        let st = self.state.borrow();
        st.names.contains(&k0) || k1.as_ref().is_some_and(|k| st.names.contains(k))
    }

    /// Whether `symbol` (up to look-alikes) is taken or reserved (as the launchpad's `SymbolTaken`).
    #[export]
    pub fn symbol_taken(&self, symbol: String) -> bool {
        let (k0, k1) = symbol_keys(&symbol);
        let st = self.state.borrow();
        st.symbols.contains(&k0) || k1.as_ref().is_some_and(|k| st.symbols.contains(k)) || symbol_reserved(&symbol)
    }
}

pub struct ClassicFactoryProgram {
    state: Rc<RefCell<State>>,
}

#[sails_rs::program]
impl ClassicFactoryProgram {
    /// `config.factory_admin_account` is the admin, optionally followed by a nominee; the gas
    /// settings must be within their bounds. The code id is fixed from here on.
    pub fn new(config: InitConfigFactory) -> Self {
        Self { state: Rc::new(RefCell::new(State::new(config))) }
    }

    pub fn meme_factory(&self) -> MemeFactoryService<'_> {
        MemeFactoryService::new(&self.state)
    }

    /// Records the reply to a creation message that came after the creation stopped waiting
    /// (RCC-07), so `ResolveSpawn` can settle it even when the program was never created and
    /// cannot be asked.
    #[handle_reply]
    #[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
    fn on_reply(&self) {
        let (Ok(reply_to), Ok(code)) = (msg::reply_to(), msg::reply_code()) else {
            return;
        };
        self.state.borrow_mut().on_reply(reply_to, code.is_error());
    }
}
