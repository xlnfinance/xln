package org.hyperledger.besu.consensus.qbft.blockcreation;

import java.util.Optional;
import org.hyperledger.besu.config.GenesisConfig;
import org.hyperledger.besu.consensus.common.bft.BftHelpers;
import org.hyperledger.besu.consensus.qbft.QbftExtraDataCodec;
import org.hyperledger.besu.consensus.qbft.QbftForksSchedulesFactory;
import org.hyperledger.besu.consensus.qbft.QbftProtocolScheduleBuilder;
import org.hyperledger.besu.consensus.qbft.XlncGasLimit;
import org.hyperledger.besu.datatypes.Wei;
import org.hyperledger.besu.ethereum.chain.BadBlockManager;
import org.hyperledger.besu.ethereum.core.BlockHeader;
import org.hyperledger.besu.ethereum.core.BlockHeaderBuilder;
import org.hyperledger.besu.ethereum.core.MiningConfiguration;
import org.hyperledger.besu.ethereum.mainnet.HeaderValidationMode;
import org.hyperledger.besu.evm.internal.EvmConfiguration;
import org.hyperledger.besu.metrics.noop.NoOpMetricsSystem;

/** Direct arithmetic, detached header validation, and construction. No EVM result is simulated. */
final class CheckGasVotes {
  private static final long INITIAL = 10_000_000L;
  private static final long RAISED = 10_500_000L;
  private static final long HEIGHT = 525_600L;
  private static final Wei FEE = Wei.of(1_000_000_000L);

  private static void require(boolean ok, String name) {
    if (!ok) throw new AssertionError("XLNC " + name);
  }

  private static BlockHeader parent(long height, long gas) {
    return BlockHeaderBuilder.createDefault().number(height - 1).gasLimit(gas)
        .gasUsed(gas / 2).baseFee(FEE).buildBlockHeader();
  }

  public static void main(String[] args) {
    var before = parent(HEIGHT - 1, INITIAL);
    var at = parent(HEIGHT, INITIAL);
    var after = parent(HEIGHT + 1, RAISED);
    var next = parent(2 * HEIGHT, RAISED);
    require(!XlncGasLimit.withinBounds(at, HEIGHT, RAISED, false), "before contract");
    require(!XlncGasLimit.withinBounds(before, HEIGHT, RAISED, true), "wrong parent height");
    require(!XlncGasLimit.withinBounds(before, HEIGHT - 1, RAISED, true), "early");
    require(XlncGasLimit.withinBounds(at, HEIGHT, INITIAL, true), "no vote");
    require(XlncGasLimit.withinBounds(at, HEIGHT, INITIAL + 2, true), "smallest raise");
    require(XlncGasLimit.withinBounds(at, HEIGHT, RAISED, true), "5 percent");
    require(!XlncGasLimit.withinBounds(at, HEIGHT, RAISED - 1, true), "odd");
    require(!XlncGasLimit.withinBounds(at, HEIGHT, RAISED + 2, true), "over 5 percent");
    require(XlncGasLimit.withinBounds(after, HEIGHT + 1, RAISED, true), "retain");
    require(!XlncGasLimit.withinBounds(after, HEIGHT + 1, RAISED + 2, true), "late");
    require(!XlncGasLimit.withinBounds(next, 2 * HEIGHT, INITIAL, true), "decrease");
    require(XlncGasLimit.withinBounds(next, 2 * HEIGHT, 11_025_000L, true), "second raise");
    require(!XlncGasLimit.withinBounds(next, 2 * HEIGHT, 11_025_002L, true), "second excess");

    final var config = GenesisConfig.fromConfig("""
        {"config":{"chainId":391337,"londonBlock":0,"shanghaiTime":0,"cancunTime":0,
          "blobSchedule":{"cancun":{"target":0,"max":0,"baseFeeUpdateFraction":3338477}},
          "qbft":{"blockperiodseconds":30,"epochlength":30000,"requesttimeoutseconds":60},
          "transitions":{"qbft":[{"block":100,"validatorselectionmode":"contract",
            "validatorcontractaddress":"0x0000000000000000000000000000000000001234"}]}}
        }
        """).getConfigOptions();
    final var forks = QbftForksSchedulesFactory.create(config);
    require(!forks.getFork(99).getValue().isValidatorContractMode(), "pre-transition");
    require(forks.getFork(100).getValue().isValidatorContractMode(), "contract transition");
    final var mining = MiningConfiguration.newDefault().setTargetGasLimit(20_000_000L);
    final var schedule = QbftProtocolScheduleBuilder.create(config, forks, new QbftExtraDataCodec(),
        EvmConfiguration.DEFAULT, mining, new BadBlockManager(), false, false, new NoOpMetricsSystem());
    final var spec = schedule.getForNextBlockHeader(at, 30);
    require(schedule.getByBlockNumberOrTimestamp(99, 1_800_000_000L) != spec, "no early transition");
    require(schedule.getByBlockNumberOrTimestamp(100, 30) == spec, "transition by height");
    final var proposal = XlncProposalSchedule.withLimit(spec, RAISED);
    final var pending = BlockHeaderBuilder.createPending(
        proposal, at, mining, 30, Optional.empty(), Optional.empty()).buildProcessableBlockHeader();
    require(pending.getNumber() == HEIGHT && pending.getGasLimit() == RAISED, "proposal");
    require(pending.getBaseFee().orElseThrow().equals(FEE), "parent target base fee");
    require(spec.getGasLimitCalculator() != proposal.getGasLimitCalculator(), "isolated schedule");
    for (long gas : new long[] {INITIAL, RAISED, RAISED - 1, RAISED + 2}) {
      var child = BlockHeaderBuilder.createDefault().parentHash(at.getHash())
          .timestamp(30).number(HEIGHT).mixHash(BftHelpers.EXPECTED_MIX_HASH)
          .gasLimit(gas).baseFee(FEE).buildBlockHeader();
      boolean accepted = spec.getBlockHeaderValidator()
          .validateHeader(child, at, null, HeaderValidationMode.DETACHED_ONLY);
      require(accepted == (gas == INITIAL || gas == RAISED), "detached gas " + gas);
    }
    System.out.println("XLNC gas bounds and pending header passed at 525600.");
  }
}
