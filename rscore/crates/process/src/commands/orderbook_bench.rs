use xln_rscore_entity_kernel::run_orderbook_benchmark;

#[derive(Debug)]
struct Options {
    swaps: usize,
    warmup: usize,
    levels: usize,
    min_tps: usize,
}

fn parse(args: &[String]) -> Result<Options, String> {
    let mut opt = Options {
        swaps: 100_000,
        warmup: 10_000,
        levels: 32,
        min_tps: 10_000,
    };
    let mut seen = std::collections::BTreeSet::new();
    for pair in args.chunks(2) {
        let name = pair[0].as_str();
        if !seen.insert(name) {
            return Err(format!("DUPLICATE_ARG:{name}"));
        }
        let field = match name {
            "--swaps" => &mut opt.swaps,
            "--warmup" => &mut opt.warmup,
            "--levels" => &mut opt.levels,
            "--min-tps" => &mut opt.min_tps,
            _ => return Err(format!("UNKNOWN_ARG:{name}")),
        };
        *field = pair
            .get(1)
            .ok_or_else(|| format!("MISSING_ARG_VALUE:{name}"))?
            .parse::<usize>()
            .map_err(|_| format!("INVALID_ARG:{name}"))?;
        if *field == 0 && name != "--warmup" {
            return Err(format!("INVALID_ARG:{name}"));
        }
    }
    Ok(opt)
}

pub(crate) fn run(args: Vec<String>) -> Result<(), String> {
    let opt = parse(&args)?;
    let result = run_orderbook_benchmark(opt.swaps, opt.warmup, opt.levels)
        .map_err(|error| error.to_string())?;
    let passed = result.tps >= opt.min_tps as f64;
    println!(
        "{}",
        serde_json::json!({
            "benchmark": "rscore-orderbook-core",
            "scope": "In-memory matcher only. Excludes order seeding, Account settlement, network and WAL.",
            "swaps": result.swaps, "trades": result.trades, "elapsedMs": result.elapsed_ms,
            "tps": result.tps, "minTps": opt.min_tps, "passed": passed,
            "activeOrders": result.active_orders, "tradeQtySum": result.trade_qty_sum,
            "root": result.root, "levels": opt.levels, "warmup": opt.warmup,
        })
    );
    if !passed {
        return Err(format!(
            "ORDERBOOK_BENCH_BELOW_TARGET:{:.2}<{}",
            result.tps, opt.min_tps
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::parse;

    #[test]
    fn ambiguous_or_disabled_targets_are_rejected() {
        assert_eq!(parse(&[]).unwrap().min_tps, 10_000);
        for args in [
            vec!["--min-tps"],
            vec!["--min-tps", "0"],
            vec!["--min-tps", "10k"],
            vec!["--min-tps", "1", "--min-tps", "2"],
            vec!["--min-tsp", "500"],
        ] {
            assert!(parse(&args.into_iter().map(String::from).collect::<Vec<_>>()).is_err());
        }
    }
}
