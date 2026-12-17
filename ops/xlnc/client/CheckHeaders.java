import java.time.Duration;
import java.util.Optional;
import org.hyperledger.besu.consensus.common.bft.BftHelpers;
import org.hyperledger.besu.consensus.qbft.QbftBlockHeaderValidationRulesetFactory;
import org.hyperledger.besu.datatypes.Wei;
import org.hyperledger.besu.ethereum.core.BlockHeaderBuilder;
import org.hyperledger.besu.ethereum.mainnet.HeaderValidationMode;

/** Exercise the same detached QBFT header validator used during import. */
class CheckHeaders {
  public static void main(String[] args) {
    var rules = QbftBlockHeaderValidationRulesetFactory
        .blockHeaderValidator(Duration.ofSeconds(12), false, Optional.of(
            org.hyperledger.besu.ethereum.mainnet.feemarket.FeeMarket.fixedBaseFee(0, Wei.of(1_000_000_000L)))).build();
    var parent = BlockHeaderBuilder.createDefault().gasLimit(6_000_000).buildBlockHeader();
    var withBlobs = BlockHeaderBuilder.createDefault().parentHash(parent.getHash())
        .number(1).timestamp(12).baseFee(Wei.of(1_000_000_000L)).gasLimit(6_000_000).mixHash(BftHelpers.EXPECTED_MIX_HASH)
        .blobGasUsed(131072L).buildBlockHeader();
    if (rules.validateHeader(withBlobs, parent, null, HeaderValidationMode.DETACHED_ONLY))
      throw new AssertionError("XLNC nonzero blob gas");
    var wrongFee = BlockHeaderBuilder.createDefault().parentHash(parent.getHash())
        .number(1).timestamp(12).gasLimit(6_000_000).mixHash(BftHelpers.EXPECTED_MIX_HASH)
        .baseFee(Wei.of(999_999_999L)).buildBlockHeader();
    if (rules.validateHeader(wrongFee, parent, null, HeaderValidationMode.DETACHED_ONLY))
      throw new AssertionError("XLNC wrong base fee");
    for (long limit : new long[]{5_999_999, 6_000_000, 6_000_001}) {
      var child = BlockHeaderBuilder.createDefault().parentHash(parent.getHash())
          .number(1).timestamp(12).baseFee(Wei.of(1_000_000_000L)).gasLimit(limit).mixHash(BftHelpers.EXPECTED_MIX_HASH)
          .buildBlockHeader();
      boolean accepted = rules.validateHeader(child, parent, null, HeaderValidationMode.DETACHED_ONLY);
      if (accepted != (limit == 6_000_000)) throw new AssertionError("XLNC gas limit " + limit);
    }
  }
}
