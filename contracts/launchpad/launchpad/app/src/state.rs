use sails_rs::{
    collections::{BTreeMap, BTreeSet, VecDeque},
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
    /// Graduation deadlines and the wait for a RivrDEX pair to settle (re-check of 2026-12-04,
    /// RCA-01, RCA-03, RCA-04; owners' decisions OD-3 and OD-4).
    pub graduation: GraduationTerms,
}

/// How long a graduation may take before its holders get their exit, and how long a deposit
/// the pair has not settled is waited for.
#[derive(Debug, Clone, Encode, Decode, TypeInfo)]
pub struct GraduationTerms {
    /// Blocks after `Ready` from which a launch whose pool is not deposited yet may be unwound,
    /// whatever is delaying it: a third party making the pair refuse every deposit, a starved
    /// `Graduate` repeated each block, a dependency down (OD-3; 7 days on mainnet). Frozen per
    /// launch.
    pub listing_deadline_blocks: u32,
    /// Blocks a `Stuck` launch (the pair kept its pool) waits before anyone may unwind it, so
    /// RivrDEX has time to return the pool first (OD-4; 7 days on mainnet). Longer than the
    /// graduation timeout. Frozen per launch.
    pub stuck_timeout_blocks: u32,
    /// Blocks after our `AddLiquidity` was sent before wVARA that left without minting liquidity
    /// counts as kept by the pair: the pair's handler makes up to three awaited calls, each
    /// bounded by the pair's own reply timeout (`3 * (timeout + 1) + margin`).
    pub pair_settle_blocks: u32,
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
    /// Listing deadline, `Stuck` timeout and pair settle wait of launches created after the
    /// change; live launches keep theirs (G3 N-6).
    Graduation(GraduationTerms),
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
    /// timed out mid-deposit). The pool is no longer counted as held (`pool_written_off`). After
    /// `stuck_timeout_blocks` anyone may `Unwind` it (at once, if `Reclaim` already booked the
    /// whole pool): the exit opens with the escrow that is left, and `Reclaim` books the pool for
    /// the holders whenever RivrDEX returns it (audit 2026-12-03, H-02; re-check RCA-04, OD-4).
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
    /// The pair pinned at `FindOrCreatePair`; no later step asks the factory again (plan 4.5).
    pub pair: ActorId,
    /// This launch's escrow paid the pair fee for a `CreatePair`. It pays it once: a retry after
    /// a timeout sends the fee out of the operating reserve (re-check RCA-10).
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
    /// Launch fee the creator paid (M-05). Its first part, up to the existential deposit,
    /// refilled the operating reserve, which pays each spawn's deposit; the rest was booked to
    /// `protocol_fees` (G3 N-4).
    pub launch_fee: u128,
    /// Block the anti-snipe window ends (exclusive) if buys are never paused: `created_at` plus
    /// the window. The window's clock stops while buys are paused, so the window really ends
    /// `State::snipe_end` (G3 N-4). `LaunchInfo` returns that block here.
    pub snipe_until: u32,
    /// Frozen `Config::snipe_window_blocks`: the window's length before any pause stretches it
    /// (the term the creator signed; `snipe_until` moves, this does not).
    pub snipe_window_blocks: u32,
    /// `State::pause_clock` when the launch was created: the window is extended by the blocks
    /// buys were paused after that.
    pub pause_clock_at_launch: u64,
    /// Most curve tokens one wallet may buy in total during the anti-snipe window (M-09, G3 N-4;
    /// `State::snipe_bought`).
    pub snipe_max_tokens: U256,
    /// Most curve tokens the creator's wallet may hold from the curve (M-09).
    pub creator_max_tokens: U256,
    /// Curve tokens the creator's wallet holds from curve trades (buys minus sells). Transfers
    /// are locked until graduation, so this is its whole balance; an approved spender can only
    /// lower it, which makes the cap stricter, never looser.
    pub creator_bought: U256,
    /// The LP transfer to the dead address failed at `BurnLp` (the pair pauses its LP token during
    /// any liquidity call, anyone's, and RivrDEX's admin can pause it too), so graduation went on
    /// without the burn and the LP sits in the launchpad until anyone calls `BurnDeferredLp`
    /// (audit 2026-12-03, P3-04; re-check RCA-01, RCA-05).
    pub lp_burn_deferred: bool,
    /// Frozen `GraduationTerms::listing_deadline_blocks` (OD-3).
    pub listing_deadline_blocks: u32,
    /// Frozen `GraduationTerms::stuck_timeout_blocks` (OD-4).
    pub stuck_timeout_blocks: u32,
    /// Frozen `GraduationTerms::pair_settle_blocks`: the settle wait of a deposit whose outcome
    /// was not clean, like the other graduation terms out of an admin change's reach (G3 N-6).
    pub pair_settle_blocks: u32,
    /// Blocks added to the listing deadline by contests: each time a message that could not
    /// finish its step (too little gas to send or wait for its calls, a lost lock, a trap) held
    /// the lock while another `Graduate` was refused for it, the blocks since the previous
    /// contest (or since `Ready`), at most `CONTEST_GAP_CAP_BLOCKS`, and at least the blocks it
    /// held the lock (G3 N-5, G5-A1). Capped in total at `listing_deadline_blocks` (BTA-01), so
    /// the worst-case wait before `Unwind` opens is `2 * listing_deadline_blocks` (14 days at
    /// mainnet's 7-day deadline) regardless of repeated contests.
    pub listing_extension: u32,
    /// Block the current lock was taken.
    pub lock_taken_at: u32,
    /// A `Graduate` was refused (`GraduationInProgress`) while the current lock was held.
    pub lock_contested: bool,
    /// Block of the last contest that moved the listing deadline (0: none yet). G5-A1.
    pub last_contest_at: u32,
    /// The pinned pair's wVARA balance when the pool was written off (`Stuck`), `None` for a
    /// pool never written off. `Reclaim` books at most what the pair's balance dropped since,
    /// so it never books wVARA another launch's pair returned (G3 N-3).
    pub pair_wvara_at_write_off: Option<U256>,
    /// wVARA of the pool the pair kept (`Stuck`) and that has not been reclaimed. It is off the
    /// books; `Reclaim` books it for the holders once RivrDEX returns it (RCA-04).
    pub pool_written_off: u128,
    /// Curve tokens sold when the launch was unwound: the holders' shares of anything reclaimed
    /// later are per token of this.
    pub sold_at_abort: U256,
    /// VARA reclaimed after the unwind, in total. Each holder's share is
    /// `reclaimed * redeemed / sold_at_abort` (`ClaimReclaimed`), whenever it redeemed.
    pub reclaimed: u128,
}

/// The most one contest moves a launch's listing deadline: the blocks since the previous contest,
/// up to about an hour. The keeper sends a contested launch's `Graduate` at least this often, so
/// contesting each of them keeps the deadline away and contesting fewer lets one list the launch
/// (G5-A1).
pub const CONTEST_GAP_CAP_BLOCKS: u32 = 1_200;

impl Launch {
    /// Whether the pool VARA can still be taken back: nothing has been deposited and no deposit
    /// is waiting to be resolved.
    pub fn is_unwindable(&self) -> bool {
        self.step.is_before_deposit() && !self.liquidity_added && self.pre_add_balances.is_none()
    }

    /// Whether `Unwind` may run now. A graduation that failed for real waits
    /// `graduation_timeout_blocks` from its first failure. A launch whose pool is not deposited
    /// may be unwound `listing_deadline_blocks` after `Ready`, plus `listing_extension` (OD-3),
    /// capped at `listing_deadline_blocks` (BTA-01). A `Stuck` launch waits `stuck_timeout_blocks`
    /// for RivrDEX to return its pool, or none once `Reclaim` has booked all of it (OD-4).
    pub fn unwind_allowed(&self, now: u32) -> bool {
        let since_failure = |wait: u32| self.failed_since.is_some_and(|at| now >= at.saturating_add(wait));
        match self.state {
            LaunchState::Ready | LaunchState::Graduating | LaunchState::Failed => {
                let failed_for_good = self.state == LaunchState::Failed && since_failure(self.graduation_timeout_blocks);
                self.is_unwindable() && (failed_for_good || self.listing_deadline_passed(now))
            }
            LaunchState::Stuck => self.pool_written_off == 0 || since_failure(self.stuck_timeout_blocks),
            _ => false,
        }
    }

    /// Whether `listing_deadline_blocks` have passed since the launch became `Ready` (OD-3).
    /// From then on a pool that is not in the pair goes back to the holders: `Graduate` no longer
    /// runs a step before the deposit, and `Unwind` is open. A deposit already sent is still
    /// settled, and a pool already deposited still lists.
    pub fn listing_deadline_passed(&self, now: u32) -> bool {
        now >= self.listing_deadline()
    }

    /// Block the listing deadline passes: `listing_deadline_blocks` after `Ready`, plus the
    /// blocks contests stopped the clock for (`listing_extension`, G3 N-5, G5-A1).
    pub fn listing_deadline(&self) -> u32 {
        self.ready_at
            .saturating_add(self.listing_deadline_blocks)
            .saturating_add(self.listing_extension)
    }

    /// The lock was held from `lock_taken_at` to `until` by a message that did not finish its
    /// step. If a `Graduate` was refused meanwhile (a contest), the listing clock before the
    /// deposit stops for the blocks since the previous contest, or since `Ready`, up to
    /// `CONTEST_GAP_CAP_BLOCKS`, and at least for the blocks this message held the lock.
    ///
    /// Total extension is bounded by the launch's own frozen `listing_deadline_blocks` (BTA-01):
    /// G5-A1 compensation still protects up to a full extra term, while a launch whose deposit is
    /// kept refused always reaches `Unwind` by `ready_at + 2 * listing_deadline_blocks`.
    pub fn extend_listing(&mut self, until: u32) {
        let before_deposit = self.is_unwindable()
            && matches!(self.state, LaunchState::Ready | LaunchState::Graduating | LaunchState::Failed);
        if self.lock_contested && before_deposit {
            let held = until.saturating_sub(self.lock_taken_at).max(1);
            let since = until
                .saturating_sub(self.last_contest_at.max(self.ready_at))
                .min(CONTEST_GAP_CAP_BLOCKS);
            self.listing_extension = self
                .listing_extension
                .saturating_add(held.max(since))
                .min(self.listing_deadline_blocks);
            self.last_contest_at = until;
        }
        self.lock_contested = false;
    }

    /// Whether VARA reclaimed later could still be owed to a holder who redeems now: the launch
    /// was unwound with its pool written off, and the pool may yet come back.
    pub fn reclaim_open(&self) -> bool {
        // Not `pool_written_off > 0 || reclaimed > 0`: between a `Reclaim`'s send and its reply
        // both are zero, and a redemption then went unrecorded (G3 N-7). A pool once written off
        // may come back at any time, so every later redemption is recorded.
        self.state == LaunchState::Aborted && self.pair_wvara_at_write_off.is_some()
    }

    /// The reclaimed VARA `redeemed` curve tokens are owed in all (rounded down).
    pub fn reclaimed_share(&self, redeemed: U256) -> u128 {
        if self.sold_at_abort.is_zero() {
            return 0;
        }
        (U256::from(self.reclaimed) * redeemed / self.sold_at_abort).low_u128()
    }

    pub fn lock_held(&self, now: u32) -> bool {
        self.lock && now < self.lock_expires_at
    }

    /// Takes the lock for message `owner` at `now`, until `expires_at`. Callers take it only when
    /// it is not held; one still set is an expired lock its message never released (its
    /// continuation never ran), which does not count toward the listing deadline (G3 N-5).
    pub fn take_lock(&mut self, owner: MessageId, now: u32, expires_at: u32) {
        if self.lock {
            let expired_at = self.lock_expires_at;
            self.extend_listing(expired_at);
        }
        self.lock_taken_at = now;
        self.lock_contested = false;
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

/// One account's entry under one launch. The value of three maps, each using its own fields:
/// `payouts` (`parked`, `in_flight`), `redemptions` (`tokens`, `paid`) and `snipe_bought`
/// (`tokens`). One type, so the three maps share one copy of the B-tree code: each value type
/// adds its own, and the program must stay under Gear's code-size limit.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Book {
    /// `payouts`: VARA parked for the account. An entry with this and `in_flight` at zero is
    /// removed.
    pub parked: u128,
    /// `payouts`: value sends to the account still awaiting their reply.
    pub in_flight: u32,
    /// `redemptions`: curve tokens it redeemed after the unwind. `snipe_bought`: curve tokens it
    /// bought inside the anti-snipe window.
    pub tokens: U256,
    /// `redemptions`: reclaimed VARA already paid to it for them.
    pub paid: u128,
}

/// One account's payout book for one launch: VARA parked for it, and how many value sends to it
/// still await their reply.
pub type Payout = Book;

/// What one account redeemed from a launch whose pool was written off (RCA-04).
pub type Redemption = Book;

impl Book {
    /// A `payouts` entry that holds nothing and awaits nothing.
    pub fn is_empty(&self) -> bool {
        self.parked == 0 && self.in_flight == 0
    }
}

#[derive(Debug)]
pub struct State {
    pub config: Config,
    pub admin: ActorId,
    pub paused_buys: bool,
    /// Block the current pause of buys began, while buys are paused.
    pub paused_since: Option<u32>,
    /// Blocks buys were paused in all, ended pauses only (`pause_clock` adds the current one).
    pub paused_blocks: u64,
    /// Curve tokens each wallet bought from a launch inside its anti-snipe window:
    /// `(launch, wallet) -> tokens` (G3 N-4). The entry is created before the buy's await, so its
    /// continuation only updates it; entries of a launch whose window ended are pruned a few at a
    /// time by later trades on that launch (`prune_snipe`). Only `Book::tokens` is used.
    pub snipe_bought: BTreeMap<(ActorId, ActorId), Book>,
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
    /// Native VARA held by the program for in-flight operations not yet on `total_liabilities`:
    /// a `Launch`'s attached value while its token spawns, a `Sell`'s gross while its token
    /// transfer awaits, and a `Buy`'s fees while its transfer awaits (BTC-01, BTB-04). Subtracted
    /// from the free reserve so concurrent launches cannot spend in-flight user value.
    pub value_in_flight: u128,
    /// wVARA the program holds for launches that wrapped but have not added liquidity yet.
    ///
    /// Pessimistic books (re-check of 2026-12-04, RCA-02, RCA-03; OD-2 (A)): wVARA leaving the
    /// program (an unwrap burn, a pool deposit) is taken off when its message is sent, and wVARA
    /// arriving (a wrap mint) is added only when its reply confirms it; a failed outflow is
    /// added back only on evidence that the wVARA is still ours. So the program always holds at
    /// least this much, whatever interleaves, and no program-wide lock is needed: a launch never
    /// waits for another launch's wVARA step.
    pub wvara_expected: u128,
    /// wVARA in motion and off the books: mints and burns awaiting their reply and deposits not
    /// settled yet. The program's wVARA balance can hold any part of it that belongs to another
    /// launch, so a surplus is attributed to a launch only above it (`wvara_surplus_floor`).
    pub wvara_pending: u128,
    /// Running total (wrapping) of every amount booked into or out of `wvara_expected` and
    /// `wvara_pending`. A message that reads the wVARA balance takes it before the read; what
    /// it grew by meanwhile bounds how far the books moved while the read was in flight.
    pub wvara_churn: u128,
    /// Sum of every launch's `pool_written_off`: wVARA that RivrDEX may return to the launchpad
    /// for a launch other than the one asking (G3 N-2).
    pub written_off_total: u128,
    /// Value sends awaiting their reply: (launch, `Tracked::To(recipient)`, amount). A bounce
    /// (error reply, value returned) re-credits the amount as a pending payout.
    pub payouts_in_flight: BTreeMap<MessageId, (ActorId, Tracked, u128)>,
    /// wVARA mints and burns awaiting their reply: (launch, `Tracked::Op(operation)`, amount).
    /// Its own map, so a scan for a launch's wVARA operation never walks value sends; the same
    /// value type as `payouts_in_flight`, so the two share their code. They are booked
    /// in `handle_reply`, which runs even when the sending continuation is starved of gas, so a
    /// mint can never sit unbooked in the shared wVARA balance. A `BTreeMap`: no insert has to
    /// rebuild a table.
    pub wvara_in_flight: BTreeMap<MessageId, (ActorId, Tracked, u128)>,
    /// Curve tokens each account redeemed from a launch whose pool was written off, and the
    /// reclaimed VARA already paid to it: `(account, launch) -> Redemption` (RCA-04).
    pub redemptions: BTreeMap<(ActorId, ActorId), Redemption>,
    /// Blocks of the launches accepted in the last `DAY_BLOCKS`, oldest first: a sliding
    /// window for `Config::max_launches_per_day`, so no boundary allows two quotas in a row
    /// (audit 2026-12-03, P2C-14). A launch is counted here once its token spawned; one still
    /// spawning is counted through `spawning` (RCB-03). Room is reserved like `launch_order`'s.
    pub recent_launches: VecDeque<u32>,
    /// Nominated by an applied `AdminChange::Admin` (or by the constructor); becomes the admin
    /// once it calls `accept_admin`.
    pub pending_admin: Option<ActorId>,
    /// Admin changes waiting out the timelock, oldest first (H-03).
    pub queued_changes: Vec<QueuedChange>,
    pub next_change_id: u64,
}

/// What a message awaiting its reply is for: a value send to an account (`payouts_in_flight`)
/// or a wVARA operation (`wvara_in_flight`). One type for both maps' values, so their code is
/// shared (Gear's code-size limit).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tracked {
    To(ActorId),
    Op(WvaraOp),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WvaraOp {
    /// Pool VARA wrapped at `WrapVara`.
    Wrap,
    /// Pool VARA unwrapped back into escrow by `Unwind`.
    Unwrap,
    /// A written-off pool that RivrDEX returned, unwrapped for the launch's holders by `Reclaim`.
    Reclaim,
}

/// A wVARA balance read and what the books said around it: `churn_before` is
/// `State::wvara_churn` taken before the read was sent.
#[derive(Debug, Clone, Copy)]
pub struct WvaraReading {
    pub held: U256,
    pub churn_before: u128,
}

impl State {
    pub fn new(config: Config, admin: ActorId) -> Self {
        Self {
            config,
            admin,
            paused_buys: false,
            paused_since: None,
            paused_blocks: 0,
            snipe_bought: BTreeMap::new(),
            launches: BTreeMap::new(),
            launch_order: Vec::new(),
            spawning: 0,
            config_version: 0,
            names: BTreeSet::new(),
            symbols: BTreeSet::new(),
            last_launch_by_creator: BTreeMap::new(),
            payouts: BTreeMap::new(),
            total_liabilities: 0,
            value_in_flight: 0,
            wvara_expected: 0,
            wvara_pending: 0,
            wvara_churn: 0,
            written_off_total: 0,
            payouts_in_flight: BTreeMap::new(),
            wvara_in_flight: BTreeMap::new(),
            redemptions: BTreeMap::new(),
            recent_launches: VecDeque::new(),
            pending_admin: None,
            queued_changes: Vec::new(),
            next_change_id: 1,
        }
    }

    /// Pauses or resumes buys at block `now`, keeping the pause clock (G3 N-4).
    pub fn set_paused(&mut self, paused: bool, now: u32) {
        match (self.paused_buys, paused) {
            (false, true) => self.paused_since = Some(now),
            (true, false) => {
                let since = self.paused_since.take().unwrap_or(now);
                self.paused_blocks = self.paused_blocks.saturating_add(u64::from(now.saturating_sub(since)));
            }
            _ => {}
        }
        self.paused_buys = paused;
    }

    /// Blocks buys have been paused in all, up to `now`.
    pub fn pause_clock(&self, now: u32) -> u64 {
        let current = self.paused_since.map_or(0, |since| u64::from(now.saturating_sub(since)));
        self.paused_blocks.saturating_add(current)
    }

    /// Block `launch`'s anti-snipe window ends (exclusive), its clock stopped while buys were
    /// paused after the launch (G3 N-4). A pause after the window ended moves this block by the
    /// pause's length, which still leaves it behind `now`: the window never reopens.
    pub fn snipe_end(&self, launch: &Launch, now: u32) -> u32 {
        let paused = self.pause_clock(now).saturating_sub(launch.pause_clock_at_launch);
        let paused = u32::try_from(paused).unwrap_or(u32::MAX);
        launch.snipe_until.saturating_add(paused)
    }

    /// What `wallet` bought from `token` inside its anti-snipe window.
    pub fn snipe_bought_by(&self, token: ActorId, wallet: ActorId) -> U256 {
        self.snipe_bought.get(&(token, wallet)).map(|b| b.tokens).unwrap_or_default()
    }

    /// Drops up to `max` window entries of `token`; called once its window has ended, before an
    /// await (removal never allocates; the key list is small).
    pub fn prune_snipe(&mut self, token: ActorId, max: usize) {
        let range = (token, ActorId::zero())..=(token, ActorId::from([u8::MAX; 32]));
        let keys: Vec<(ActorId, ActorId)> = self.snipe_bought.range(range).take(max).map(|(k, _)| *k).collect();
        for key in keys {
            self.snipe_bought.remove(&key);
        }
    }

    /// Releases `token`'s lock if message `owner` holds it.
    pub fn release_launch_lock(&mut self, token: ActorId, owner: MessageId) {
        self.launch_mut(&token).release_lock(owner);
    }

    fn churn(&mut self, amount: u128) {
        self.wvara_churn = self.wvara_churn.wrapping_add(amount);
    }

    /// wVARA confirmed ours again (a confirmed mint, a reverted outflow).
    pub fn credit_wvara(&mut self, amount: u128) {
        self.wvara_expected = self.wvara_expected.saturating_add(amount);
        self.churn(amount);
    }

    /// wVARA that is leaving, or may have left (an outflow just sent, a pool the pair kept).
    pub fn debit_wvara(&mut self, amount: u128) {
        self.wvara_expected = self.wvara_expected.saturating_sub(amount);
        self.churn(amount);
    }

    pub fn pend_wvara(&mut self, amount: u128) {
        self.wvara_pending = self.wvara_pending.saturating_add(amount);
        self.churn(amount);
    }

    pub fn unpend_wvara(&mut self, amount: u128) {
        self.wvara_pending = self.wvara_pending.saturating_sub(amount);
        self.churn(amount);
    }

    /// How far the books may have moved since `churn_before` was taken.
    pub fn wvara_slack(&self, churn_before: u128) -> u128 {
        self.wvara_churn.wrapping_sub(churn_before)
    }

    /// Whether a balance read shows less wVARA than the books say the program must hold: an
    /// outside event (a wVARA admin burn), never a concurrent operation of the launchpad. The
    /// read ran some time between `churn_before` and now; the books can have grown by at most
    /// the churn since, so the check is against the books less that.
    pub fn wvara_short(&self, r: WvaraReading) -> bool {
        r.held.saturating_add(U256::from(self.wvara_slack(r.churn_before))) < U256::from(self.wvara_expected)
    }

    /// The least of a balance read that can belong to nobody on the books: the read, less the
    /// books, less every amount in motion that another launch may own (`exclude` is the asking
    /// launch's own pending amount), less how far the books moved during the read. Anything
    /// above it is donated wVARA or wVARA returned to a launch whose pool is off the books
    /// (C-01: one launch never takes another's wVARA, however the messages interleave).
    pub fn wvara_surplus_floor(&self, r: WvaraReading, exclude: u128) -> u128 {
        let others = self.wvara_pending.saturating_sub(exclude);
        let owed = U256::from(self.wvara_expected)
            .saturating_add(U256::from(others))
            .saturating_add(U256::from(self.wvara_slack(r.churn_before)));
        let surplus = r.held.saturating_sub(owed);
        if surplus > U256::from(u128::MAX) {
            u128::MAX
        } else {
            surplus.low_u128()
        }
    }

    /// Records a wVARA mint or burn that was just sent. A burn takes its amount off
    /// `wvara_expected` at once (pessimistic booking): the shared balance then never counts
    /// wVARA that may already be gone. An error reply puts it back. A reclaim burn spends wVARA
    /// that was never on the books.
    pub fn track_wvara_sent(&mut self, id: MessageId, token: ActorId, op: WvaraOp, amount: u128) {
        if op == WvaraOp::Unwrap {
            self.debit_wvara(amount);
        }
        if op == WvaraOp::Reclaim {
            let l = self.launch_mut(&token);
            l.pool_written_off = l.pool_written_off.saturating_sub(amount);
            self.written_off_total = self.written_off_total.saturating_sub(amount);
        }
        self.pend_wvara(amount);
        self.wvara_in_flight.insert(id, (token, Tracked::Op(op), amount));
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
        self.payouts_in_flight.insert(id, (token, Tracked::To(to), amount));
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
        // Each map holds only its own kind of `Tracked`.
        if let Some((token, Tracked::To(to), amount)) = self.payouts_in_flight.remove(&reply_to) {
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
        if let Some((token, Tracked::Op(op), amount)) = self.wvara_in_flight.remove(&reply_to) {
            self.unpend_wvara(amount);
            if !is_error {
                self.book_wvara_op(token, op, amount, value);
            } else {
                match op {
                    // The mint was reverted and its value came back with the error reply.
                    WvaraOp::Wrap => {}
                    // The burn was reverted: the wVARA is still ours.
                    WvaraOp::Unwrap => self.credit_wvara(amount),
                    // Still ours, and still the written-off pool's: `Reclaim` may try again.
                    WvaraOp::Reclaim => {
                        let l = self.launch_mut(&token);
                        l.pool_written_off = l.pool_written_off.saturating_add(amount);
                        self.written_off_total = self.written_off_total.saturating_add(amount);
                    }
                }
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
                self.credit_wvara(amount);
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
            WvaraOp::Reclaim => {
                // Returned pool VARA, never on the books. Before the unwind it is simply escrow
                // again; after it, it is shared by every token sold at the unwind, those already
                // redeemed included (`ClaimReclaimed`), so the order of exits changes nothing.
                let credited = received.min(amount);
                let l = self.launch_mut(&token);
                if l.state == LaunchState::Aborted {
                    l.reclaimed = l.reclaimed.saturating_add(credited);
                } else {
                    l.escrow = l.escrow.saturating_add(credited);
                }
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

    pub fn add_in_flight(&mut self, amount: u128) {
        self.value_in_flight = self.value_in_flight.saturating_add(amount);
    }

    pub fn sub_in_flight(&mut self, amount: u128) {
        self.value_in_flight = self.value_in_flight.saturating_sub(amount);
    }

    /// Native VARA in `available` that belongs neither to booked liabilities nor to in-flight
    /// launches and trades (BTC-01).
    pub fn free_reserve(&self, available: u128) -> u128 {
        available
            .saturating_sub(self.total_liabilities)
            .saturating_sub(self.value_in_flight)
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
    /// `Reclaim` found nothing it can book for this launch: no pool written off, nothing of it
    /// left the pinned pair since the write-off, or no unattributed wVARA covers it yet (RCA-04,
    /// G3 N-3).
    NotReclaimable,
    /// Another message holds the launch's lock. The refusal is recorded: if that message then
    /// cannot finish its step, the blocks it held the lock move the listing deadline (G3 N-5).
    GraduationInProgress,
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

        st.wvara_in_flight.insert(failed, (token, Tracked::Op(WvaraOp::Wrap), 600));
        assert!(st.wvara_op_pending(&token));
        st.on_reply(failed, true, 0);
        assert!(!st.wvara_op_pending(&token) && !st.launch(&token).wrapped, "a reverted mint books nothing");

        st.wvara_in_flight.insert(mint, (token, Tracked::Op(WvaraOp::Wrap), 600));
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
        assert_eq!(st.payouts[&(to, token)], Payout { parked: 50, in_flight: 2, ..Payout::default() });
        assert_eq!(st.take_parked(token, to), 50);
        assert_eq!(st.payouts[&(to, token)], Payout { parked: 0, in_flight: 2, ..Payout::default() }, "a send is still in flight");
        st.on_reply(a, false, 0);
        assert!(st.payouts.contains_key(&(to, token)));
        st.on_reply(b, true, 0);
        assert_eq!(st.payouts[&(to, token)], Payout { parked: 20, in_flight: 0, ..Payout::default() });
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

    /// Re-check RCA-02/03 (plan 4.3, OD-2 A): wVARA in motion is never on the books. A deposit
    /// is debited when sent; a balance read taken while it is out cannot show anyone a surplus
    /// that is really the deposit, whoever asks, however the read and the booking interleave.
    #[test]
    fn rca02_pessimistic_books_never_count_wvara_in_motion() {
        let mut st = State::new(zeroed(), ActorId::zero());
        // Two launches wrapped: 600 (A) and 400 (B).
        st.credit_wvara(1_000);
        let read_early = st.wvara_churn;
        // A's deposit is sent: off the books and in motion at once.
        st.debit_wvara(600);
        st.pend_wvara(600);
        assert_eq!((st.wvara_expected, st.wvara_pending), (400, 600));
        let read_late = st.wvara_churn;
        let r = |held: u32, churn_before| WvaraReading { held: U256::from(held), churn_before };
        // A read from before the send still shows 1000: nobody is short, nobody sees a surplus.
        assert!(!st.wvara_short(r(1_000, read_early)));
        assert_eq!(st.wvara_surplus_floor(r(1_000, read_early), 0), 0);
        assert_eq!(st.wvara_surplus_floor(r(1_000, read_early), 600), 0, "the slack covers the move");
        // A read after the send, deposit not landed yet: only A itself may see its own pool.
        assert_eq!(st.wvara_surplus_floor(r(1_000, read_late), 0), 0, "B never sees A's pool");
        assert_eq!(st.wvara_surplus_floor(r(1_000, read_late), 600), 600);
        // The deposit landed (the pair took 600): exactly the books are left, nobody is short.
        assert!(!st.wvara_short(r(400, read_late)));
        assert!(st.wvara_short(r(399, read_late)), "an outside burn is seen");
        // Settled as landed: the pending amount goes; the books stay.
        st.unpend_wvara(600);
        assert_eq!((st.wvara_expected, st.wvara_pending), (400, 0));
        // Settled as not landed instead: credited back.
        st.credit_wvara(600);
        assert_eq!(st.wvara_expected, 1_000);
        // A donation of 5 is a surplus to everyone, and only it is.
        let now = st.wvara_churn;
        assert_eq!(st.wvara_surplus_floor(r(1_005, now), 0), 5);
    }

    /// Re-check RCA-04 (plan 5.1, OD-4): a reclaim burn spends wVARA that was never on the books.
    /// It takes its amount off the written-off pool when sent; an error reply puts it back; a
    /// booked one goes to the escrow before the unwind and to the reclaimed pot after it, owed
    /// either way, and only with the VARA that arrived.
    #[test]
    fn rca04_a_reclaim_is_booked_once_and_only_with_what_arrived() {
        let token = ActorId::from(7u64);
        let mut st = State::new(zeroed(), ActorId::zero());
        let mut launch: Launch = zeroed();
        launch.state = LaunchState::Stuck;
        launch.escrow = 10;
        launch.pool_written_off = 600;
        st.launches.insert(token, launch);
        st.owe(10);
        let (a, b, c) = (MessageId::from(1u64), MessageId::from(2u64), MessageId::from(3u64));

        st.track_wvara_sent(a, token, WvaraOp::Reclaim, 600);
        assert_eq!((st.launch(&token).pool_written_off, st.wvara_expected, st.wvara_pending), (0, 0, 600));
        assert!(st.wvara_op_pending(&token));
        st.on_reply(a, true, 0);
        assert_eq!((st.launch(&token).pool_written_off, st.wvara_pending), (600, 0), "a reverted burn books nothing");

        // Before the unwind: back into the escrow.
        st.track_wvara_sent(b, token, WvaraOp::Reclaim, 200);
        st.on_reply(b, false, 200);
        let l = st.launch(&token);
        assert_eq!((l.escrow, l.reclaimed, l.pool_written_off, st.total_liabilities), (210, 0, 400, 210));
        // After it: into the pot, and only what arrived.
        st.launch_mut(&token).state = LaunchState::Aborted;
        st.track_wvara_sent(c, token, WvaraOp::Reclaim, 400);
        st.on_reply(c, false, 300);
        let l = st.launch(&token);
        assert_eq!((l.escrow, l.reclaimed, l.pool_written_off, st.total_liabilities), (210, 300, 0, 510));
        assert_eq!(st.wvara_expected, 0, "a reclaim never touches the books");
        st.on_reply(c, false, 300);
        assert_eq!(st.total_liabilities, 510, "a reply is booked once");
    }

    /// OD-3 / OD-4: when `Unwind` may run.
    #[test]
    fn od3_od4_when_a_launch_may_be_unwound() {
        let mut l: Launch = zeroed();
        l.graduation_timeout_blocks = 100;
        l.listing_deadline_blocks = 1_000;
        l.stuck_timeout_blocks = 500;
        l.ready_at = 50;
        // Ready, no failure: only the listing deadline opens it, counted from `Ready`.
        l.state = LaunchState::Ready;
        assert!(!l.unwind_allowed(1_049));
        assert!(l.unwind_allowed(1_050) && l.listing_deadline_passed(1_050));
        // Failed for real: the graduation timeout from the first failure, or the deadline.
        l.state = LaunchState::Failed;
        l.step = GradStep::ApproveWvara;
        l.failed_since = Some(200);
        assert!(!l.unwind_allowed(299));
        assert!(l.unwind_allowed(300));
        // Graduating (retrying, no failure): only the deadline.
        l.state = LaunchState::Graduating;
        assert!(!l.unwind_allowed(1_049) && l.unwind_allowed(1_050));
        // A deposit waiting to be settled is never unwound, deadline or not.
        l.step = GradStep::AddLiquidity;
        l.pre_add_balances = Some((U256::zero(), U256::zero()));
        assert!(!l.unwind_allowed(10_000));
        l.pre_add_balances = None;
        l.liquidity_added = true;
        assert!(!l.unwind_allowed(10_000), "a deposited pool lists");
        // Stuck: the stuck timeout, or at once when its pool was reclaimed in full.
        l.liquidity_added = false;
        l.state = LaunchState::Stuck;
        l.failed_since = Some(2_000);
        l.pool_written_off = 600;
        assert!(!l.unwind_allowed(2_499) && l.unwind_allowed(2_500));
        l.pool_written_off = 0;
        assert!(l.unwind_allowed(2_001));
        for state in [LaunchState::Trading, LaunchState::Graduated, LaunchState::Aborted] {
            l.state = state;
            assert!(!l.unwind_allowed(u32::MAX), "{state:?}");
        }
    }

    /// RCA-04: every token sold at the unwind shares the reclaimed pot, rounded down.
    #[test]
    fn rca04_the_reclaimed_pot_is_shared_pro_rata() {
        let mut l: Launch = zeroed();
        l.reclaimed = 1_000;
        assert_eq!(l.reclaimed_share(U256::from(5u32)), 0, "nothing sold at the unwind, nothing shared");
        l.sold_at_abort = U256::from(3u32);
        assert_eq!(l.reclaimed_share(U256::from(1u32)), 333);
        assert_eq!(l.reclaimed_share(U256::from(3u32)), 1_000);
        // Redemptions are recorded once the pool was written off: anything may still be
        // reclaimed, including while a `Reclaim`'s burn awaits its reply and both the written-off
        // amount and the pot read zero (G3 N-7).
        l.state = LaunchState::Aborted;
        l.reclaimed = 0;
        assert!(!l.reclaim_open(), "a pool never written off owes nobody anything later");
        l.pair_wvara_at_write_off = Some(U256::zero());
        assert!(l.reclaim_open());
        l.pool_written_off = 0;
        assert!(l.reclaim_open(), "a reclaim in flight leaves the pot open");
        l.state = LaunchState::Stuck;
        assert!(!l.reclaim_open(), "before the unwind a reclaim goes to the escrow");
    }

    /// G3 N-5 and G5-A1: a contest (a `Graduate` refused while a message that then did not
    /// finish its step held the lock) stops the listing clock for the blocks since the previous
    /// contest, or since `Ready`, capped, and at least for the blocks the lock was held; an
    /// expired lock taken over counts until it expired. Without a contest nothing moves.
    #[test]
    fn n5_contests_stop_the_listing_clock_since_the_previous_one() {
        let mut l: Launch = zeroed();
        l.listing_deadline_blocks = 2_000;
        l.ready_at = 50;
        l.state = LaunchState::Graduating;
        assert_eq!(l.listing_deadline(), 2_050);
        // Starved, nobody refused meanwhile: nothing moves.
        l.take_lock(MessageId::from([1u8; 32]), 100, 130);
        l.extend_listing(103);
        assert_eq!(l.listing_deadline(), 2_050);
        // Starved within its block while a `Graduate` was refused: the 50 blocks since `Ready`.
        l.take_lock(MessageId::from([1u8; 32]), 100, 130);
        l.lock_contested = true;
        l.extend_listing(100);
        assert_eq!(l.listing_deadline(), 2_100, "the clock stopped from Ready to the first contest");
        assert_eq!(l.last_contest_at, 100);
        l.release_lock(MessageId::from([1u8; 32]));
        // Never released, contested: the next taker counts until the lock expired (230), from
        // the previous contest (100).
        l.take_lock(MessageId::from([2u8; 32]), 200, 230);
        l.lock_contested = true;
        l.take_lock(MessageId::from([3u8; 32]), 240, 270);
        assert_eq!(l.listing_deadline(), 2_230);
        assert!(!l.lock_contested);
        l.release_lock(MessageId::from([3u8; 32]));
        // A long quiet spell counts only up to the per-contest cap.
        l.take_lock(MessageId::from([4u8; 32]), 5_000, 5_030);
        l.lock_contested = true;
        l.extend_listing(5_001);
        assert_eq!(l.listing_deadline(), 2_230 + CONTEST_GAP_CAP_BLOCKS);
        l.release_lock(MessageId::from([4u8; 32]));
        // A contest in the next block: one block.
        l.take_lock(MessageId::from([5u8; 32]), 5_002, 5_030);
        l.lock_contested = true;
        l.extend_listing(5_002);
        assert_eq!(l.listing_deadline(), 2_231 + CONTEST_GAP_CAP_BLOCKS);
        // Further contests cap at `listing_deadline_blocks` (BTA-01).
        l.take_lock(MessageId::from([6u8; 32]), 7_000, 7_030);
        l.lock_contested = true;
        l.extend_listing(7_001);
        assert_eq!(l.listing_extension, l.listing_deadline_blocks);
        assert_eq!(l.listing_deadline(), l.ready_at + 2 * l.listing_deadline_blocks);
        // After the deposit nothing moves it.
        l.listing_extension = 100;
        l.liquidity_added = true;
        l.lock_contested = true;
        l.extend_listing(10_000);
        assert_eq!(l.listing_extension, 100);
    }

    /// BTA-01 + G5-A1: contests compensate up to `listing_deadline_blocks` total (keeping the
    /// deadline ahead for up to one full extra term), and never push `listing_deadline()` past
    /// `ready_at + 2 * listing_deadline_blocks` (14 days at mainnet's 7-day deadline).
    #[test]
    fn bta01_listing_extension_caps_at_listing_deadline_blocks() {
        let mut l: Launch = zeroed();
        l.listing_deadline_blocks = 201_600; // mainnet 7 days
        l.ready_at = 1_000;
        l.state = LaunchState::Graduating;
        let max_deadline = l.ready_at + 2 * l.listing_deadline_blocks;
        let mut now = l.ready_at;
        for i in 0..250u32 {
            now += CONTEST_GAP_CAP_BLOCKS;
            let id = MessageId::from([i as u8; 32]);
            l.take_lock(id, now, now + 30);
            l.lock_contested = true;
            l.extend_listing(now);
            l.release_lock(id);
            assert!(l.listing_extension <= l.listing_deadline_blocks);
            assert!(l.listing_deadline() <= max_deadline);
            if now < l.ready_at + l.listing_deadline_blocks {
                // G5-A1 still compensates up to one full extra term.
                assert_eq!(l.listing_deadline(), now + l.listing_deadline_blocks);
            }
        }
        assert_eq!(l.listing_extension, l.listing_deadline_blocks);
        assert_eq!(l.listing_deadline(), max_deadline);
        assert!(!l.unwind_allowed(max_deadline - 1));
        assert!(l.unwind_allowed(max_deadline));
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
