import java.time.Duration;
import java.util.Optional;
import java.util.function.Predicate;
import java.util.function.Supplier;
import org.hyperledger.besu.consensus.common.bft.BftHelpers;
import org.hyperledger.besu.consensus.qbft.QbftBlockHeaderValidationRulesetFactory;
import org.hyperledger.besu.datatypes.BlobGas;
import org.hyperledger.besu.datatypes.Wei;
import org.hyperledger.besu.ethereum.core.BlockHeader;
import org.hyperledger.besu.ethereum.core.BlockHeaderBuilder;
import org.hyperledger.besu.ethereum.mainnet.BlockHeaderValidator;
import org.hyperledger.besu.ethereum.mainnet.HeaderValidationMode;
import org.hyperledger.besu.ethereum.mainnet.feemarket.BaseFeeMarket;
import org.hyperledger.besu.ethereum.mainnet.feemarket.FeeMarket;

/** Exercise the detached QBFT header validator used during import. */
class CheckHeaders {
  static final long LIMIT = 10_000_000L;
  static final Wei FEE = Wei.of(1_000_000_000L);

  static BlockHeaderValidator rules(BaseFeeMarket market) {
    return QbftBlockHeaderValidationRulesetFactory.blockHeaderValidator(
        Duration.ofSeconds(30), false, Optional.of(market)).build();
  }

  static void require(boolean ok, String name) {
    if (!ok) throw new AssertionError("XLNC " + name);
  }

  public static void main(String[] args) {
    var rules = rules(FeeMarket.cancunDefault(0, Optional.of(FEE)));
    // The parent used exactly the 5,000,000 target, so the child keeps its base fee.
    BlockHeader parent = BlockHeaderBuilder.createDefault().number(1).gasLimit(LIMIT)
        .gasUsed(LIMIT / 2).baseFee(FEE).buildBlockHeader();
    Supplier<BlockHeaderBuilder> child = () -> BlockHeaderBuilder.createDefault()
        .parentHash(parent.getHash()).number(2).timestamp(30).mixHash(BftHelpers.EXPECTED_MIX_HASH)
        .gasLimit(LIMIT).baseFee(FEE);
    Predicate<BlockHeaderBuilder> accepts = b ->
        rules.validateHeader(b.buildBlockHeader(), parent, null, HeaderValidationMode.DETACHED_ONLY);

    require(accepts.test(child.get()), "valid header");
    require(accepts.test(child.get().gasUsed(LIMIT)), "full block");
    require(!accepts.test(child.get().gasUsed(LIMIT + 1)), "overfull block");
    require(!accepts.test(child.get().blobGasUsed(131072L)), "blob gas");
    require(!accepts.test(child.get().excessBlobGas(BlobGas.of(131072L))), "excess blob gas");
    // 9,765 is the largest step stock Besu lets a proposer take from 10,000,000; 10,500,000 is the 5% raise.
    for (long limit : new long[] {LIMIT - 1, LIMIT + 1, LIMIT - 9_765, LIMIT + 9_765, 10_500_000L, 6_000_000L})
      require(!accepts.test(child.get().gasLimit(limit)), "gas limit " + limit);
    for (long fee : new long[] {999_999_999L, 1_000_000_001L, 875_000_000L, 1_125_000_000L, 0L})
      require(!accepts.test(child.get().baseFee(Wei.of(fee))), "base fee at target " + fee);

    // Full parent: +1/8. Empty parent: -1/8. Any other value is rejected.
    long[][] steps = {{LIMIT, 1_125_000_000L}, {0L, 875_000_000L}, {7_500_000L, 1_062_500_000L}};
    for (long[] step : steps) {
      BlockHeader used = BlockHeaderBuilder.createDefault().number(1).gasLimit(LIMIT)
          .gasUsed(step[0]).baseFee(FEE).buildBlockHeader();
      for (long fee : new long[] {step[1], step[1] - 1, step[1] + 1, FEE.toLong()}) {
        var header = child.get().parentHash(used.getHash()).baseFee(Wei.of(fee)).buildBlockHeader();
        boolean ok = rules.validateHeader(header, used, null, HeaderValidationMode.DETACHED_ONLY);
        require(ok == (fee == step[1]), "base fee after " + step[0] + " gas: " + fee);
      }
    }

    // The same genesis hash with a pinned or zero fee market must not start.
    for (BaseFeeMarket pinned : new BaseFeeMarket[] {FeeMarket.fixedBaseFee(0, FEE), FeeMarket.zeroBaseFee(0)}) {
      try {
        rules(pinned);
      } catch (IllegalArgumentException expected) {
        continue;
      }
      throw new AssertionError("XLNC pinned fee market accepted");
    }
  }
}
