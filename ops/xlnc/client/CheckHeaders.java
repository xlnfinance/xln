import java.time.Duration;
import java.util.Optional;
import java.util.function.Predicate;
import java.util.function.Supplier;
import org.hyperledger.besu.consensus.common.bft.BftHelpers;
import org.hyperledger.besu.consensus.qbft.QbftBlockHeaderValidationRulesetFactory;
import org.hyperledger.besu.datatypes.BlobGas;
import org.hyperledger.besu.datatypes.Wei;
import org.hyperledger.besu.ethereum.core.BlockHeaderBuilder;
import org.hyperledger.besu.ethereum.mainnet.HeaderValidationMode;
import org.hyperledger.besu.ethereum.mainnet.feemarket.FeeMarket;

/** Exercise the detached QBFT header validator used during import. */
class CheckHeaders {
  public static void main(String[] args) {
    var fee = Wei.of(1_000_000_000L);
    var rules = QbftBlockHeaderValidationRulesetFactory.blockHeaderValidator(
        Duration.ofSeconds(30), false, Optional.of(FeeMarket.fixedBaseFee(0, fee))).build();
    var parent = BlockHeaderBuilder.createDefault().gasLimit(6_000_000).buildBlockHeader();
    Supplier<BlockHeaderBuilder> child = () -> BlockHeaderBuilder.createDefault()
        .parentHash(parent.getHash()).number(1).timestamp(30).mixHash(BftHelpers.EXPECTED_MIX_HASH)
        .gasLimit(6_000_000).baseFee(fee);
    Predicate<BlockHeaderBuilder> accepts = b ->
        rules.validateHeader(b.buildBlockHeader(), parent, null, HeaderValidationMode.DETACHED_ONLY);

    if (!accepts.test(child.get())) throw new AssertionError("XLNC valid header");
    if (!accepts.test(child.get().gasUsed(6_000_000L))) throw new AssertionError("XLNC full block");
    if (accepts.test(child.get().gasUsed(6_000_001L))) throw new AssertionError("XLNC overfull block");
    if (accepts.test(child.get().blobGasUsed(131072L))) throw new AssertionError("XLNC blob gas");
    if (accepts.test(child.get().excessBlobGas(BlobGas.of(131072L))))
      throw new AssertionError("XLNC excess blob gas");
    if (accepts.test(child.get().baseFee(Wei.of(999_999_999L))))
      throw new AssertionError("XLNC wrong base fee");
    for (long limit : new long[]{5_999_999, 6_000_001}) {
      if (accepts.test(child.get().gasLimit(limit))) throw new AssertionError("XLNC gas limit " + limit);
    }
  }
}
