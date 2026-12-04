//! Curve Launch launchpad for Tokenator 2.0.
//!
//! One program holds every bonding curve. It spawns Tokenator VFTs with itself as the sole
//! admin / minter / burner, custodies the VARA buyers put in, and once a curve sells out lists
//! the token on RivrDEX in a resumable, one-step-per-message graduation that ends with the LP
//! tokens sent to RivrDEX's dead address and every VFT role renounced. Design:
//! `docs/plans/01-curve-launch.md`.
#![no_std]

pub mod curve;
pub mod service;
pub mod state;
pub mod wire;

extern crate alloc;

use alloc::rc::Rc;
use sails_rs::{cell::RefCell, gstd::msg, prelude::*};
use service::LaunchpadService;
use state::{Config, State};

pub struct LaunchpadProgram {
    /// Shared so a critical hook (see `LaunchpadService::on_trap`) can reach it from
    /// `handle_signal`.
    state: Rc<RefCell<State>>,
}

#[sails_rs::program]
impl LaunchpadProgram {
    /// `admin_nominee` lets the deployer nominate the final admin (a multisig) at deployment:
    /// it takes over with `AcceptAdmin`, without waiting out the admin timelock, and the
    /// deployer stays admin until then (audit 2026-12-03, M-22, H-03).
    pub fn new(config: Config, admin_nominee: Option<ActorId>) -> Self {
        service::validate_config(&config);
        let admin = msg::source();
        if admin_nominee.is_some_and(|n| n.is_zero()) {
            panic!("ZeroAddress")
        }
        let mut state = State::new(config, admin);
        state.pending_admin = admin_nominee.filter(|n| *n != admin);
        Self {
            state: Rc::new(RefCell::new(state)),
        }
    }

    pub fn launchpad(&self) -> LaunchpadService<'_> {
        LaunchpadService::new(&self.state)
    }

    /// Books the outcome of tracked value sends (a bounced one is re-credited as a pending payout)
    /// and of wVARA mints and burns (a burn only with the value its reply carried).
    #[handle_reply]
    #[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
    fn on_reply(&self) {
        let (Ok(reply_to), Ok(code)) = (msg::reply_to(), msg::reply_code()) else {
            return;
        };
        self.state.borrow_mut().on_reply(reply_to, code.is_error(), msg::value());
    }
}
