// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {console} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {XlnFixture, XlnHanko} from "../helpers/XlnFixture.sol";
import {ERC20Mock} from "../../../solidity/ERC20Mock.sol";
import "../../../solidity/EntityTypes.sol";
import "../../../solidity/HankoVerifier.sol";
import "../../../solidity/Types.sol";

/// @notice Measurement points for the gas model published in stack-interface.json.
/// @dev Run with `forge test --isolate --match-contract StackGasModelTest`: under
///      isolation every top-level call is its own transaction, so
///      `vm.lastCallGas().gasTotalUsed` is the receipt gas (21,000 base, calldata,
///      cold access and refunds included). Each point is logged as
///      `GAS|<model>|<param>=<n>,...|<gas>`; the generator fits base + sum(per-item)
///      over all points. Without isolation the logged numbers are call-frame gas
///      and must not be published.
contract StackGasModelTest is XlnFixture {
  uint256 internal constant TOKENS = 32;
  uint256 internal constant FUNDS = 1e24;

  function setUp() public {
    _deployXln();
    for (uint256 t = 2; t <= TOKENS; t++) _listToken(address(new ERC20Mock("Mock", "MCK", 18, 1e30)));
    for (uint256 t = 1; t <= TOKENS; t++) dep.mintToReserve(entity[0], t, FUNDS);
    // Baseline sender: its batch nonce slot is already non-zero.
    _send(pk[0], entity[0], _r2r(_fresh("warm", 0, 0), 1));
  }

  // ── actors ──

  /// @dev Every counterparty sorts above entity[0], so the measured sender is the
  ///      left side of each account: the side that also stores the ondelta offset.
  function _key(string memory tag, uint256 i) private view returns (uint256 key) {
    for (uint256 salt = 0; ; salt++) {
      key = uint256(keccak256(abi.encodePacked("xln.gas", tag, i, salt)));
      if (_entityOf(key) > entity[0]) return key;
    }
  }

  function _entityOf(uint256 key) private pure returns (bytes32) {
    return XlnHanko.lazyEntityId(vm.addr(key));
  }

  function _fresh(string memory tag, uint256 i, uint256 j) private view returns (bytes32 id) {
    for (uint256 salt = 0; ; salt++) {
      id = keccak256(abi.encodePacked("xln.gas.entity", tag, i, j, salt));
      if (id > entity[0]) return id;
    }
  }

  function _sign(uint256 key, bytes32 entityId, bytes32 hash) private pure returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, hash);
    return XlnHanko.encodeSingleSignerHanko(entityId, v, r, s);
  }

  // ── submission and measurement ──

  function _send(uint256 key, bytes32 entityId, Batch memory batch) private returns (uint256 gasUsed) {
    bytes memory encoded = abi.encode(batch);
    uint256 nonce = dep.entityNonces(entityId) + 1;
    bytes32 hash = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entityId, encoded, nonce);
    bytes memory hanko = _sign(key, entityId, hash);
    dep.processBatch(entityId, encoded, hanko, nonce);
    gasUsed = vm.lastCallGas().gasTotalUsed;
  }

  function _point(string memory params, uint256 gasUsed) private pure {
    console.log(string.concat("GAS|Depository.processBatch|", params, "|", vm.toString(gasUsed)));
  }

  function _measure(string memory params, Batch memory batch) private {
    _point(string.concat("signers=1,", params), _send(pk[0], entity[0], batch));
  }

  function _p(string memory name, uint256 n) private pure returns (string memory) {
    return string.concat(name, "=", vm.toString(n));
  }

  // ── batch builders ──

  function _r2r(bytes32 to, uint256 amount) private pure returns (Batch memory b) {
    b = XlnHanko.emptyBatch();
    b.reserveToReserve = new ReserveToReserve[](1);
    b.reserveToReserve[0] = ReserveToReserve({ receivingEntity: to, tokenId: 1, amount: amount });
  }

  function _transfers(string memory tag, uint256 series, uint256 n) private view returns (ReserveToReserve[] memory out) {
    out = new ReserveToReserve[](n);
    for (uint256 i = 0; i < n; i++) {
      out[i] = ReserveToReserve({ receivingEntity: _fresh(tag, series, i), tokenId: 1, amount: 1 });
    }
  }

  function _pairs(string memory tag, uint256 series, uint256 n) private view returns (EntityAmount[] memory out) {
    out = new EntityAmount[](n);
    for (uint256 i = 0; i < n; i++) out[i] = EntityAmount({ entity: _fresh(tag, series, i), amount: 1 });
  }

  function _r2c(EntityAmount[] memory pairs) private view returns (ReserveToCollateral memory) {
    return ReserveToCollateral({ tokenId: 1, receivingEntity: entity[0], pairs: pairs });
  }

  /// @dev Moves `amount` of each of tokens 1..tokens between entity[0]'s reserve and
  ///      its collateral with `other`; negative `toCollateral` withdraws.
  function _diffs(bytes32 other, uint256 tokens, bool toCollateral) private view returns (SettlementDiff[] memory diffs) {
    bool isLeft = entity[0] < other;
    diffs = new SettlementDiff[](tokens);
    for (uint256 t = 0; t < tokens; t++) {
      diffs[t] = SettlementDiff({
        tokenId: t + 1,
        leftDiff: SignedAmount(isLeft && toCollateral, isLeft ? 1 : 0),
        rightDiff: SignedAmount(!isLeft && toCollateral, isLeft ? 0 : 1),
        collateralDiff: SignedAmount(!toCollateral, 1),
        ondeltaDiff: SignedAmount(isLeft && !toCollateral, isLeft ? 1 : 0)
      });
    }
  }

  function _accountNonce(bytes32 other) private view returns (uint256 n) {
    (n, , , , , , , , , , , , , , ) = dep._accounts(XlnHanko.accountKey(entity[0], other));
  }

  function _settlement(uint256 cpKey, uint256 tokens, bool toCollateral) private view returns (Settlement memory) {
    bytes32 other = _entityOf(cpKey);
    SettlementDiff[] memory diffs = _diffs(other, tokens, toCollateral);
    uint256 nonce = _accountNonce(other) + 1;
    bytes32 hash = XlnHanko.cooperativeUpdateHash(
      address(dep), XlnHanko.accountKey(entity[0], other), nonce, diffs, new DebtForgiveness[](0)
    );
    (bytes32 left, bytes32 right) = entity[0] < other ? (entity[0], other) : (other, entity[0]);
    return Settlement({
      leftEntity: left, rightEntity: right, diffs: diffs,
      forgiveDebts: new DebtForgiveness[](0), sig: _sign(cpKey, other, hash), nonce: nonce
    });
  }

  function _settlements(string memory tag, uint256 n, uint256 tokens, bool toCollateral) private view returns (Settlement[] memory out) {
    out = new Settlement[](n);
    for (uint256 i = 0; i < n; i++) out[i] = _settlement(_key(tag, i), tokens, toCollateral);
  }

  function _c2r(uint256 cpKey) private view returns (CollateralToReserve memory) {
    bytes32 other = _entityOf(cpKey);
    uint256 nonce = _accountNonce(other) + 1;
    bytes32 hash = XlnHanko.cooperativeUpdateHash(
      address(dep), XlnHanko.accountKey(entity[0], other), nonce, _diffs(other, 1, false), new DebtForgiveness[](0)
    );
    return CollateralToReserve({ counterparty: other, tokenId: 1, amount: 1, nonce: nonce, sig: _sign(cpKey, other, hash) });
  }

  function _proofBody(uint256 tokens) private pure returns (ProofBody memory body) {
    body.watchSeed = keccak256("xln.gas.seed");
    body.leftResponseSeconds = LEFT_RESPONSE_SECONDS;
    body.rightResponseSeconds = RIGHT_RESPONSE_SECONDS;
    body.offdeltas = new Int512[](tokens);
    body.tokenIds = new uint256[](tokens);
    for (uint256 t = 0; t < tokens; t++) body.tokenIds[t] = t + 1;
    body.transformers = new TransformerClause[](0);
  }

  function _disputeStart(uint256 cpKey, uint256 tokens) private view returns (InitialDisputeProof memory) {
    bytes32 other = _entityOf(cpKey);
    ProofBody memory body = _proofBody(tokens);
    bytes32 bodyHash = keccak256(abi.encode(body));
    bool proposerIsLeft = other < entity[0];
    bytes memory sig = _sign(cpKey, other, XlnHanko.disputeProofHash(
      address(dep), XlnHanko.accountKey(entity[0], other), 1, proposerIsLeft, bodyHash, body.watchSeed
    ));
    return InitialDisputeProof(other, 1, proposerIsLeft, bodyHash, body, body.watchSeed, sig, "", "", bytes32(0));
  }

  /// @dev Collateral of 1 unit in each of tokens 1..tokens between entity[0] and `other`.
  function _fundCollateral(bytes32 other, uint256 tokens) private {
    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToCollateral = new ReserveToCollateral[](tokens);
    for (uint256 t = 0; t < tokens; t++) {
      EntityAmount[] memory pairs = new EntityAmount[](1);
      pairs[0] = EntityAmount({ entity: other, amount: 1 });
      b.reserveToCollateral[t] = ReserveToCollateral({ tokenId: t + 1, receivingEntity: entity[0], pairs: pairs });
    }
    _send(pk[0], entity[0], b);
  }

  // ── series: one dimension per loop, every other count zero ──

  /// @dev The shared base: Hanko check, nonce write and batch event with no operation.
  function test_model_emptyBatch() public {
    _point("signers=1", _send(pk[0], entity[0], XlnHanko.emptyBatch()));
  }

  function test_model_reserveToReserve() public {
    for (uint256 n = 1; n <= 32; n *= 2) {
      Batch memory b = XlnHanko.emptyBatch();
      b.reserveToReserve = _transfers("r2r-new", n, n);
      _measure(_p("r2rNew", n), b);
      // The same recipients now hold a balance: the second pass prices an existing slot.
      b.reserveToReserve = _transfers("r2r-new", n, n);
      _measure(_p("r2rExisting", n), b);
    }
  }

  function test_model_reserveToCollateral() public {
    for (uint256 n = 1; n <= 64; n *= 4) {
      Batch memory b = XlnHanko.emptyBatch();
      b.reserveToCollateral = new ReserveToCollateral[](1);
      b.reserveToCollateral[0] = _r2c(_pairs("r2c", n, n));
      _measure(string.concat("r2cEntries=1,", _p("r2cNewPairs", n)), b);
      _measure(string.concat("r2cEntries=1,", _p("r2cExistingPairs", n)), b);
    }
    for (uint256 n = 2; n <= 8; n *= 2) {
      Batch memory b = XlnHanko.emptyBatch();
      b.reserveToCollateral = new ReserveToCollateral[](n);
      for (uint256 i = 0; i < n; i++) b.reserveToCollateral[i] = _r2c(_pairs("r2c-entry", n * 100 + i, 1));
      _measure(string.concat(_p("r2cEntries", n), ",", _p("r2cNewPairs", n)), b);
    }
  }

  function test_model_collateralToReserve() public {
    for (uint256 n = 1; n <= 8; n *= 2) {
      Batch memory b = XlnHanko.emptyBatch();
      b.collateralToReserve = new CollateralToReserve[](n);
      for (uint256 i = 0; i < n; i++) {
        uint256 cpKey = _key("c2r", n * 100 + i);
        _fundCollateral(_entityOf(cpKey), 1);
        b.collateralToReserve[i] = _c2r(cpKey);
      }
      _measure(_p("c2r", n), b);
    }
  }

  function test_model_settlements() public {
    for (uint256 n = 1; n <= 8; n *= 2) {
      Batch memory b = XlnHanko.emptyBatch();
      b.settlements = _settlements(string.concat("settle-count", vm.toString(n)), n, 1, true);
      _measure(string.concat(_p("settlements", n), ",", _p("settlementNewDiffs", n)), b);
      b.settlements = _settlements(string.concat("settle-count", vm.toString(n)), n, 1, true);
      _measure(string.concat(_p("settlements", n), ",", _p("settlementExistingDiffs", n)), b);
    }
    for (uint256 tokens = 2; tokens <= TOKENS; tokens *= 2) {
      string memory tag = string.concat("settle-diffs", vm.toString(tokens));
      Batch memory b = XlnHanko.emptyBatch();
      b.settlements = _settlements(tag, 1, tokens, true);
      _measure(string.concat("settlements=1,", _p("settlementNewDiffs", tokens)), b);
      b.settlements = _settlements(tag, 1, tokens, true);
      _measure(string.concat("settlements=1,", _p("settlementExistingDiffs", tokens)), b);
    }
  }

  function test_model_externalTokens() public {
    erc20.mint(address(this), 1_000);
    erc20.approve(address(dep), 1_000);
    // n == 0 is an unmeasured first deposit: a live Depository already holds the token.
    for (uint256 n = 0; n <= 4; n = n == 0 ? 1 : n * 2) {
      Batch memory b = XlnHanko.emptyBatch();
      b.externalTokenToReserve = new ExternalTokenToReserve[](n == 0 ? 1 : n);
      for (uint256 i = 0; i < b.externalTokenToReserve.length; i++) {
        b.externalTokenToReserve[i] = ExternalTokenToReserve({
          entity: entity[0], contractAddress: address(erc20), externalTokenId: 0, tokenType: 0, internalTokenId: 1, amount: 1
        });
      }
      if (n == 0) _send(pk[0], entity[0], b);
      else _measure(_p("deposits", n), b);
    }
    for (uint256 n = 1; n <= 4; n *= 2) {
      Batch memory b = XlnHanko.emptyBatch();
      b.reserveToExternalToken = new ReserveToExternalToken[](n);
      for (uint256 i = 0; i < n; i++) {
        // A recipient that holds none of the token yet: the dearer ERC20 balance write.
        b.reserveToExternalToken[i] = ReserveToExternalToken({
          receivingEntity: bytes32(uint256(uint160(vm.addr(_key("withdraw", n * 100 + i))))), tokenId: 1, amount: 1
        });
      }
      _measure(_p("withdrawals", n), b);
    }
  }

  function test_model_secretReveals() public {
    for (uint256 n = 1; n <= 32; n *= 2) {
      Batch memory b = XlnHanko.emptyBatch();
      b.revealSecrets = new SecretReveal[](n);
      for (uint256 i = 0; i < n; i++) {
        b.revealSecrets[i] = SecretReveal({ transformer: address(clauseEvaluator), secret: _fresh("secret", n, i) });
      }
      _measure(_p("secretReveals", n), b);
    }
  }

  function test_model_disputeStarts() public {
    for (uint256 n = 1; n <= 8; n *= 2) {
      Batch memory b = XlnHanko.emptyBatch();
      b.disputeStarts = new InitialDisputeProof[](n);
      for (uint256 i = 0; i < n; i++) b.disputeStarts[i] = _disputeStart(_key("start-count", n * 100 + i), 1);
      _measure(string.concat(_p("disputeStarts", n), ",", _p("disputeStartTokens", n)), b);
    }
    for (uint256 tokens = 4; tokens <= TOKENS; tokens *= 2) {
      Batch memory b = XlnHanko.emptyBatch();
      b.disputeStarts = new InitialDisputeProof[](1);
      b.disputeStarts[0] = _disputeStart(_key("start-tokens", tokens), tokens);
      _measure(string.concat("disputeStarts=1,", _p("disputeStartTokens", tokens)), b);
    }
  }

  /// @dev Timeout finalization of an account holding 1 unit of collateral per token.
  ///      The counterparty finalizes; its batch nonce slot is warmed first.
  function test_model_disputeFinalization() public {
    for (uint256 tokens = 1; tokens <= TOKENS; tokens *= 2) {
      uint256 cpKey = _key("finalize", tokens);
      bytes32 other = _entityOf(cpKey);
      _fundCollateral(other, tokens);
      dep.mintToReserve(other, 1, 2);
      _send(cpKey, other, _r2r(entity[0], 1));
      Batch memory start = XlnHanko.emptyBatch();
      start.disputeStarts = new InitialDisputeProof[](1);
      start.disputeStarts[0] = _disputeStart(cpKey, tokens);
      _send(pk[0], entity[0], start);
      vm.warp(block.timestamp + DISPUTE_WINDOW_SECONDS);

      ProofBody memory body = _proofBody(tokens);
      Batch memory b = XlnHanko.emptyBatch();
      b.disputeFinalizations = new FinalDisputeProof[](1);
      b.disputeFinalizations[0] = FinalDisputeProof(
        entity[0], 1, 1, other < entity[0], keccak256(abi.encode(body)), body, "", "", "", entity[0] < other, false
      );
      _point(
        string.concat("signers=1,disputeFinalizations=1,", _p("disputeFinalizationTokens", tokens)),
        _send(cpKey, other, b)
      );
    }
  }

  // ── Hanko size and first-ever batch ──

  function _boardHanko(uint256 signers, bytes32 hash) private view returns (bytes32 entityId, bytes memory hanko) {
    bytes32[] memory members = new bytes32[](signers);
    uint16[] memory powers = new uint16[](signers);
    uint256[] memory indexes = new uint256[](signers);
    uint256[] memory weights = new uint256[](signers);
    bytes memory rs;
    bytes memory recovery = new bytes((signers + 7) / 8);
    for (uint256 i = 0; i < signers; i++) {
      uint256 key = _key(string.concat("board", vm.toString(signers)), i);
      members[i] = bytes32(uint256(uint160(vm.addr(key))));
      powers[i] = 1;
      indexes[i] = i;
      weights[i] = 1;
      if (hash != bytes32(0)) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, hash);
        rs = bytes.concat(rs, r, s);
        if (v == 28) recovery[i / 8] = bytes1(uint8(recovery[i / 8]) | uint8(1 << (i % 8)));
      }
    }
    entityId = keccak256(abi.encode(Board(uint16(signers), members, powers, 0, 0, 0)));
    HankoVerifier.HankoClaim[] memory claims = new HankoVerifier.HankoClaim[](1);
    claims[0] = HankoVerifier.HankoClaim(entityId, indexes, weights, signers, 0, 0, 0);
    hanko = abi.encode(HankoVerifier.HankoBytes(new bytes32[](0), bytes.concat(rs, recovery), claims, new bytes[](0)));
  }

  function _sendBoard(uint256 signers, Batch memory batch) private returns (uint256) {
    (bytes32 entityId,) = _boardHanko(signers, bytes32(0));
    bytes memory encoded = abi.encode(batch);
    uint256 nonce = dep.entityNonces(entityId) + 1;
    (, bytes memory hanko) = _boardHanko(
      signers, XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entityId, encoded, nonce)
    );
    dep.processBatch(entityId, encoded, hanko, nonce);
    return vm.lastCallGas().gasTotalUsed;
  }

  function test_model_hankoSigners() public {
    bytes32 recipient = _fresh("board-recipient", 0, 0);
    _send(pk[0], entity[0], _r2r(recipient, 1));
    for (uint256 signers = 2; signers <= 16; signers *= 2) {
      (bytes32 entityId,) = _boardHanko(signers, bytes32(0));
      dep.mintToReserve(entityId, 1, 10);
      uint256 first = _sendBoard(signers, _r2r(recipient, 1));
      _point(string.concat(_p("signers", signers), ",r2rExisting=1,firstBatch=1"), first);
      _point(string.concat(_p("signers", signers), ",r2rExisting=1"), _sendBoard(signers, _r2r(recipient, 1)));
    }
  }

  // ── mixed batches: checked against the fit, never used to fit ──

  function test_validation_mixedBatches() public {
    erc20.mint(address(this), 10);
    erc20.approve(address(dep), 10);
    Batch memory warm = XlnHanko.emptyBatch();
    warm.externalTokenToReserve = new ExternalTokenToReserve[](1);
    warm.externalTokenToReserve[0] = ExternalTokenToReserve(entity[0], address(erc20), 0, 0, 1, 1);
    _send(pk[0], entity[0], warm);
    Batch memory a = XlnHanko.emptyBatch();
    a.reserveToReserve = _transfers("mixed-a", 0, 3);
    a.reserveToCollateral = new ReserveToCollateral[](1);
    a.reserveToCollateral[0] = _r2c(_pairs("mixed-a-r2c", 0, 2));
    a.revealSecrets = new SecretReveal[](2);
    a.revealSecrets[0] = SecretReveal(address(clauseEvaluator), _fresh("mixed-secret", 0, 0));
    a.revealSecrets[1] = SecretReveal(address(clauseEvaluator), _fresh("mixed-secret", 0, 1));
    a.externalTokenToReserve = new ExternalTokenToReserve[](1);
    a.externalTokenToReserve[0] = ExternalTokenToReserve(entity[0], address(erc20), 0, 0, 1, 1);
    _measure("validation=1,r2rNew=3,r2cEntries=1,r2cNewPairs=2,secretReveals=2,deposits=1", a);

    uint256 cpKey = _key("mixed-c2r", 0);
    _fundCollateral(_entityOf(cpKey), 1);
    Batch memory b = XlnHanko.emptyBatch();
    b.settlements = _settlements("mixed-settle", 2, 4, true);
    b.collateralToReserve = new CollateralToReserve[](1);
    b.collateralToReserve[0] = _c2r(cpKey);
    b.reserveToExternalToken = new ReserveToExternalToken[](1);
    b.reserveToExternalToken[0] = ReserveToExternalToken(bytes32(uint256(uint160(vm.addr(_key("mixed-out", 0))))), 1, 1);
    b.disputeStarts = new InitialDisputeProof[](1);
    b.disputeStarts[0] = _disputeStart(_key("mixed-start", 0), 8);
    _measure(
      "validation=1,settlements=2,settlementNewDiffs=8,c2r=1,withdrawals=1,disputeStarts=1,disputeStartTokens=8", b
    );

    Batch memory c = XlnHanko.emptyBatch();
    c.reserveToReserve = _transfers("mixed-a", 0, 3);
    c.reserveToCollateral = new ReserveToCollateral[](2);
    c.reserveToCollateral[0] = _r2c(_pairs("mixed-a-r2c", 0, 2));
    c.reserveToCollateral[1] = _r2c(_pairs("mixed-c-r2c", 0, 5));
    c.settlements = _settlements("mixed-settle", 2, 4, true);
    _measure(
      "validation=1,r2rExisting=3,r2cEntries=2,r2cExistingPairs=2,r2cNewPairs=5,settlements=2,settlementExistingDiffs=8", c
    );
  }
}
