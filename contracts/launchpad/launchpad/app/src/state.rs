use sails_rs::{
    collections::{BTreeMap, BTreeSet, HashMap, VecDeque},
    prelude::*,
};

/// Gas budgets for every cross-program message the launchpad sends.
#[derive(Debug, Clone, Encode, Decode, TypeInfo)]
pub struct GasConfig {
    /// Gas handed to the VFT constructor when a token is spawned.
    pub gas_for_vft_init: u64,
    /// Gas for a VFT transfer / approve / query and for wVARA mint / burn.
    pub gas_for_token_ops: u64,
    /// Gas reserved for processing the reply of each awaited message.
    pub gas_for_reply_deposit: u64,
    /// Blocks to wait for a reply before the await resolves with a timeout.
    pub reply_timeout: u32,
    /// Gas attached to `Factory.CreatePair` (the factory spawns a Pair program from it).
    pub gas_for_create_pair: u64,
    /// Gas attached to `Pair.AddLiquidity`; must exceed the pair's `gas_for_full_tx`.
    pub gas_for_add_liquidity: u64,
}

#[derive(Debug, Clone, Encode, Decode, TypeInfo)]
pub struct Addrs {
    pub rivr_factory: ActorId,
    pub wvara: ActorId,
    pub lp_dead: ActorId,
    pub treasury: ActorId,
}

#[derive(Debug, Clone, Encode, Decode, TypeInfo)]
pub struct Config {
    pub vft_code_id: CodeId,
    pub addrs: Addrs,
    /// Gross VARA (planck) a curve must take in before it graduates. Set by the operator from
    /// the USD target and the VARA price; frozen per launch.
    pub raise_target_vara: u128,
    /// VARA kept out of the pool at graduation to pay pair creation, LP account ED and gas.
    pub graduation_fee_vara: u128,
    /// VARA the RivrDEX factory requires with `CreatePair` (exactly 1 VARA on mainnet).
    pub pair_creation_fee_vara: u128,
    pub total_supply: U256,
    pub curve_supply: U256,
    pub token_decimals: u8,
    /// Total trade fee in basis points of the VARA leg.
    pub fee_bps: u16,
    /// Creator's share, in basis points of the VARA leg (must be <= fee_bps).
    pub creator_fee_bps: u16,
    pub min_trade_vara: u128,
    /// Free balance (above all liabilities) the program must keep to spawn a token.
    pub min_free_balance: u128,
    /// Blocks after a graduation first fails (`Failed` before the deposit, or `Stuck`) before
    /// anyone may `Unwind` it. A launch waiting in `Ready` is never unwound by time.
    pub graduation_timeout_blocks: u32,
    /// Blocks a creator must wait between launches. Each launch costs the operating reserve the
    /// new token's existential deposit, so this bounds how fast one wallet can drain it.
    pub launch_cooldown_blocks: u32,
    /// Share of the graduation fee (after the pair fee) paid to the creator when the token
    /// lists, in basis points; the rest goes to the treasury. Frozen per launch.
    pub graduation_creator_share_bps: u16,
    /// Launches the program accepts per day (28 800 blocks). With the launch fee, this is what
    /// bounds how fast the reserve and the launch cap can be used up.
    pub max_launches_per_day: u32,
    /// VARA a creator pays with `Launch`, on top of any first buy, so spam launches cost
    /// something (audit 2026-12-03, M-05). Booked to the launch's protocol fees (the treasury).
    /// At most `MAX_LAUNCH_FEE_VARA`; frozen per launch.
    pub launch_fee_vara: u128,
    /// Blocks after a launch during which one buy may take at most `snipe_max_buy_bps` of the
    /// curve supply (audit 2026-12-03, M-09). Zero turns the window off. Frozen per launch.
    pub snipe_window_blocks: u32,
    /// Most tokens one buy may take during the anti-snipe window, in basis points of the curve
    /// supply. Frozen per launch.
    pub snipe_max_buy_bps: u16,
    /// Most tokens the creator's own wallet may hold from the curve, in basis points of the curve
    /// supply (M-09). Frozen per launch. Other wallets of the creator are not covered.
    pub creator_max_bps: u16,
    pub gas: GasConfig,
}

/// An admin change waiting out the timelock (audit 2026-12-03, H-03, M-06; owners' decision of
/// 2026-12-04). Pausing buys is not one: it applies at once.
#[derive(Debug, Clone, Encode, Decode, TypeInfo)]
pub enum AdminChange {
    RaiseTarget(u128),
    /// Treasury of launches created after the change; live launches keep theirs.
    Treasury(ActorId),
    Gas(GasConfig),
    Fees { fee_bps: u16, creator_fee_bps: u16, graduation_fee_vara: u128 },
    Limits {
        min_trade_vara: u128,
        min_free_balance: u128,
        graduation_timeout_blocks: u32,
        launch_cooldown_blocks: u32,
    },
    LaunchPolicy { graduation_creator_share_bps: u16, max_launches_per_day: u32 },
    LaunchFee(u128),
    AntiSnipe { snipe_window_blocks: u32, snipe_max_buy_bps: u16, creator_max_bps: u16 },
    /// Nominates the next admin; it takes over when it calls `AcceptAdmin`.
    Admin(ActorId),
}

#[derive(Debug, Clone, Encode, Decode, TypeInfo)]
pub struct QueuedChange {
    pub id: u64,
    pub change: AdminChange,
    /// First block at which the admin may apply it.
    pub eta: u32,
    /// First block at which it can no longer be applied (it must be queued again).
    pub expires_at: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Encode, Decode, TypeInfo)]
pub enum LaunchState {
    Trading,
    Ready,
    Graduating,
    Graduated,
    Failed,
    Aborted,
    /// The pair took the pool's wVARA without minting liquidity and kept it (a pair handler that
    /// timed out mid-deposit). The pool is no longer counted as held; after the graduation
    /// timeout `Unwind` takes back whatever RivrDEX returned and opens the exit (audit 2026-12-03,
    /// H-02).
    Stuck,
    /// The token's spawn is in flight: the record holds the launch's slot in the tables while
    /// `Launch` waits for the reply, so a second launch in flight never has to grow them after
    /// its own spawn (re-check of 2026-12-04, RCB-09, RCC-11). It becomes `Trading`, or is
    /// removed if the spawn fails. Nothing can trade it.
    Spawning,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Encode, Decode, TypeInfo)]
pub enum GradStep {
    WrapVara,
    FindOrCreatePair,
    ApproveToken,
    ApproveWvara,
    AddLiquidity,
    BurnLp,
    UnlockTransfers,
    RevokeMinter,
    RevokeBurner,
    RevokeAdmin,
    Settle,
    Done,
}

impl GradStep {
    pub fn next(self) -> Self {
        use GradStep::*;
        match self {
            WrapVara => FindOrCreatePair,
            FindOrCreatePair => ApproveToken,
            ApproveToken => ApproveWvara,
            ApproveWvara => AddLiquidity,
            AddLiquidity => BurnLp,
            BurnLp => UnlockTransfers,
            UnlockTransfers => RevokeMinter,
            RevokeMinter => RevokeBurner,
            RevokeBurner => RevokeAdmin,
            RevokeAdmin => Settle,
            Settle | Done => Done,
        }
    }

    /// Steps before the deposit: the pool VARA can still be pulled back out of wVARA.
    pub fn is_before_deposit(self) -> bool {
        matches!(
            self,
            GradStep::WrapVara
                | GradStep::FindOrCreatePair
                | GradStep::ApproveToken
                | GradStep::ApproveWvara
                | GradStep::AddLiquidity
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Encode, Decode, TypeInfo)]
pub enum Side {
    Buy,
    Sell,
}

/// A trade whose VFT transfer is in flight. The curve state has already been moved; the
/// snapshot lets a failed transfer revert it exactly.
#[derive(Debug, Clone, Encode, Decode, TypeInfo)]
pub struct PendingTrade {
    pub side: Side,
    pub trader: ActorId,
    pub seq: u64,
    pub vara_gross: u128,
    pub vara_net: u128,
    pub fee_creator: u128,
    pub fee_protocol: u128,
    pub tokens: U256,
    pub prev_virtual_vara: U256,
    pub prev_virtual_tokens: U256,
    pub prev_real_remaining: U256,
    pub prev_escrow: u128,
    pub stuck: bool,
    /// Block after which the sending message can no longer be waiting on the transfer reply, so
    /// a trade still in flight was abandoned (its continuation trapped) and may be reconciled.
    pub expires_at: u32,
}

impl PendingTrade {
    pub fn reconcilable(&self, now: u32) -> bool {
        self.stuck || now >= self.expires_at
    }

    /// Decides a stuck trade from the token's `LastAdminSeq`: the trade's transfer records its
    /// `seq` exactly when it moves the tokens, and the launchpad, the token's only admin before
    /// graduation, sends one trade's transfer at a time. So the trade landed iff the token holds
    /// its `seq`. Tokens sent to the launchpad change nothing (re-check of 2026-12-04, RCC-13).
    /// `None` means the token reports a later number, which no trade of this launch can have sent.
    pub fn reconcile_outcome(&self, last_admin_seq: u64) -> Option<bool> {
        match last_admin_seq.cmp(&self.seq) {
            core::cmp::Ordering::Equal => Some(true),
            core::cmp::Ordering::Less => Some(false),
            core::cmp::Ordering::Greater => None,
        }
    }
}

#[derive(Debug, Clone, Encode, Decode, TypeInfo)]
pub struct Launch {
    pub token: ActorId,
    pub creator: ActorId,
    pub name: String,
    pub symbol: String,
    pub state: LaunchState,
    pub step: GradStep,
    pub v0: U256,
    pub t0: U256,
    pub virtual_vara: U256,
    pub virtual_tokens: U256,
    pub curve_supply: U256,
    pub real_remaining: U256,
    pub pool_tokens: U256,
    /// VARA held for sell-backs (and, once Ready, for the pool).
    pub escrow: u128,
    pub pool_vara: u128,
    pub graduation_fee: u128,
    pub pair_creation_fee: u128,
    pub creator_fees: u128,
    pub protocol_fees: u128,
    pub trade_seq: u64,
    pub busy: Option<PendingTrade>,
    /// Set while a graduation step, an unwind or a reconcile has a message in flight.
    pub lock: bool,
    /// Block after which `lock` is ignored: its holder can no longer be waiting on any reply, so
    /// it trapped or ran out of gas after an await and anyone may resume.
    pub lock_expires_at: u32,
    /// Message that holds `lock`. Only that message releases it or applies a step's result, so a
    /// continuation that resumes after its lock expired and was taken over cannot undo the new
    /// holder's work (audit 2026-12-03, M-01).
    pub lock_owner: Option<MessageId>,
    pub pair: ActorId,
    pub pair_created_by_us: bool,
    pub wvara_is_token0: bool,
    pub wrapped: bool,
    pub liquidity_added: bool,
    /// Our own (token, LP) balances read just before our AddLiquidity was sent. Only our
    /// deposit can lower the first and raise the second at once, so a resume after a lost reply
    /// tells from them whether it landed; reserves are moved by anyone and are not trusted.
    pub pre_add_balances: Option<(U256, U256)>,
    /// Block our last `AddLiquidity` was sent. A resume that finds the pool's wVARA missing waits
    /// `PAIR_SETTLE_BLOCKS` from here for the pair to finish (refund or mint) before it concludes
    /// that the pair kept it.
    pub deposit_sent_at: u32,
    pub lp_burned: U256,
    pub roles_renounced: bool,
    pub created_at: u32,
    pub ready_at: u32,
    pub fail_reason: String,
    pub fail_retryable: bool,
    /// Block of the first failure since the last completed step. Failed retries keep it, so an
    /// early unwind waits `graduation_timeout_blocks` from here whatever the retry traffic.
    pub failed_since: Option<u32>,
    /// Frozen at creation, like the fees: an admin change cannot shorten a live launch's wait.
    pub graduation_timeout_blocks: u32,
    pub addrs: Addrs,
    pub terms_hash: [u8; 32],
    pub fee_bps: u16,
    pub creator_fee_bps: u16,
    pub graduation_creator_share_bps: u16,
    /// Launch fee the creator paid (booked to `protocol_fees`), M-05.
    pub launch_fee: u128,
    /// Block the anti-snipe window ends (exclusive): until then a buy may take at most
    /// `snipe_max_tokens` (M-09).
    pub snipe_until: u32,
    pub snipe_max_tokens: U256,
    /// Most curve tokens the creator's wallet may hold from the curve (M-09).
    pub creator_max_tokens: U256,
    /// Curve tokens the creator's wallet holds from curve trades (buys minus sells). Transfers
    /// are locked until graduation, so this is its whole balance; an approved spender can only
    /// lower it, which makes the cap stricter, never looser.
    pub creator_bought: U256,
    /// The pair's LP token was paused at `BurnLp`, so graduation went on without the burn and the
    /// LP sits in the launchpad until anyone calls `BurnDeferredLp` (audit 2026-12-03, P3-04).
    pub lp_burn_deferred: bool,
}

impl Launch {
    /// Whether the pool VARA can still be taken back: nothing has been deposited and no deposit
    /// is waiting to be resolved.
    pub fn is_unwindable(&self) -> bool {
        self.step.is_before_deposit() && !self.liquidity_added && self.pre_add_balances.is_none()
    }

    pub fn lock_held(&self, now: u32) -> bool {
        self.lock && now < self.lock_expires_at
    }

    /// Takes the lock for message `owner` until `expires_at`.
    pub fn take_lock(&mut self, owner: MessageId, expires_at: u32) {
        self.lock = true;
        self.lock_owner = Some(owner);
        self.lock_expires_at = expires_at;
    }

    /// Whether message `id` still holds the lock it took.
    pub fn owns_lock(&self, id: MessageId) -> bool {
        self.lock && self.lock_owner == Some(id)
    }

    /// Releases the lock if message `id` holds it; a lock taken over by another message stays.
    pub fn release_lock(&mut self, id: MessageId) {
        if self.lock_owner == Some(id) {
            self.lock = false;
            self.lock_owner = None;
        }
    }

    pub fn sold(&self) -> U256 {
        self.curve_supply - self.real_remaining
    }

    pub fn price_e18(&self) -> U256 {
        crate::curve::price_e18(self.virtual_vara, self.virtual_tokens)
    }

    pub fn progress_bps(&self) -> u32 {
        if self.curve_supply.is_zero() {
            return 0;
        }
        (self.sold() * U256::from(10_000u32) / self.curve_supply).as_u32()
    }
}

/// One account's payout book for one launch: VARA parked for it, and how many value sends to it
/// still await their reply. An entry with both at zero is removed.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Payout {
    pub parked: u128,
    pub in_flight: u32,
}

impl Payout {
    pub fn is_empty(&self) -> bool {
        self.parked == 0 && self.in_flight == 0
    }
}

#[derive(Debug)]
pub struct State {
    pub config: Config,
    pub admin: ActorId,
    pub paused_buys: bool,
    /// Every launch, `Spawning` ones included. Ordered maps and sets throughout: a hash table
    /// rebuilds itself when full, and an insert that has to rebuild it after an await can starve
    /// a message whose tokens or VARA already moved (re-check of 2026-12-04, RCB-02, RCB-09).
    pub launches: BTreeMap<ActorId, Launch>,
    /// Launches that spawned, oldest first. `Launch` reserves room for every launch in flight
    /// before its await, so the push after it never reallocates.
    pub launch_order: Vec<ActorId>,
    /// `Spawning` records in `launches`.
    pub spawning: u32,
    /// Bumped by every applied config change; `Launch` must name the current one (RCF-03).
    pub config_version: u32,
    pub names: BTreeSet<String>,
    /// Look-alike keys of every symbol launched (audit 2026-12-03, M-07).
    pub symbols: BTreeSet<String>,
    pub last_launch_by_creator: BTreeMap<ActorId, u32>,
    /// Payout books, keyed (account, launch); launch zero holds refunds of launches that failed
    /// to spawn. Account first, so one account's entries are one range (`ClaimAllPayouts`,
    /// `PayoutsOf`). A trade creates its trader's entry before its first await and removes it
    /// when it ends empty, so no continuation and no `handle_reply` ever adds a key (RCB-02).
    pub payouts: BTreeMap<(ActorId, ActorId), Payout>,
    /// Everything the program owes: escrows + accrued fees + pending payouts.
    pub total_liabilities: u128,
    /// wVARA the program holds for launches that wrapped but have not added liquidity yet.
    pub wvara_expected: u128,
    /// Value sends awaiting their reply: (launch, recipient, amount). A bounce (error reply,
    /// value returned) re-credits the amount as a pending payout.
    pub payouts_in_flight: BTreeMap<MessageId, (ActorId, ActorId, u128)>,
    /// wVARA mints and burns awaiting their reply: (launch, operation, amount). They are booked
    /// in `handle_reply`, which runs even when the sending continuation is starved of gas, so a
    /// mint can never sit unbooked in the shared wVARA balance.
    pub wvara_in_flight: HashMap<MessageId, (ActorId, WvaraOp, u128)>,
    /// Blocks of the launches accepted in the last `DAY_BLOCKS`, oldest first: a sliding
    /// window for `Config::max_launches_per_day`, so no boundary allows two quotas in a row
    /// (audit 2026-12-03, P2C-14). A launch is counted here once its token spawned; one still
    /// spawning is counted through `spawning` (RCB-03). Room is reserved like `launch_order`'s.
    pub recent_launches: VecDeque<u32>,
    /// Launch whose message holds the program-wide wVARA lock (valid while that launch's own lock
    /// is held). Wrapping, depositing and unwrapping are serialised, so every read of the shared
    /// wVARA balance is exact: nobody else's mint, burn or deposit can be half done meanwhile
    /// (audit 2026-12-03, C-01, H-02, M-02).
    pub wvara_owner: Option<ActorId>,
    /// Launch with an `AddLiquidity` whose outcome is not settled yet. Its pool is already off
    /// `wvara_expected`; no other wVARA step may start until it is settled.
    pub deposit_outstanding: Option<ActorId>,
    /// Nominated by an applied `AdminChange::Admin` (or by the constructor); becomes the admin
    /// once it calls `accept_admin`.
    pub pending_admin: Option<ActorId>,
    /// Admin changes waiting out the timelock, oldest first (H-03).
    pub queued_changes: Vec<QueuedChange>,
    pub next_change_id: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WvaraOp {
    /// Pool VARA wrapped at `WrapVara`.
    Wrap,
    /// Pool VARA unwrapped back into escrow by `Unwind`.
    Unwrap,
}

impl State {
    pub fn new(config: Config, admin: ActorId) -> Self {
        Self {
            config,
            admin,
            paused_buys: false,
            launches: BTreeMap::new(),
            launch_order: Vec::new(),
            spawning: 0,
            config_version: 0,
            names: BTreeSet::new(),
            symbols: BTreeSet::new(),
            last_launch_by_creator: BTreeMap::new(),
            payouts: BTreeMap::new(),
            total_liabilities: 0,
            wvara_expected: 0,
            payouts_in_flight: BTreeMap::new(),
            wvara_in_flight: HashMap::new(),
            recent_launches: VecDeque::new(),
            pending_admin: None,
            wvara_owner: None,
            deposit_outstanding: None,
            queued_changes: Vec::new(),
            next_change_id: 1,
        }
    }

    /// Whether `token` may start a step that moves or reads the shared wVARA balance now: no
    /// other launch holds the wVARA lock, no mint or burn awaits its reply and no other launch
    /// has a deposit outstanding.
    pub fn wvara_free_for(&self, token: &ActorId, now: u32) -> bool {
        let held_elsewhere = self
            .wvara_owner
            .is_some_and(|t| t != *token && self.launches.get(&t).is_some_and(|l| l.lock_held(now)));
        let deposit_elsewhere = self.deposit_outstanding.is_some_and(|t| t != *token);
        !held_elsewhere && !deposit_elsewhere && self.wvara_in_flight.is_empty()
    }

    /// Releases `token`'s lock, and the wVARA lock with it, if message `owner` holds them.
    pub fn release_launch_lock(&mut self, token: ActorId, owner: MessageId) {
        let launch = self.launch_mut(&token);
        if launch.lock_owner == Some(owner) {
            launch.release_lock(owner);
            if self.wvara_owner == Some(token) {
                self.wvara_owner = None;
            }
        }
    }

    /// Records a wVARA mint or burn that was just sent. A burn takes its amount off
    /// `wvara_expected` at once (pessimistic booking): the shared balance then never counts
    /// wVARA that may already be gone. An error reply puts it back.
    pub fn track_wvara_sent(&mut self, id: MessageId, token: ActorId, op: WvaraOp, amount: u128) {
        if op == WvaraOp::Unwrap {
            self.wvara_expected = self.wvara_expected.saturating_sub(amount);
        }
        self.wvara_in_flight.insert(id, (token, op, amount));
    }

    /// Creates `to`'s payout entry for `token` if it has none. Called before a trade's or a
    /// launch's first await, so its continuation only ever updates an existing entry (RCB-02).
    pub fn open_payout(&mut self, token: ActorId, to: ActorId) {
        self.payouts.entry((to, token)).or_default();
    }

    /// Removes `to`'s entry for `token` if it holds nothing, awaits nothing and `to` has no
    /// trade in flight on `token` (that trade's continuation or `Reconcile` will use it). Removal
    /// never allocates.
    pub fn close_payout(&mut self, token: ActorId, to: ActorId) {
        let trading = self.launches.get(&token).and_then(|l| l.busy.as_ref()).is_some_and(|p| p.trader == to);
        if !trading && self.payouts.get(&(to, token)).is_some_and(Payout::is_empty) {
            self.payouts.remove(&(to, token));
        }
    }

    /// VARA parked for `to` under `token`.
    pub fn parked(&self, token: ActorId, to: ActorId) -> u128 {
        self.payouts.get(&(to, token)).map_or(0, |p| p.parked)
    }

    /// Records a value send that was just made, in the message that sends (and pays for) it: the
    /// entry counts it in flight, so a bounce re-credited in `handle_reply` only updates an
    /// existing entry (audit 2026-12-03, M-04).
    pub fn track_payout_sent(&mut self, id: MessageId, token: ActorId, to: ActorId, amount: u128) {
        let entry = self.payouts.entry((to, token)).or_default();
        entry.in_flight = entry.in_flight.saturating_add(1);
        self.payouts_in_flight.insert(id, (token, to, amount));
    }

    /// Whether a value send to `to` for `token` still awaits its reply.
    pub fn payout_in_flight(&self, token: ActorId, to: ActorId) -> bool {
        self.payouts.get(&(to, token)).is_some_and(|p| p.in_flight > 0)
    }

    /// Books `amount` (held by the program, no longer owed elsewhere) as claimable by `to`.
    /// `token` is the launch it came from, or zero for a refund before any launch existed.
    pub fn credit_payout(&mut self, token: ActorId, to: ActorId, amount: u128) {
        let entry = self.payouts.entry((to, token)).or_default();
        entry.parked = entry.parked.checked_add(amount).unwrap_or_else(|| panic!("LiabilityOverflow"));
        self.owe(amount);
    }

    /// Takes everything parked for `to` under `token` off the books and returns it; the entry
    /// stays only while a send to `to` is in flight.
    pub fn take_parked(&mut self, token: ActorId, to: ActorId) -> u128 {
        let Some(entry) = self.payouts.get_mut(&(to, token)) else {
            return 0;
        };
        let amount = core::mem::take(&mut entry.parked);
        self.close_payout(token, to);
        self.settle(amount);
        amount
    }

    /// Every launch under which something is parked for `to`, with the amount.
    pub fn payouts_of(&self, to: ActorId) -> Vec<(ActorId, u128)> {
        self.payouts
            .range((to, ActorId::zero())..=(to, ActorId::from([u8::MAX; 32])))
            .filter(|(_, p)| p.parked > 0)
            .map(|((_, token), p)| (*token, p.parked))
            .collect()
    }

    /// Called from `handle_reply`: settles a tracked value send or wVARA operation. An error
    /// reply means the operation was reverted (and any value returned), so nothing is booked.
    /// `value` is the native value the reply carried.
    pub fn on_reply(&mut self, reply_to: MessageId, is_error: bool, value: u128) {
        if let Some((token, to, amount)) = self.payouts_in_flight.remove(&reply_to) {
            // The entry exists while its send is in flight (see `track_payout_sent`): nothing
            // here allocates.
            if let Some(entry) = self.payouts.get_mut(&(to, token)) {
                entry.in_flight = entry.in_flight.saturating_sub(1);
            }
            if is_error {
                self.credit_payout(token, to, amount);
            } else {
                // Delivered: drop the entry if it is now empty (removal never allocates).
                self.close_payout(token, to);
            }
        }
        if let Some((token, op, amount)) = self.wvara_in_flight.remove(&reply_to) {
            if !is_error {
                self.book_wvara_op(token, op, amount, value);
            } else if op == WvaraOp::Unwrap {
                // The burn was reverted: the wVARA is still ours.
                self.wvara_expected += amount;
            }
        }
    }

    /// `received` is the value the wVARA reply carried. A burn is credited to the launch only
    /// with the VARA that actually arrived, never with the amount the reply claims: the balance
    /// is shared by every launch, so booking value that did not arrive would let one launch
    /// pay out another's escrow (audit 2026-12-03, C-03, P2B-12).
    fn book_wvara_op(&mut self, token: ActorId, op: WvaraOp, amount: u128, received: u128) {
        match op {
            WvaraOp::Wrap => {
                self.wvara_expected += amount;
                let l = self.launch_mut(&token);
                l.wrapped = true;
                // `step_wrap` sends a mint only when the escrow covers it, and nothing else
                // moves the escrow while the lock is held. Never more than the escrow anyway, and
                // the liabilities lose what the escrow lost: a panic here would leave the mint in
                // `wvara_in_flight` for good and stop every launch's wVARA steps (review
                // 2026-12-04, R-04).
                let taken = l.escrow.min(amount);
                l.escrow -= taken;
                self.settle(taken);
            }
            WvaraOp::Unwrap => {
                // `wvara_expected` was lowered when the burn was sent.
                let credited = received.min(amount);
                let l = self.launch_mut(&token);
                l.wrapped = false;
                l.escrow += credited;
                self.owe(credited);
            }
        }
    }

    pub fn wvara_op_pending(&self, token: &ActorId) -> bool {
        self.wvara_in_flight.values().any(|(t, _, _)| t == token)
    }

    pub fn launch_mut(&mut self, token: &ActorId) -> &mut Launch {
        self.launches
            .get_mut(token)
            .unwrap_or_else(|| panic!("LaunchNotFound"))
    }

    pub fn launch(&self, token: &ActorId) -> &Launch {
        self.launches
            .get(token)
            .unwrap_or_else(|| panic!("LaunchNotFound"))
    }

    pub fn owe(&mut self, amount: u128) {
        self.total_liabilities = self
            .total_liabilities
            .checked_add(amount)
            .unwrap_or_else(|| panic!("LiabilityOverflow"));
    }

    pub fn settle(&mut self, amount: u128) {
        self.total_liabilities = self
            .total_liabilities
            .checked_sub(amount)
            .unwrap_or_else(|| panic!("LiabilityUnderflow"));
    }
}

#[derive(Debug, Clone, Encode, Decode, TypeInfo)]
pub struct TokenMeta {
    pub name: String,
    pub symbol: String,
    pub description: String,
    pub image: String,
    pub website: Option<String>,
    pub telegram: Option<String>,
    pub twitter: Option<String>,
    pub discord: Option<String>,
    pub tokenomics: Option<String>,
}

#[derive(Debug, Clone, Encode, Decode, TypeInfo)]
pub struct Quote {
    pub side: Side,
    pub amount_in: U256,
    pub amount_out: U256,
    pub fee_vara: u128,
    pub price_after_e18: U256,
    pub completes_curve: bool,
    pub refund_vara: u128,
}

#[derive(Debug, Clone, Encode, Decode, TypeInfo)]
pub struct TradeReceipt {
    pub seq: u64,
    pub side: Side,
    pub vara: u128,
    pub tokens: U256,
    pub fee: u128,
    pub price_after_e18: U256,
    pub completed_curve: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, TypeInfo)]
pub enum LaunchpadError {
    SpawnFailed(String),
    TransferFailed,
    TradeStuck,
    NotStuck,
    Unreconcilable,
    GraduationFailed { step: GradStep, reason: String, retryable: bool },
    NotGraduating,
    FirstBuySkipped(String),
    NotUnwindable,
    NothingToClaim,
    BelowExistentialDeposit,
    /// A sell whose proceeds are below the existential deposit is taken only as a full exit.
    /// `min_amount` is the fewest tokens whose sale reaches it now (`U256::MAX` if none does);
    /// sell at least that, or everything held (owners' decision OD-1, RCB-02).
    SellBelowExistentialDeposit { min_amount: U256 },
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trade(side: Side) -> PendingTrade {
        PendingTrade {
            side,
            trader: ActorId::zero(),
            seq: 1,
            vara_gross: 0,
            vara_net: 0,
            fee_creator: 0,
            fee_protocol: 0,
            tokens: U256::from(100u32),
            prev_virtual_vara: U256::zero(),
            prev_virtual_tokens: U256::zero(),
            prev_real_remaining: U256::zero(),
            prev_escrow: 0,
            stuck: true,
            expires_at: 0,
        }
    }

    /// Every field zero, empty or the first variant.
    fn zeroed<T: Decode>() -> T {
        T::decode(&mut &[0u8; 4096][..]).unwrap()
    }

    #[test]
    fn wvara_ops_are_booked_by_their_reply() {
        let token = ActorId::from(7u64);
        let mut st = State::new(zeroed(), ActorId::zero());
        let mut launch: Launch = zeroed();
        launch.escrow = 1_000;
        st.launches.insert(token, launch);
        st.owe(1_000);
        let (mint, failed, burn) = (MessageId::from(1u64), MessageId::from(2u64), MessageId::from(3u64));

        st.wvara_in_flight.insert(failed, (token, WvaraOp::Wrap, 600));
        assert!(st.wvara_op_pending(&token));
        st.on_reply(failed, true, 0);
        assert!(!st.wvara_op_pending(&token) && !st.launch(&token).wrapped, "a reverted mint books nothing");

        st.wvara_in_flight.insert(mint, (token, WvaraOp::Wrap, 600));
        st.on_reply(mint, false, 0);
        let l = st.launch(&token);
        assert!(l.wrapped);
        assert_eq!((l.escrow, st.wvara_expected, st.total_liabilities), (400, 600, 400));

        st.track_wvara_sent(burn, token, WvaraOp::Unwrap, 600);
        assert_eq!(st.wvara_expected, 0, "a burn is off the books once sent");
        st.on_reply(burn, false, 600);
        let l = st.launch(&token);
        assert!(!l.wrapped);
        assert_eq!((l.escrow, st.wvara_expected, st.total_liabilities), (1_000, 0, 1_000));
        st.on_reply(burn, false, 600);
        assert_eq!(st.total_liabilities, 1_000, "a reply is booked once");
    }

    /// C-03 / P2B-12: a burn reply that claims success but carries less VARA than burned (a
    /// hostile or broken wVARA) credits the launch only with what arrived.
    #[test]
    fn c03_unwrap_is_booked_only_for_the_value_received() {
        let token = ActorId::from(7u64);
        let mut st = State::new(zeroed(), ActorId::zero());
        let mut launch: Launch = zeroed();
        launch.escrow = 400;
        launch.wrapped = true;
        st.launches.insert(token, launch);
        st.owe(400);
        st.wvara_expected = 600;
        let burn = MessageId::from(9u64);
        st.track_wvara_sent(burn, token, WvaraOp::Unwrap, 600);
        st.on_reply(burn, false, 0);
        let l = st.launch(&token);
        assert!(!l.wrapped);
        assert_eq!((l.escrow, st.wvara_expected, st.total_liabilities), (400, 0, 400), "nothing arrived, nothing booked");

        let burn2 = MessageId::from(10u64);
        st.launch_mut(&token).wrapped = true;
        st.wvara_expected = 600;
        st.track_wvara_sent(burn2, token, WvaraOp::Unwrap, 600);
        st.on_reply(burn2, false, 250);
        assert_eq!((st.launch(&token).escrow, st.total_liabilities), (650, 650), "only the 250 that arrived");
    }

    /// H-02: a reverted burn puts its amount back on the books; a booked one does not.
    #[test]
    fn h02_a_reverted_burn_is_restored_on_the_books() {
        let token = ActorId::from(7u64);
        let mut st = State::new(zeroed(), ActorId::zero());
        let mut launch: Launch = zeroed();
        launch.wrapped = true;
        st.launches.insert(token, launch);
        st.wvara_expected = 900;
        let burn = MessageId::from(11u64);
        st.track_wvara_sent(burn, token, WvaraOp::Unwrap, 600);
        assert_eq!(st.wvara_expected, 300);
        st.on_reply(burn, true, 0);
        assert_eq!(st.wvara_expected, 900);
        assert!(st.launch(&token).wrapped);
    }

    /// R-04 (review 2026-12-04): booking a wrap in `handle_reply` must never trap. A trap there
    /// leaves the mint in `wvara_in_flight` for good, and every launch's wVARA steps wait on it.
    /// `step_wrap` refuses a mint the escrow does not cover; this is the backstop behind it.
    #[test]
    fn r04_booking_a_wrap_never_traps_on_a_short_escrow() {
        let token = ActorId::from(7u64);
        let mut st = State::new(zeroed(), ActorId::zero());
        let mut launch: Launch = zeroed();
        launch.escrow = 5;
        st.launches.insert(token, launch);
        // Only this escrow is owed: the liabilities cannot cover more than it.
        st.total_liabilities = 5;
        let mint = MessageId::from(9u64);
        st.track_wvara_sent(mint, token, WvaraOp::Wrap, 10);
        st.on_reply(mint, false, 0);
        assert!(st.wvara_in_flight.is_empty(), "the mint is settled");
        assert_eq!(st.launch(&token).escrow, 0);
        assert_eq!(st.total_liabilities, 0, "the liabilities lose what the escrow lost");
        assert!(st.launch(&token).wrapped);
        assert_eq!(st.wvara_expected, 10);
    }

    /// M-04: a bounce re-credited in `handle_reply` only updates the entry its send created, and
    /// a delivered payout leaves no empty entry behind.
    #[test]
    fn m04_a_bounced_payout_is_credited_to_the_entry_its_send_created() {
        let token = ActorId::from(7u64);
        let mut st = State::new(zeroed(), ActorId::zero());
        let to = ActorId::from(1u64);
        let send = MessageId::from(5u64);
        st.track_payout_sent(send, token, to, 700);
        assert!(st.payout_in_flight(token, to));
        let (len, owed) = (st.payouts.len(), st.total_liabilities);
        st.on_reply(send, true, 0);
        assert_eq!(st.payouts.len(), len, "handle_reply added no entry");
        assert_eq!(st.parked(token, to), 700, "the bounce is claimable");
        assert!(!st.payout_in_flight(token, to));
        assert_eq!(st.total_liabilities, owed + 700);

        // A delivered payout leaves no empty entry behind.
        let other = ActorId::from(2u64);
        let send2 = MessageId::from(6u64);
        st.track_payout_sent(send2, token, other, 900);
        st.on_reply(send2, false, 0);
        assert!(!st.payouts.contains_key(&(other, token)));
        assert!(st.payouts_in_flight.is_empty());
    }

    /// RCB-02: the in-flight count replaces the linear scan of every send; two sends to one
    /// account keep its entry until both are answered, and a claim in between keeps it too.
    #[test]
    fn rcb02_an_entry_lives_while_any_send_to_it_is_in_flight() {
        let token = ActorId::from(7u64);
        let to = ActorId::from(3u64);
        let mut st = State::new(zeroed(), ActorId::zero());
        st.open_payout(token, to);
        st.credit_payout(token, to, 50);
        let (a, b) = (MessageId::from(1u64), MessageId::from(2u64));
        st.track_payout_sent(a, token, to, 10);
        st.track_payout_sent(b, token, to, 20);
        assert_eq!(st.payouts[&(to, token)], Payout { parked: 50, in_flight: 2 });
        assert_eq!(st.take_parked(token, to), 50);
        assert_eq!(st.payouts[&(to, token)], Payout { parked: 0, in_flight: 2 }, "a send is still in flight");
        st.on_reply(a, false, 0);
        assert!(st.payouts.contains_key(&(to, token)));
        st.on_reply(b, true, 0);
        assert_eq!(st.payouts[&(to, token)], Payout { parked: 20, in_flight: 0 });
        assert_eq!(st.take_parked(token, to), 20);
        assert!(st.payouts.is_empty(), "an empty entry is removed");
        assert_eq!(st.total_liabilities, 0);
        st.open_payout(token, to);
        st.close_payout(token, to);
        assert!(st.payouts.is_empty());
    }

    /// RCB-02: one account's entries form one range, whatever other accounts hold.
    #[test]
    fn rcb02_payouts_of_lists_one_account_across_launches() {
        let mut st = State::new(zeroed(), ActorId::zero());
        let (me, other) = (ActorId::from(5u64), ActorId::from(6u64));
        for t in 1..=3u64 {
            st.credit_payout(ActorId::from(t), me, t as u128 * 10);
            st.credit_payout(ActorId::from(t), other, 1);
        }
        st.credit_payout(ActorId::zero(), me, 4);
        st.open_payout(ActorId::from(9u64), me);
        let mut got = st.payouts_of(me);
        got.sort();
        assert_eq!(
            got,
            vec![(ActorId::zero(), 4), (ActorId::from(1u64), 10), (ActorId::from(2u64), 20), (ActorId::from(3u64), 30)],
            "every launch with something parked, and nothing else"
        );
    }

    #[test]
    fn in_flight_trades_expire_at_their_deadline() {
        let mut t = trade(Side::Buy);
        t.stuck = false;
        t.expires_at = 100;
        assert!(!t.reconcilable(99));
        assert!(t.reconcilable(100));
        t.stuck = true;
        assert!(t.reconcilable(0), "a timed-out trade is reconcilable at once");
    }

    /// RCC-13: a stuck trade is decided by the token's record of the trade's own transfer, for
    /// both sides; no balance enters into it.
    #[test]
    fn rcc13_reconcile_follows_the_tokens_last_admin_seq() {
        for side in [Side::Buy, Side::Sell] {
            let mut t = trade(side);
            t.seq = 5;
            assert_eq!(t.reconcile_outcome(5), Some(true), "{side:?}: the transfer landed");
            assert_eq!(t.reconcile_outcome(4), Some(false), "{side:?}: it did not");
            assert_eq!(t.reconcile_outcome(0), Some(false), "{side:?}: no trade ever landed");
            assert_eq!(t.reconcile_outcome(6), None, "{side:?}: a later trade cannot have landed");
        }
    }
}
