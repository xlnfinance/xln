package org.hyperledger.besu.consensus.qbft.blockcreation;

import org.hyperledger.besu.consensus.common.bft.BftProtocolSchedule;
import org.hyperledger.besu.consensus.qbft.XlncGasLimit;
import org.hyperledger.besu.ethereum.GasLimitCalculator;
import org.hyperledger.besu.ethereum.ProtocolContext;
import org.hyperledger.besu.ethereum.core.BlockHeader;
import org.hyperledger.besu.ethereum.mainnet.ProtocolSpec;

/**
 * Supply a per-parent spec to BlockHeaderBuilder.createPending, before transaction selection
 * and EVM execution. Keep the shared schedule, fee market and mining settings untouched.
 */
final class XlncProposalSchedule extends BftProtocolSchedule {
  private final ProtocolContext context;

  XlncProposalSchedule(final BftProtocolSchedule schedule, final ProtocolContext context) {
    super(schedule);
    this.context = context;
  }

  @Override
  public ProtocolSpec getForNextBlockHeader(
      final org.hyperledger.besu.plugin.data.BlockHeader parent, final long timestamp) {
    final ProtocolSpec spec = super.getForNextBlockHeader(parent, timestamp);
    final long limit = XlncGasLimit.expected((BlockHeader) parent, context);
    return withLimit(spec, limit);
  }

  static ProtocolSpec withLimit(final ProtocolSpec spec, final long limit) {
    final var calculator = new ProposalGasLimit(spec.getGasLimitCalculator(), limit);
    // Besu 25.9.0 has no ProtocolSpec copy builder. Reuse every other component unchanged.
    return new ProtocolSpec(
        spec.getHardforkId(), spec.getEvm(), spec.getTransactionValidatorFactory(),
        spec.getTransactionProcessor(), spec.getBlockHeaderValidator(), spec.getOmmerHeaderValidator(),
        spec.getBlockBodyValidator(), spec.getBlockProcessor(), spec.getBlockImporter(),
        spec.getBlockValidator(), spec.getBlockHeaderFunctions(), spec.getTransactionReceiptFactory(),
        spec.getDifficultyCalculator(), spec.getBlockReward(), spec.getMiningBeneficiaryCalculator(),
        spec.getPrecompileContractRegistry(), spec.isSkipZeroBlockRewards(), spec.getGasCalculator(),
        calculator, spec.getFeeMarket(), spec.getPoWHasher(), spec.getWithdrawalsValidator(),
        spec.getWithdrawalsProcessor(), spec.getRequestsValidator(), spec.getRequestProcessorCoordinator(),
        spec.getPreExecutionProcessor(), spec.isPoS(), spec.isReplayProtectionSupported(),
        spec.getTransactionPoolPreProcessor(), spec.getBlockAccessListFactory());
  }

  private record ProposalGasLimit(GasLimitCalculator delegate, long limit)
      implements GasLimitCalculator {
    @Override
    public long nextGasLimit(final long previous, final long target, final long height) {
      return limit;
    }

    @Override
    public long currentBlobGasLimit() {
      return delegate.currentBlobGasLimit();
    }

    @Override
    public long getTargetBlobGasPerBlock() {
      return delegate.getTargetBlobGasPerBlock();
    }

    @Override
    public long computeExcessBlobGas(final long excess, final long used, final long fee) {
      return delegate.computeExcessBlobGas(excess, used, fee);
    }

    @Override
    public long transactionGasLimitCap() {
      return delegate.transactionGasLimitCap();
    }

    @Override
    public long transactionBlobGasLimitCap() {
      return delegate.transactionBlobGasLimitCap();
    }
  }
}
