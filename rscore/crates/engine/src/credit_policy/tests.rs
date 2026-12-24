use super::*;
use xln_rscore_protocol::catalog_token_anchor;

const WETH: u128 = 1_000_000_000_000_000_000;

/// $50,000 across USDC (1), WETH (2) and SUN (5). The built-in catalog has a rate for token 4,
/// this creditor committed none.
fn creditor() -> CreditorContext {
    CreditorContext {
        policy: CreditPolicy {
            usd_limit_minor: Some(50_000_000_000u64.into()),
            token_hard_limits: BTreeMap::new(),
            max_rebalance_fee_bps: 50,
        },
        anchors: [1, 2, 5]
            .into_iter()
            .filter_map(catalog_token_anchor)
            .collect(),
    }
}

/// Every debt stands exactly at its signed credit limit.
fn owes(left: bool, debts: &[(u16, u128)]) -> Risk {
    debts
        .iter()
        .map(|&(token, debt)| ((token, left), (debt.into(), debt.into(), 0.into())))
        .collect()
}

#[test]
fn the_dollar_limit_holds_to_the_smallest_unit_on_both_sides() {
    let creditor = creditor();
    let cases: [&[(u16, u128)]; 4] = [
        &[(1, 50_000_000_000)],
        &[(2, 20 * WETH)],
        &[(1, 2_500_000_000), (2, 19 * WETH)],
        &[(1, 50_000_000_000), (4, 1_000)],
    ];
    for left in [false, true] {
        for debts in cases {
            let mut over = debts.to_vec();
            over[0].1 += 1;
            let (exact, over) = (owes(left, debts), owes(left, &over));
            let judge = |before: &Risk, after: &Risk| creditor.check_risk(before, after, left);
            assert_eq!(judge(&Risk::new(), &exact), None);
            assert_eq!(
                judge(&exact, &over).as_deref(),
                Some("ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used=50000000001:limit=50000000000")
            );
            assert_eq!(judge(&over, &exact), None);
            assert_eq!(judge(&over, &over), None);
            assert_eq!(creditor.check_risk(&Risk::new(), &over, !left), None);
        }
    }
}

#[test]
fn every_debt_is_valued_exactly_and_rounded_up_on_its_own() {
    let mut creditor = creditor();
    let largest = (BigInt::from(1) << 255) - 1;
    assert_eq!(
        creditor.usd_minor(2, &largest),
        "144740111546645244279463731260859884816587480832050705049321980009892"
            .parse()
            .ok()
    );
    assert_eq!(creditor.usd_minor(2, &0.into()), Some(0.into()));
    assert_eq!(creditor.usd_minor(4, &0.into()), None);
    // One wei of WETH and one of SUN are far less than a micro-dollar together, and two apart.
    creditor.policy.usd_limit_minor = Some(1.into());
    assert_eq!(
        creditor
            .check_risk(&Risk::new(), &owes(true, &[(2, 1), (5, 1)]), true)
            .as_deref(),
        Some("ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used=2:limit=1")
    );
}

#[test]
fn above_the_dollar_limit_only_repaying_is_accepted() {
    let creditor = creditor();
    let before = owes(false, &[(2, 1_000 * WETH)]);
    let judge = |after: &[(u16, u128)]| creditor.check_risk(&before, &owes(false, after), false);
    assert_eq!(judge(&[(2, 999 * WETH)]), None);
    // The whole old debt is repaid by a new one, or a token without a rate is lent.
    let growing: [&[(u16, u128)]; 2] = [&[(1, 1)], &[(2, 1_000 * WETH), (4, 1)]];
    for after in growing {
        assert_eq!(
            judge(after).as_deref(),
            Some("ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used=2500000000000:limit=50000000000")
        );
    }
}

#[test]
fn portfolio_reduce_only_blocks_cross_token_growth_even_when_over_cap_token_cures() {
    let mut creditor = creditor();
    creditor.policy.usd_limit_minor = None;
    creditor.policy.token_hard_limits = [(1, BigInt::from(100)), (2, BigInt::from(1_000))].into();
    let before = owes(false, &[(1, 101)]);
    let judge = |weth| creditor.check_risk(&before, &owes(false, &[(1, 100), (2, weth)]), false);
    assert_eq!(
        judge(1_000).as_deref(),
        Some("ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=1:risk=101:limit=100")
    );
    // The debt that grows is named before the old one.
    assert_eq!(
        judge(1_001).as_deref(),
        Some("ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=2:risk=1001:limit=1000")
    );
}
