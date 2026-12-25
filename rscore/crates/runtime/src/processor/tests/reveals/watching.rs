//! What a live Runtime does while a jurisdiction is slow, wrong or silent.
use super::*;
use crate::processor::live::watching::{LiveJWatcher, live_j_watchers};
use xln_rscore_entity_kernel::{ExternalWalletBalanceRecord, ExternalWalletState};

const OWNER: [u8; 20] = [0x55; 20];
const TOKEN: [u8; 20] = [0x66; 20];

impl User {
    fn watcher(&mut self) -> &mut LiveJWatcher {
        self.service.j_watchers.front_mut().expect("one watcher")
    }

    /// Turns of the whole Runtime until this is true.
    fn turn_until(&mut self, is_done: impl Fn(&mut LiveJWatcher) -> bool) {
        let started = Instant::now();
        while !is_done(self.watcher()) {
            self.service.process_next(Duration::from_millis(1)).unwrap();
            assert!(started.elapsed() < Duration::from_secs(8), "no progress");
        }
    }
}

#[test]
fn a_node_that_fails_is_asked_again_and_no_block_is_lost() {
    let mut user = User::new("failing");
    user.target.register(&[]);
    user.target.refuse(true);
    user.turn_until(|watcher| !watcher.retry_after.is_zero());
    assert_eq!(user.watcher().cursor.scanned_through, 0);
    let window = user.watcher().config.max_blocks_per_poll;
    assert_eq!(window, crate::j_watcher::MAX_SAFE_INTEGER / 2);
    user.target.refuse(false);
    user.watcher().next_poll = Instant::now();
    user.turn_until(|watcher| watcher.cursor.scanned_through == 1);
    assert!(user.watcher().retry_after.is_zero());
    user.close();
}

#[test]
fn a_silent_node_does_not_hold_up_the_runtime() {
    let mut user = User::new("silent-watcher");
    user.target.register(&[]);
    user.target.silence(true);
    let started = Instant::now();
    for _ in 0..100 {
        user.service.process_next(Duration::from_millis(1)).unwrap();
    }
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(user.watcher().cursor.scanned_through, 0);
    user.target.silence(false);
    user.turn_until(|watcher| watcher.cursor.scanned_through == 1);
    user.close();
}

#[test]
fn blocks_that_were_read_but_not_certified_may_be_replaced() {
    let mut user = User::new("fork");
    user.target.register(&[]);
    user.target.register(&[]);
    user.turn_until(|watcher| watcher.cursor.scanned_through == 2);
    let abandoned = user.watcher().cursor.block_hash;
    user.target.fork(3);
    user.turn_until(|watcher| watcher.cursor.scanned_through == 3);
    assert_ne!(user.watcher().cursor.block_hash, abandoned);
    user.close();
}

#[test]
fn a_wallet_that_an_entity_adds_later_is_watched_from_its_next_range() {
    let mut user = User::new("wallet");
    user.target.register(&[]);
    user.turn_until(|watcher| watcher.cursor.scanned_through == 1);
    assert!(user.watcher().config.external_wallets.is_empty());
    user.edit = |state, _| {
        let mut wallet = ExternalWalletState::empty();
        let balance = ExternalWalletBalanceRecord {
            token_address: TOKEN,
            token_id: Some(1),
            balance: 7.into(),
            j_height: 1,
            transaction_hash: None,
        };
        wallet.put_balance(OWNER, balance).unwrap();
        state.entity.external_wallet = Some(wallet);
    };
    user.store(&[]);
    user.target.register(&[]);
    user.turn_until(|watcher| watcher.cursor.scanned_through == 2);
    let watched = &user.watcher().config.external_wallets[&OWNER];
    assert_eq!(watched.balances, [(TOKEN, 1)].into());
    user.close();
}

#[test]
fn a_seat_that_left_its_board_no_longer_holds_back_the_others() {
    let mut user = User::new("retired");
    assert_eq!(user.service.j_watchers.len(), 1);
    user.edit = |_, live| {
        let config = &mut live.entity_consensus.state.authority.config;
        config.validators = vec![repeat(0x77, 20)];
        config.shares = [(repeat(0x77, 20), 1)].into();
    };
    user.store(&[]);
    user.service.process_next(Duration::from_millis(1)).unwrap();
    assert!(user.service.j_watchers.is_empty());
    user.close();
}

/// Zero is a real depth, of a local chain and of TRON. A lost one is not zero: the newest block may still go.
#[test]
fn a_chain_without_a_known_finality_is_not_watched() {
    let mut user = User::new("depthless");
    let open = |user: &mut User| live_j_watchers(&mut user.next_frame(), &BTreeSet::new());
    assert_eq!(open(&mut user).unwrap().len(), 1);
    user.depth = None;
    let error = open(&mut user).map(|watchers| watchers.len()).unwrap_err();
    assert!(
        error.to_string().contains("CONFIRMATION_DEPTH_MISSING"),
        "{error}"
    );
    user.close();
}
