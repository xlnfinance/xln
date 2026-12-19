package org.hyperledger.besu.consensus.qbft;

import org.hyperledger.besu.consensus.common.bft.BftContext;
import org.hyperledger.besu.consensus.qbft.validator.ForkingValidatorProvider;
import org.hyperledger.besu.ethereum.ProtocolContext;
import org.hyperledger.besu.ethereum.core.BlockHeader;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/** Shared by QBFT proposal construction and attached header validation. */
public final class XlncGasLimit {
  private static final Logger LOG = LoggerFactory.getLogger(XlncGasLimit.class);
  public static final long INITIAL = 10_000_000L;
  private static final long PERIOD = 525_600L;

  private XlncGasLimit() {}

  public static boolean withinBounds(
      final BlockHeader parent, final long child, final long limit, final boolean contract) {
    final long previous = parent.getGasLimit();
    if (child <= 0 || parent.getNumber() != child - 1 || previous < INITIAL
        || previous % 2 != 0 || limit < previous || limit % 2 != 0) {
      return false;
    }
    if (!contract) return limit == INITIAL;
    if (child <= PERIOD && previous != INITIAL) return false;
    return limit == previous || (child % PERIOD == 0 && limit - previous <= previous / 20);
  }

  public static long expected(final BlockHeader parent, final ProtocolContext context) {
    final var provider = context.getConsensusContext(BftContext.class).getValidatorProvider();
    return ((ForkingValidatorProvider) provider).gasLimitForChild(parent);
  }

  static boolean validate(
      final BlockHeader header, final BlockHeader parent, final ProtocolContext context) {
    try {
      return header.getNumber() > 0 && parent.getNumber() == header.getNumber() - 1
          && header.getParentHash().equals(parent.getHash())
          && header.getGasLimit() == expected(parent, context);
    } catch (final RuntimeException failure) {
      LOG.warn("Cannot determine XLNC gas limit at block {}", header.getNumber(), failure);
      return false;
    }
  }
}
