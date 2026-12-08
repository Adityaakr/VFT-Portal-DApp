//! Tokenator extended VFT, ported from `contracts/fungible-token` (sails-rs 0.2.0 / gstd 1.4.2)
//! to sails-rs 0.10.2 / gstd 1.10 so it can be built and tested with the launchpad.
//!
//! The IDL keeps everything in `contracts/fungible-token/wasm/vft.idl`: one service named
//! `Vft`, the same constructor `New(init: Init)`, the same method names and the same events,
//! so the indexer, the frontend client and the launchpad's hand-written encoders keep working
//! against either build. It adds events the original lacks (audit 2026-12-03, P3-14):
//! `Initialized` from the constructor and `RoleGranted` / `RoleRevoked` for every role change;
//! clients built from the original IDL skip them.
//!
//! One addition for curve launches: `NewLocked` creates the token with transfers locked. While
//! locked, a transfer must have an admin (the launchpad) as sender or recipient, so the token can
//! only move between a holder and the launchpad. Nobody can seed a DEX pool before the launchpad
//! lists the token; the launchpad calls `UnlockTransfers` once its liquidity is in.
//!
//! Balances and allowances are ordered maps (re-check of 2026-12-04, RCB-01, RCG-01/02): a hash
//! table rebuilds itself when it is full (448 x 2^k holders), and every transfer the launchpad, the
//! RivrDEX pair or anyone else sends with a fixed gas budget would then have to pay for that
//! rebuild. An ordered map grows one node at a time, so no transfer costs much more than the last.
//!
//! The launchpad moves a trade's tokens with `TransferSeq` / `TransferFromSeq`, which record the
//! trade's sequence number when they move tokens (`LastAdminSeq`). A trade whose reply was lost is
//! then decided from that number, not from a balance that anyone can raise by sending tokens to the
//! launchpad (RCC-13).
//!
//! Re-check of 2026-12-04 (stream S3): the token has no `Kill` (RCC-08: a killed token kept its
//! name reserved in the Classic factory and returned its deposit, so a name could be held for
//! gas only); the metadata setters apply the creation rules of `tokenator-names` (RCC-09); and
//! each role is held by at most `MAX_ROLE_HOLDERS` accounts (RCE-07: the indexer stores the
//! admins of every token).
//!
//! G3 review (stream G4-names, RCC-09, G3-C-03): the constructors apply the same rules as the
//! launchpad and the Classic factory (`tokenator-names`: name, symbol, reserved names, links,
//! description), so a program of this code id never carries a brand name, a `javascript:` image
//! or a bidi override, also when someone instantiates the code directly instead of through a
//! factory. Uniqueness is the factories' (a direct instance is in no registry).
#![no_std]

use sails_rs::{
    cell::RefCell,
    collections::{BTreeMap, HashSet},
    gstd::msg,
    prelude::*,
};
use tokenator_names::{
    check_external_links, check_link_as, description_ok, name_ok, name_reserved, symbol_ok, symbol_reserved, LinkKind,
};

/// Most accounts that may hold one role at once (RCE-07).
pub const MAX_ROLE_HOLDERS: usize = 16;

#[derive(Clone, Debug, Encode, Decode, TypeInfo)]
pub struct ExternalLinks {
    pub image: String,
    pub website: Option<String>,
    pub telegram: Option<String>,
    pub twitter: Option<String>,
    pub discord: Option<String>,
    pub tokenomics: Option<String>,
}

#[derive(Debug, Encode, Decode, TypeInfo)]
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

#[event]
#[derive(Clone, Debug, Encode, Decode, TypeInfo)]
pub enum Event {
    Minted { to: ActorId, value: U256 },
    Burned { from: ActorId, value: U256 },
    /// Never emitted: this token has no `Kill` (RCC-08). Kept so the events after it keep their
    /// index, which the indexer decodes by.
    Killed { inheritor: ActorId },
    TransferredToUsers { from: ActorId, to: Vec<ActorId>, value: U256 },
    DescriptionChanged { new_description: String },
    ImageLinkChanged { new_image_link: String },
    ExternalLinksChanged { new_external_links: ExternalLinks },
    Approval { owner: ActorId, spender: ActorId, value: U256 },
    Transfer { from: ActorId, to: ActorId, value: U256 },
    TransfersUnlocked,
    /// Sent once, by the constructor: who received the initial supply (and holds every role),
    /// how much, the cap, and whether transfers start locked (audit 2026-12-03, P3-14). A
    /// separate event from `Minted`, so an indexer that already books the initial supply from the
    /// factory's or the launchpad's event does not count it twice.
    Initialized { admin: ActorId, initial_supply: U256, max_supply: U256, transfers_locked: bool },
    /// An account gained a role. Emitted only when the role set changed (P3-14).
    RoleGranted { role: Role, account: ActorId },
    /// An account lost a role. Emitted only when the role set changed (P3-14).
    RoleRevoked { role: Role, account: ActorId },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Encode, Decode, TypeInfo)]
pub enum Role {
    Admin,
    Minter,
    Burner,
}

/// Route of the `Vft` service (its SCALE-encoded name), for the one event the constructor sends.
const VFT_ROUTE: &[u8] = &[12, b'V', b'f', b't'];

#[derive(Debug)]
pub struct State {
    balances: BTreeMap<ActorId, U256>,
    allowances: BTreeMap<(ActorId, ActorId), U256>,
    name: String,
    symbol: String,
    decimals: u8,
    total_supply: U256,
    description: String,
    external_links: ExternalLinks,
    max_supply: U256,
    minters: HashSet<ActorId>,
    burners: HashSet<ActorId>,
    admins: HashSet<ActorId>,
    transfers_locked: bool,
    /// Sequence number of the last `TransferSeq` / `TransferFromSeq` that moved tokens. Only an
    /// admin sends them; they must come in increasing order.
    last_admin_seq: u64,
}

/// The creation rules of `tokenator-names`, in the launchpad's order, with its error names.
fn check_metadata(init: &Init) {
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
}

impl State {
    fn seed(init: Init, transfers_locked: bool) -> Self {
        if init.initial_supply > init.max_supply {
            panic!("SupplyError");
        }
        // RCC-09: the same rules as every factory, also for a direct instantiation of this code.
        check_metadata(&init);
        let mut balances = BTreeMap::new();
        let mut total_supply = U256::zero();
        if !init.initial_supply.is_zero() {
            balances.insert(init.admin_id, init.initial_supply);
            total_supply = init.initial_supply;
        }
        Self {
            balances,
            allowances: BTreeMap::new(),
            name: init.name,
            symbol: init.symbol,
            decimals: init.decimals,
            total_supply,
            description: init.description,
            external_links: init.external_links,
            max_supply: init.max_supply,
            minters: [init.admin_id].into(),
            burners: [init.admin_id].into(),
            admins: [init.admin_id].into(),
            transfers_locked,
            last_admin_seq: 0,
        }
    }

    fn balance_of(&self, who: ActorId) -> U256 {
        self.balances.get(&who).copied().unwrap_or_default()
    }

    fn set_balance(&mut self, who: ActorId, value: U256) {
        if value.is_zero() {
            self.balances.remove(&who);
        } else {
            self.balances.insert(who, value);
        }
    }

    fn allowance(&self, owner: ActorId, spender: ActorId) -> U256 {
        self.allowances.get(&(owner, spender)).copied().unwrap_or_default()
    }

    fn set_allowance(&mut self, owner: ActorId, spender: ActorId, value: U256) {
        if value.is_zero() {
            self.allowances.remove(&(owner, spender));
        } else {
            self.allowances.insert((owner, spender), value);
        }
    }

    /// Moves `value` from `from` to `to`. Returns `false` when nothing changed (self-transfer or
    /// zero value), panics on insufficient balance, exactly like the original contract.
    fn transfer(&mut self, from: ActorId, to: ActorId, value: U256) -> bool {
        if from == to || value.is_zero() {
            return false;
        }
        if self.transfers_locked && !self.admins.contains(&from) && !self.admins.contains(&to) {
            panic!("TransfersLocked")
        }
        let new_from = self
            .balance_of(from)
            .checked_sub(value)
            .unwrap_or_else(|| panic!("InsufficientBalance"));
        let new_to = self
            .balance_of(to)
            .checked_add(value)
            .unwrap_or_else(|| panic!("NumericOverflow"));
        self.set_balance(from, new_from);
        self.set_balance(to, new_to);
        true
    }

    /// `transfer_from` by `spender`, exactly as the `TransferFrom` route does it.
    fn transfer_from(&mut self, spender: ActorId, from: ActorId, to: ActorId, value: U256) -> bool {
        if spender == from {
            self.transfer(from, to, value)
        } else if from == to || value.is_zero() {
            false
        } else {
            let new_allowance = self
                .allowance(from, spender)
                .checked_sub(value)
                .unwrap_or_else(|| panic!("InsufficientAllowance"));
            self.transfer(from, to, value);
            self.set_allowance(from, spender, new_allowance);
            true
        }
    }

    /// Checks that the caller is an admin and that `seq` comes after the last one recorded.
    fn check_seq(&self, caller: ActorId, seq: u64) {
        if !self.admins.contains(&caller) {
            panic!("Not admin")
        }
        if seq <= self.last_admin_seq {
            panic!("StaleSeq")
        }
    }
}

pub struct VftService<'a> {
    state: &'a RefCell<State>,
}

impl<'a> VftService<'a> {
    pub fn new(state: &'a RefCell<State>) -> Self {
        Self { state }
    }

    fn ensure_is_admin(&self) {
        if !self.state.borrow().admins.contains(&msg::source()) {
            panic!("Not admin")
        }
    }
}

#[sails_rs::service(events = Event)]
impl<'a> VftService<'a> {
    /// Grants or revokes `role` for `account` (the caller is an admin) and announces it when the
    /// role set changed.
    fn set_role(&mut self, role: Role, account: ActorId, granted: bool) {
        self.ensure_is_admin();
        let changed = {
            let mut st = self.state.borrow_mut();
            if !granted && role == Role::Admin {
                // Without an admin a locked token could never be unlocked or moved again.
                if st.transfers_locked && st.admins.len() == 1 && st.admins.contains(&account) {
                    panic!("TransfersLocked")
                }
            }
            let set = match role {
                Role::Admin => &mut st.admins,
                Role::Minter => &mut st.minters,
                Role::Burner => &mut st.burners,
            };
            if granted && set.len() >= MAX_ROLE_HOLDERS && !set.contains(&account) {
                panic!("TooManyRoleHolders")
            }
            if granted { set.insert(account) } else { set.remove(&account) }
        };
        if changed {
            let event = if granted { Event::RoleGranted { role, account } } else { Event::RoleRevoked { role, account } };
            self.emit_event(event).expect("event");
        }
    }

    #[export]
    pub fn mint(&mut self, to: ActorId, value: U256) -> bool {
        let minter = msg::source();
        let mutated = {
            let mut st = self.state.borrow_mut();
            if !st.minters.contains(&minter) {
                panic!("Not allowed to mint")
            }
            if value.is_zero() {
                false
            } else {
                let new_total = st
                    .total_supply
                    .checked_add(value)
                    .unwrap_or_else(|| panic!("NumericOverflow"));
                if new_total > st.max_supply {
                    panic!("MaxSupplyReached")
                }
                let new_to = st
                    .balance_of(to)
                    .checked_add(value)
                    .unwrap_or_else(|| panic!("NumericOverflow"));
                st.set_balance(to, new_to);
                st.total_supply = new_total;
                true
            }
        };
        if mutated {
            self.emit_event(Event::Minted { to, value }).expect("event");
        }
        mutated
    }

    #[export]
    pub fn burn(&mut self, from: ActorId, value: U256) -> bool {
        let burner = msg::source();
        let mutated = {
            let mut st = self.state.borrow_mut();
            if !st.burners.contains(&burner) {
                panic!("Not allowed to burn")
            }
            if value.is_zero() {
                false
            } else {
                let new_total = st
                    .total_supply
                    .checked_sub(value)
                    .unwrap_or_else(|| panic!("Underflow"));
                let new_from = st
                    .balance_of(from)
                    .checked_sub(value)
                    .unwrap_or_else(|| panic!("InsufficientBalance"));
                st.set_balance(from, new_from);
                st.total_supply = new_total;
                true
            }
        };
        if mutated {
            self.emit_event(Event::Burned { from, value }).expect("event");
        }
        mutated
    }

    #[export]
    pub fn transfer_to_users(&mut self, to: Vec<ActorId>, value: U256) -> bool {
        let from = msg::source();
        let mutated = {
            let mut st = self.state.borrow_mut();
            if st.transfers_locked && !st.admins.contains(&from) {
                panic!("TransfersLocked")
            }
            if value.is_zero() {
                false
            } else {
                let total = value
                    .checked_mul(U256::from(to.len()))
                    .unwrap_or_else(|| panic!("NumericOverflow"));
                let new_from = st
                    .balance_of(from)
                    .checked_sub(total)
                    .unwrap_or_else(|| panic!("InsufficientBalance"));
                // Debit first: a sender listed among the recipients keeps its own share
                // (audit 2026-12-03, P3-10).
                st.set_balance(from, new_from);
                for user in &to {
                    let new_to = st
                        .balance_of(*user)
                        .checked_add(value)
                        .unwrap_or_else(|| panic!("NumericOverflow"));
                    st.set_balance(*user, new_to);
                }
                true
            }
        };
        if mutated {
            self.emit_event(Event::TransferredToUsers { from, to, value })
                .expect("event");
        }
        mutated
    }

    /// Admin: replaces the description. Same rules as at creation (`tokenator-names`, RCC-09).
    #[export]
    pub fn change_description(&mut self, new_description: String) {
        self.ensure_is_admin();
        if !description_ok(&new_description) {
            panic!("BadDescription")
        }
        self.state.borrow_mut().description = new_description.clone();
        self.emit_event(Event::DescriptionChanged { new_description })
            .expect("event");
    }

    /// Admin: replaces the image link. Same rules as at creation (RCC-09).
    #[export]
    pub fn change_image_link(&mut self, new_image_link: String) {
        self.ensure_is_admin();
        if let Err(reason) = check_link_as(&new_image_link, LinkKind::Image) {
            panic!("{reason}")
        }
        self.state.borrow_mut().external_links.image = new_image_link.clone();
        self.emit_event(Event::ImageLinkChanged { new_image_link })
            .expect("event");
    }

    /// Admin: replaces every link. Same rules as at creation (RCC-09).
    #[export]
    pub fn change_external_links(&mut self, new_external_links: ExternalLinks) {
        self.ensure_is_admin();
        let l = &new_external_links;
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
        self.state.borrow_mut().external_links = new_external_links.clone();
        self.emit_event(Event::ExternalLinksChanged { new_external_links })
            .expect("event");
    }

    #[export]
    pub fn grant_admin_role(&mut self, to: ActorId) {
        self.set_role(Role::Admin, to, true);
    }

    #[export]
    pub fn grant_minter_role(&mut self, to: ActorId) {
        self.set_role(Role::Minter, to, true);
    }

    #[export]
    pub fn grant_burner_role(&mut self, to: ActorId) {
        self.set_role(Role::Burner, to, true);
    }

    #[export]
    pub fn revoke_minter_role(&mut self, from: ActorId) {
        self.set_role(Role::Minter, from, false);
    }

    #[export]
    pub fn revoke_burner_role(&mut self, from: ActorId) {
        self.set_role(Role::Burner, from, false);
    }

    #[export]
    pub fn revoke_admin_role(&mut self, from: ActorId) {
        self.set_role(Role::Admin, from, false);
    }

    /// Opens transfers for everyone, for good. Admin only; a no-op once unlocked.
    #[export]
    pub fn unlock_transfers(&mut self) {
        self.ensure_is_admin();
        let was_locked = core::mem::replace(&mut self.state.borrow_mut().transfers_locked, false);
        if was_locked {
            self.emit_event(Event::TransfersUnlocked).expect("event");
        }
    }

    #[export]
    pub fn approve(&mut self, spender: ActorId, value: U256) -> bool {
        let owner = msg::source();
        let mutated = {
            let mut st = self.state.borrow_mut();
            if owner == spender {
                false
            } else {
                let prev = st.allowance(owner, spender);
                st.set_allowance(owner, spender, value);
                prev != value
            }
        };
        if mutated {
            self.emit_event(Event::Approval { owner, spender, value })
                .expect("event");
        }
        mutated
    }

    #[export]
    pub fn transfer(&mut self, to: ActorId, value: U256) -> bool {
        let from = msg::source();
        let mutated = self.state.borrow_mut().transfer(from, to, value);
        if mutated {
            self.emit_event(Event::Transfer { from, to, value }).expect("event");
        }
        mutated
    }

    #[export]
    pub fn transfer_from(&mut self, from: ActorId, to: ActorId, value: U256) -> bool {
        let spender = msg::source();
        let mutated = self.state.borrow_mut().transfer_from(spender, from, to, value);
        if mutated {
            self.emit_event(Event::Transfer { from, to, value }).expect("event");
        }
        mutated
    }

    /// `Transfer` for an admin (the launchpad) that records `seq` as `LastAdminSeq` when it moves
    /// tokens. `seq` must be above the last one recorded (RCC-13).
    #[export]
    pub fn transfer_seq(&mut self, to: ActorId, value: U256, seq: u64) -> bool {
        let from = msg::source();
        let mutated = {
            let mut st = self.state.borrow_mut();
            st.check_seq(from, seq);
            let mutated = st.transfer(from, to, value);
            if mutated {
                st.last_admin_seq = seq;
            }
            mutated
        };
        if mutated {
            self.emit_event(Event::Transfer { from, to, value }).expect("event");
        }
        mutated
    }

    /// `TransferFrom` for an admin (the launchpad) that records `seq` as `LastAdminSeq` when it
    /// moves tokens. With `whole_balance` it moves nothing, and returns `false`, unless `value` is
    /// all `from` holds: the launchpad uses it for a sell whose proceeds are below the existential
    /// deposit, which it accepts only as a full exit (RCB-02, owners' decision OD-1).
    #[export]
    pub fn transfer_from_seq(&mut self, from: ActorId, to: ActorId, value: U256, seq: u64, whole_balance: bool) -> bool {
        let spender = msg::source();
        let mutated = {
            let mut st = self.state.borrow_mut();
            st.check_seq(spender, seq);
            if whole_balance && st.balance_of(from) != value {
                false
            } else {
                let mutated = st.transfer_from(spender, from, to, value);
                if mutated {
                    st.last_admin_seq = seq;
                }
                mutated
            }
        };
        if mutated {
            self.emit_event(Event::Transfer { from, to, value }).expect("event");
        }
        mutated
    }

    /// Sequence number of the last `TransferSeq` / `TransferFromSeq` that moved tokens (0 before
    /// the first).
    #[export]
    pub fn last_admin_seq(&self) -> u64 {
        self.state.borrow().last_admin_seq
    }

    #[export]
    pub fn admins(&self) -> Vec<ActorId> {
        self.state.borrow().admins.iter().copied().collect()
    }

    #[export]
    pub fn burners(&self) -> Vec<ActorId> {
        self.state.borrow().burners.iter().copied().collect()
    }

    #[export]
    pub fn description(&self) -> String {
        self.state.borrow().description.clone()
    }

    #[export]
    pub fn external_links(&self) -> ExternalLinks {
        self.state.borrow().external_links.clone()
    }

    #[export]
    pub fn max_supply(&self) -> U256 {
        self.state.borrow().max_supply
    }

    #[export]
    pub fn minters(&self) -> Vec<ActorId> {
        self.state.borrow().minters.iter().copied().collect()
    }

    #[export]
    pub fn allowance(&self, owner: ActorId, spender: ActorId) -> U256 {
        self.state.borrow().allowance(owner, spender)
    }

    #[export]
    pub fn balance_of(&self, account: ActorId) -> U256 {
        self.state.borrow().balance_of(account)
    }

    #[export]
    pub fn decimals(&self) -> u8 {
        self.state.borrow().decimals
    }

    #[export]
    pub fn name(&self) -> String {
        self.state.borrow().name.clone()
    }

    #[export]
    pub fn symbol(&self) -> String {
        self.state.borrow().symbol.clone()
    }

    #[export]
    pub fn total_supply(&self) -> U256 {
        self.state.borrow().total_supply
    }

    #[export]
    pub fn transfers_locked(&self) -> bool {
        self.state.borrow().transfers_locked
    }
}

pub struct VftProgram {
    state: RefCell<State>,
}

impl VftProgram {
    fn create(init: Init, transfers_locked: bool) -> Self {
        let initialized = Event::Initialized {
            admin: init.admin_id,
            initial_supply: init.initial_supply,
            max_supply: init.max_supply,
            transfers_locked,
        };
        let state = RefCell::new(State::seed(init, transfers_locked));
        EventEmitter::<Event>::new(VFT_ROUTE).emit_event(initialized).expect("event");
        Self { state }
    }
}

#[sails_rs::program]
impl VftProgram {
    pub fn new(init: Init) -> Self {
        Self::create(init, false)
    }

    /// Same as `New`, with transfers locked until an admin calls `UnlockTransfers`.
    pub fn new_locked(init: Init) -> Self {
        Self::create(init, true)
    }

    pub fn vft(&self) -> VftService<'_> {
        VftService::new(&self.state)
    }
}
