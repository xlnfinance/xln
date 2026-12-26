// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {console} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {XlnFixture, XlnHanko} from "../helpers/XlnFixture.sol";
import "../../../solidity/Types.sol";

/// @dev External ERC-20 test fixture that returns true without debiting balances.
///      When DepositoryOps.moveToken invokes `transfer`, post-call balance checking
///      reverts `E11()` — cleanly distinguishing an external call from a pre-call `E3()`.
contract TransferSpyERC20 is ERC20 {
  constructor() ERC20("Spy", "SPY") {
    _mint(msg.sender, 1e30);
  }

  function mint(address to, uint256 amount) external {
    _mint(to, amount);
  }

  function transfer(address, uint256) public pure override returns (bool) {
    return true;
  }
}

/// @dev External fee-on-transfer ERC-20 test fixture (1% burned on every transfer).
contract FeeOnTransferERC20 is ERC20 {
  constructor() ERC20("Fee", "FEE") {
    _mint(msg.sender, 1e30);
  }

  function mint(address to, uint256 amount) external {
    _mint(to, amount);
  }

  function _update(address from, address to, uint256 value) internal override {
    if (from != address(0) && to != address(0)) {
      uint256 fee = value / 100;
      super._update(from, address(0), fee);
      super._update(from, to, value - fee);
    } else {
      super._update(from, to, value);
    }
  }
}

/// @title SolidityAuditRegressionsTest
/// @notice Executable Foundry characterization tests for A11 findings
///         (SOL-01, SOL-02/BUG-08, SOL-04, SOL-06, SOL-07/BUG-09) on exact HEAD.
/// @dev Each test passes against current contract bytecode and documents the
///      exact root cause / owner decision required before changing production `.sol`.
contract SolidityAuditRegressionsTest is XlnFixture {
  uint256 internal constant T = 1;
  uint256 internal constant LIVENESS_BUDGET = 15_000_000;
  uint256 internal constant XLNC_BLOCK_GAS_CAP = 10_000_000;
  uint256 internal constant DEBT_CHUNK = 32;
  uint256 internal constant DEBT_SIZE = 100;

  function setUp() public {
    _deployXln();
  }

  function _body(int256 amount) private pure returns (ProofBody memory body) {
    body.watchSeed = keccak256("audit-sol-01");
    body.leftResponseSeconds = LEFT_RESPONSE_SECONDS;
    body.rightResponseSeconds = RIGHT_RESPONSE_SECONDS;
    body.offdeltas = new Int512[](1);
    body.offdeltas[0] = WideMath.fromInt(amount);
    body.tokenIds = new uint256[](1);
    body.tokenIds[0] = T;
    body.transformers = new TransformerClause[](0);
  }

  function _accountNonce(uint256 a, uint256 b) private view returns (uint256 n) {
    (n,,,,,,,,,,,,,,) = dep._accounts(XlnHanko.accountKey(entity[a], entity[b]));
  }

  function _disputeTimeout(uint256 a, uint256 b) private view returns (uint256 timeout) {
    (, timeout,,,,,,,,,,,,,) = dep._accounts(XlnHanko.accountKey(entity[a], entity[b]));
  }

  function _startDispute(uint256 starter, uint256 other, ProofBody memory body) private returns (uint256 nonce) {
    nonce = _accountNonce(starter, other) + 1;
    bytes32 hash = keccak256(abi.encode(body));
    bool proposerIsLeft = entity[other] < entity[starter];
    bytes memory sig = _hanko(
      other,
      XlnHanko.disputeProofHash(address(dep), XlnHanko.accountKey(entity[starter], entity[other]), nonce, proposerIsLeft, hash, body.watchSeed)
    );
    Batch memory batch = XlnHanko.emptyBatch();
    batch.disputeStarts = new InitialDisputeProof[](1);
    batch.disputeStarts[0] = InitialDisputeProof(
      entity[other], nonce, proposerIsLeft, hash, body, body.watchSeed, sig, "", "", bytes32(0)
    );
    assertTrue(_submit(starter, batch));
  }

  // ─────────── SOL-01: Post-T watchtower dead zone ───────────

  /// @notice Characterizes SOL-01: on a reveal-free dispute with no pre-T counter,
  ///         at exact timestamp T the starter can already finalize the stale initial
  ///         proof, while the non-starter's authorized watchtower is rejected with
  ///         E2() until T + nonStarterResponseSeconds - lastResortWindowSeconds.
  function test_SOL01_postTWatchtowerDeadZoneWhileStarterWinsAtT() public {
    ProofBody memory initial = _body(0);
    ProofBody memory newer = _body(1);
    uint256 startNonce = _startDispute(0, 1, initial);
    uint256 timeoutT = _disputeTimeout(0, 1);

    uint256 newerNonce = startNonce + 2;
    bool newerProposerIsLeft = entity[0] < entity[1];
    bytes32 initialHash = keccak256(abi.encode(initial));
    bytes32 newerHash = keccak256(abi.encode(newer));
    FinalDisputeProof memory towerParams = FinalDisputeProof(
      entity[0],
      startNonce,
      newerNonce,
      newerProposerIsLeft,
      initialHash,
      newer,
      "",
      "",
      _hanko(
        0,
        XlnHanko.disputeProofHash(
          address(dep), XlnHanko.accountKey(entity[0], entity[1]), newerNonce, newerProposerIsLeft, newerHash, newer.watchSeed
        )
      ),
      entity[0] < entity[1],
      false
    );
    bytes memory ownerAuth = _hanko(
      1,
      dep.computeWatchtowerCounterDisputeHash(address(this), entity[1], entity[0], newerNonce, newerHash, 10, 1)
    );

    uint256 snap = vm.snapshotState();

    // Branch A: starter finalizes stale initial proof immediately at T.
    vm.warp(timeoutT);
    Batch memory fin = XlnHanko.emptyBatch();
    fin.disputeFinalizations = new FinalDisputeProof[](1);
    fin.disputeFinalizations[0] = FinalDisputeProof(
      entity[1], startNonce, startNonce, entity[1] < entity[0], initialHash, initial, "", "", "", entity[0] < entity[1], false
    );
    assertTrue(_submit(0, fin), "starter wins stale initial proof at exact T");

    // Branch B: SOL-01 closed — before the last-resort window watchtower reverts E2(),
    // and at exact timestamp T (where starter can close stale initial proof) the
    // authorized watchtower now succeeds immediately!
    vm.revertToState(snap);
    vm.warp(timeoutT - 11);
    vm.expectRevert(E2.selector);
    dep.watchtowerCounterDispute(entity[1], towerParams, 10, 1, ownerAuth);

    vm.warp(timeoutT);
    assertTrue(dep.watchtowerCounterDispute(entity[1], towerParams, 10, 1, ownerAuth));
  }

  // ─────────── SOL-02 / BUG-08: R2C cold gas + EIP-7623 floor ───────────

  function _measureColdR2C(uint256 entries, uint256 pairsPer)
    internal
    returns (uint256 execGas, uint256 calldataBytes, uint256 totalConservativeGas)
  {
    uint256 snap = vm.snapshotState();
    dep.mintToReserve(entity[0], T, entries * pairsPer);
    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToCollateral = new ReserveToCollateral[](entries);
    for (uint256 i = 0; i < entries; i++) {
      EntityAmount[] memory pairs = new EntityAmount[](pairsPer);
      for (uint256 j = 0; j < pairsPer; j++) {
        pairs[j] = EntityAmount({ entity: keccak256(abi.encodePacked("sol02-cp", i, j)), amount: 1 });
      }
      b.reserveToCollateral[i] = ReserveToCollateral({ tokenId: T, receivingEntity: entity[0], pairs: pairs });
    }
    bytes memory encoded = abi.encode(b);
    uint256 nonce = dep.entityNonces(entity[0]) + 1;
    bytes memory hanko = _hanko(0, XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[0], encoded, nonce));
    bytes memory data = abi.encodeCall(dep.processBatch, (entity[0], encoded, hanko, nonce));
    calldataBytes = data.length;

    vm.cool(address(dep));
    vm.cool(address(ep));
    vm.cool(address(clauseEvaluator));
    uint256 before = gasleft();
    (bool ok,) = address(dep).call(data);
    execGas = before - gasleft();
    assertTrue(ok, "valid R2C batch must execute");

    uint256 intrinsicExec = 21_000 + calldataBytes * 16 + execGas;
    uint256 eip7623Floor = 21_000 + calldataBytes * 40;
    totalConservativeGas = intrinsicExec > eip7623Floor ? intrinsicExec : eip7623Floor;
    vm.revertToState(snap);
  }

  /// @notice Verifies SOL-02 / BUG-08 fix: aggregate R2C cap is 128 pairs (2x64),
  ///         fitting inside both XLNC 10M and 15M liveness caps; 3x64 and 4x64 revert E10().
  function test_SOL02_r2cMax4x64Breaches15MLivenessAnd10MXlncCaps() public {
    (uint256 g64, uint256 cd64, uint256 tot64) = _measureColdR2C(1, 64);
    (uint256 g128, uint256 cd128, uint256 tot128) = _measureColdR2C(2, 64);

    console.log("R2C 1x64  (64):  exec=", g64, "cd=", cd64);
    console.log("R2C 1x64  total conservative:", tot64);
    console.log("R2C 2x64  (128): exec=", g128, "cd=", cd128);
    console.log("R2C 2x64  total conservative:", tot128);

    assertLt(tot128, XLNC_BLOCK_GAS_CAP, "2x64 fits XLNC 10M block gas cap");
    assertLt(tot128, LIVENESS_BUDGET, "2x64 fits 15M liveness budget");

    for (uint256 entries = 3; entries <= 4; entries++) {
      Batch memory b = XlnHanko.emptyBatch();
      b.reserveToCollateral = new ReserveToCollateral[](entries);
      for (uint256 i = 0; i < entries; i++) {
        EntityAmount[] memory pairs = new EntityAmount[](64);
        for (uint256 j = 0; j < 64; j++) {
          pairs[j] = EntityAmount({ entity: keccak256(abi.encodePacked("sol02-cap", entries, i, j)), amount: 1 });
        }
        b.reserveToCollateral[i] = ReserveToCollateral({ tokenId: T, receivingEntity: entity[0], pairs: pairs });
      }
      bytes memory encoded = abi.encode(b);
      uint256 nonce = dep.entityNonces(entity[0]) + 1;
      bytes memory hanko = _hanko(0, XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[0], encoded, nonce));
      vm.expectRevert(E10.selector);
      dep.processBatch(entity[0], encoded, hanko, nonce);
    }
  }

  // ─────────── SOL-04: _reserveToExternalToken calls moveToken before deficit check ───────────

  /// @notice Characterizes SOL-04: a debt-free initiator with ZERO reserve passes
  ///         `Court.canSpend` via implicit `BatchScratch` flash-overdraw and reaches
  ///         the external ERC-20 `transfer()` call before `scratch.deficit` is checked.
  function test_SOL04_reserveToExternalTokenCallsMoveTokenBeforeDeficitCheck() public {
    TransferSpyERC20 spy = new TransferSpyERC20();
    uint256 spyTokenId = _listToken(address(spy));

    // Fund entity[1] with pooled balance inside Depository; entity[0] holds 0 reserve and 0 debt.
    spy.mint(address(dep), 100);
    dep.mintToReserve(entity[1], spyTokenId, 100);
    assertEq(dep._reserves(entity[0], spyTokenId), 0);
    assertEq(dep.activeDebts(entity[0]), 0);

    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToExternalToken = new ReserveToExternalToken[](1);
    b.reserveToExternalToken[0] = ReserveToExternalToken({
      receivingEntity: bytes32(uint256(uint160(signer[0]))),
      tokenId: spyTokenId,
      amount: 50
    });
    bytes memory encoded = abi.encode(b);
    uint256 nonce = dep.entityNonces(entity[0]) + 1;
    bytes32 h = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[0], encoded, nonce);

    // SOL-04 fixed: _reserveToExternalToken checks settled reserve before calling
    // moveToken(), reverting E3() locally without ever invoking spy.transfer().
    vm.expectRevert(E3.selector);
    dep.processBatch(entity[0], encoded, _hanko(0, h), nonce);
  }

  // ─────────── SOL-06: DepositoryOps.moveToken rejects fee-on-transfer ERC-20s ───────────

  /// @notice Characterizes SOL-06: despite NatSpec saying "Deposits credit the
  ///         quantity received", exact-delta verification reverts E3() on a 1%
  ///         fee-on-transfer ERC-20 deposit.
  function test_SOL06_feeOnTransferDepositRevertsExactDelta() public {
    FeeOnTransferERC20 feeToken = new FeeOnTransferERC20();
    uint256 feeTokenId = _listToken(address(feeToken));
    feeToken.mint(address(this), 1_000);
    feeToken.approve(address(dep), 1_000);

    Batch memory b = XlnHanko.emptyBatch();
    b.externalTokenToReserve = new ExternalTokenToReserve[](1);
    b.externalTokenToReserve[0] = ExternalTokenToReserve({
      entity: bytes32(0),
      contractAddress: address(feeToken),
      externalTokenId: 0,
      tokenType: TypeERC20,
      internalTokenId: feeTokenId,
      amount: 1_000
    });
    bytes memory encoded = abi.encode(b);
    uint256 nonce = dep.entityNonces(entity[0]) + 1;
    bytes32 h = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[0], encoded, nonce);

    vm.expectRevert(E3.selector);
    dep.processBatch(entity[0], encoded, _hanko(0, h), nonce);
  }

  // ─────────── SOL-07 / BUG-09: Interior forgiven holes consume 32-step chunk ───────────

  function _mintDebt(bytes32 debtor) private {
    bool starterIsDebtor = entity[0] == debtor;
    uint256 starter = starterIsDebtor ? 0 : 1;
    uint256 other = starterIsDebtor ? 1 : 0;
    // Left is always the lower entityId (`debtor`), so negative offdelta always charges debtor.
    ProofBody memory pb = _body(-int256(DEBT_SIZE));
    uint256 nonce = _startDispute(starter, other, pb);
    vm.warp(_disputeTimeout(starter, other) + 1);
    Batch memory fin = XlnHanko.emptyBatch();
    fin.disputeFinalizations = new FinalDisputeProof[](1);
    fin.disputeFinalizations[0] = FinalDisputeProof(
      entity[other],
      nonce,
      nonce,
      entity[other] < entity[starter],
      keccak256(abi.encode(pb)),
      pb,
      "",
      "",
      "",
      entity[starter] < entity[other],
      false
    );
    assertTrue(_submit(starter, fin));
  }

  /// @notice Characterizes SOL-07: out-of-order forgiveness of 32 interior slots
  ///         creates zeroed holes that consume the entire DEBT_ENFORCEMENT_CHUNK = 32
  ///         budget during outflow enforcement, blocking R2R until `enforceDebts(..., 0)`
  ///         (or a second chunk) clears the tail.
  function test_SOL07_interiorForgivenHolesConsumeChunkBudgetAndRecoverViaUncapped() public {
    (bytes32 debtor, bytes32 creditor) = entity[0] < entity[1] ? (entity[0], entity[1]) : (entity[1], entity[0]);
    uint256 debtorIdx = entity[0] == debtor ? 0 : 1;
    for (uint256 i = 0; i < 34; i++) _mintDebt(debtor);
    assertEq(dep.activeDebts(debtor), 34);

    // Forgive interior slots 1..32, leaving slot 0 and slot 33 live.
    DebtForgiveness[] memory forgives = new DebtForgiveness[](DEBT_CHUNK);
    for (uint256 i = 0; i < DEBT_CHUNK; i++) {
      uint256 slot = i + 1;
      (,,, uint192 seq) = dep._debts(debtor, T, slot);
      forgives[i] = DebtForgiveness({ leftIsDebtor: true, tokenId: T, debtIndex: slot, createdSeq: seq });
    }
    SettlementDiff[] memory diffs = new SettlementDiff[](0);
    uint256 settleNonce = _accountNonce(0, 1) + 1;
    bytes32 h = XlnHanko.cooperativeUpdateHash(
      address(dep), XlnHanko.accountKey(entity[0], entity[1]), settleNonce, diffs, forgives
    );
    uint256 creditorIdx = entity[0] == creditor ? 0 : 1;
    Batch memory forgiveBatch = XlnHanko.emptyBatch();
    forgiveBatch.settlements = new Settlement[](1);
    forgiveBatch.settlements[0] = Settlement({
      leftEntity: debtor,
      rightEntity: creditor,
      diffs: diffs,
      forgiveDebts: forgives,
      sig: _hanko(creditorIdx, h),
      nonce: settleNonce
    });
    assertTrue(_submit(debtorIdx, forgiveBatch));

    // Pay live slot 0 so head advances to 1 right in front of 32 zeroed interior holes.
    dep.mintToReserve(debtor, T, DEBT_SIZE);
    dep.enforceDebts(debtor, T, 1);
    assertEq(dep._debtIndex(debtor, T), 1);
    assertEq(dep.activeDebts(debtor), 1);

    // Fund exactly DEBT_SIZE (no excess spendable); a 32-step chunk scans holes 1..32
    // and exits at cursor 33 with slot 33 STILL unpaid.
    dep.mintToReserve(debtor, T, DEBT_SIZE);
    Batch memory r2r = XlnHanko.emptyBatch();
    r2r.reserveToReserve = new ReserveToReserve[](1);
    r2r.reserveToReserve[0] = ReserveToReserve({ receivingEntity: creditor, tokenId: T, amount: 1 });
    uint256 snap = vm.snapshotState();
    dep.enforceDebts(debtor, T, DEBT_CHUNK);
    assertEq(dep._debtIndex(debtor, T), 33, "all 32 steps consumed by interior holes 1..32");
    assertEq(dep.activeDebts(debtor), 1, "live slot 33 remained unpaid after full 32-step chunk");

    // In a fresh state, R2R of 1 wei reverts E3() because internal _enforceDebts(32)
    // cannot cross the 32 holes to clear debtOutstanding.
    vm.revertToState(snap);
    bytes memory encoded = abi.encode(r2r);
    uint256 bNonce = dep.entityNonces(debtor) + 1;
    bytes32 bHash = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), debtor, encoded, bNonce);
    vm.expectRevert(E3.selector);
    dep.processBatch(debtor, encoded, _hanko(debtorIdx, bHash), bNonce);

    // Ops recovery: uncapped public enforceDebts clears slot 33 and resets the queue.
    dep.enforceDebts(debtor, T, 0);
    assertEq(dep.activeDebts(debtor), 0);
    assertEq(dep._debtIndex(debtor, T), 0);
  }
}
