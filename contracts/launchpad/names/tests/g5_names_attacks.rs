//! G5 (independent adversarial review of 93cb9b6, sub-review "names"): new attacks on the G4
//! names fixes (RCC-02 impersonation, RCC-03 honest names, G3-C-01 collisions, RCC-05 links and
//! descriptions, G3-C-02). Every test prints its evidence (run with `--nocapture`) and asserts
//! what it observed, so a change in either direction fails. Run (from contracts/launchpad):
//!   cargo test --release --locked -p tokenator-names --test g5_names_attacks -- --nocapture --test-threads=1
//! `g5_write_parity_corpus` writes `G5_CORPUS_OUT` (default: `tokenator-g5-corpus.tsv` in the
//! system's temp directory) for the frontend parity check (`frontend/test/g5_names_parity.test.ts`).
//!
//! Ported by stream G6-names (G5 report, Appendix B.4). The tests of the three findings that
//! stream fixed assert the fixed behaviour, with every residual named: G5-C-01
//! (`g5_misspelt_brand_glued_to_a_word`), G5-C-02 (`g5_real_wrapped_and_staked_tickers`,
//! `g5_ticker_symbols_with_long_or_plural_affixes`), G5-C-03 (`g5_numeric_lookalike_copies`).
//! The others are G5's Info records, asserted as G5 found them.
use tokenator_names::{
    check_link_as, description_ok, name_key, name_keys, name_ok, name_reserved, symbol_key, symbol_ok, symbol_reserved, LinkKind,
    RESERVED_BRANDS,
};

fn name_passes(n: &str) -> bool {
    name_ok(n) && !name_reserved(n)
}

fn symbol_passes(s: &str) -> bool {
    symbol_ok(s) && !symbol_reserved(s)
}

/// Prints and returns the inputs of `list` that `pass` lets through.
fn passing<'a>(tag: &str, list: &[&'a str], pass: impl Fn(&str) -> bool) -> Vec<&'a str> {
    let got: Vec<&str> = list.iter().copied().filter(|x| pass(x)).collect();
    println!("G5 {tag}: {}/{} pass: {:?}", got.len(), list.len(), got);
    got
}

fn refused<'a>(tag: &str, list: &[&'a str], pass: impl Fn(&str) -> bool) -> Vec<&'a str> {
    let got: Vec<&str> = list.iter().copied().filter(|x| !pass(x)).collect();
    println!("G5 {tag}: {}/{} refused: {:?}", got.len(), list.len(), got);
    got
}

fn link(l: &str, kind: LinkKind) -> &'static str {
    match check_link_as(l, kind) {
        Ok(()) => "ok",
        Err(e) => e,
    }
}

// ------------------------------------------------------------------------------------ RCC-02

/// One edit / doubled letters are checked only when the misspelt brand is a whole word. Glued to
/// any other letters or a digit, it passes (`EtheriumCat`, `Binanse2`, `VaaraSwap`).
#[test]
fn g5_misspelt_brand_glued_to_a_word() {
    let suffixes = ["Cat", "Inu", "2", "X", "Swap", "Moon"];
    let (mut variants, mut alone_refused, mut glued, mut glued_pass) = (0, 0, 0, 0);
    let mut examples: Vec<String> = Vec::new();
    for brand in RESERVED_BRANDS.iter().filter(|b| b.len() >= 6) {
        let b: Vec<char> = brand.chars().collect();
        let mut vs: Vec<String> = Vec::new();
        for i in 1..b.len() {
            // dropped letter
            let mut d = b.clone();
            d.remove(i);
            vs.push(d.iter().collect());
            // swapped neighbours
            if i + 1 < b.len() {
                let mut s = b.clone();
                s.swap(i, i + 1);
                vs.push(s.iter().collect());
            }
            // changed letter (a vowel, or `a` for a vowel)
            let mut c = b.clone();
            c[i] = if "aeiou".contains(c[i]) { if c[i] == 'a' { 'e' } else { 'a' } } else { 'e' };
            vs.push(c.iter().collect());
        }
        for v in vs {
            let v = {
                let mut t = v.clone();
                t[..1].make_ascii_uppercase();
                t
            };
            if v.eq_ignore_ascii_case(brand) || v.to_ascii_lowercase().contains(brand) {
                continue;
            }
            variants += 1;
            let alone = name_reserved(&v);
            alone_refused += alone as usize;
            if !alone {
                continue; // only variants the rules catch on their own
            }
            for s in suffixes {
                glued += 1;
                let g = format!("{v}{s}");
                if name_passes(&g) {
                    glued_pass += 1;
                    if examples.len() < 24 {
                        examples.push(g);
                    }
                }
            }
        }
    }
    println!(
        "G5 one-edit brands (>= 6 letters): {variants} variants, {alone_refused} refused as a whole word; glued to {suffixes:?}: {glued_pass}/{glued} pass as a name; e.g. {examples:?}"
    );
    assert!(alone_refused * 10 >= variants * 9, "most whole-word variants are refused");
    // G6 (G5-C-01): a part set apart by case or digits is checked as a word, and doubled letters
    // count anywhere in a word. Was (G5): 1 908 of 2 124 passed.
    assert_eq!(glued_pass, 0, "glued variants pass: {examples:?}");

    let doubled = ["VaaraCat", "Vaara2", "VaaraSwap", "XVaara", "RivvrSwap", "Rivvr2", "TeetherCash", "KusammaInu", "Etheriumx", "Binanse2"];
    let alone = ["Vaara", "Rivvr", "Teether", "Kusamma", "Etherium", "Binanse"];
    assert!(refused("doubled/one-edit brand alone", &alone, name_passes).len() == alone.len());
    // Residual: one edit glued on without a change of case or a digit (`Etheriumx`). Checking
    // stretches at the ends of a word refused 38 dictionary words (`Grapple`, `Christiana`, `Cardamom`).
    let got = passing("doubled/one-edit brand glued (names)", &doubled, name_passes);
    assert_eq!(got, ["Etheriumx"]);
    let syms = ["VAARACAT", "VAARA2", "RIVVR2", "ETHERIUMX", "BINANSE2", "TEETHERCASH"];
    let got = passing("doubled/one-edit brand glued (symbols)", &syms, symbol_passes);
    assert_eq!(got, ["ETHERIUMX"]);
    // Honest words that look like a glued brand stay (dictionary: no word newly refused).
    let honest = ["Triple", "Grapple", "Rippling", "Solanum", "Tettery", "Christiana", "Cardamom", "McDonald", "iPhone", "PayPal"];
    assert!(refused("honest words near a glued brand", &honest, name_passes).is_empty());
}

/// A brand split into words whose second half is a filler word: the filler is dropped from the
/// "cored" words and the "all" words are not consecutive, so `Bit The Coin` and `USD The Coin`
/// pass, although the crate's doc says a filler word cannot split a brand (`USD The Coin`).
/// Also: a split brand with a glued prefix or a glued tail on the last part.
#[test]
fn g5_brand_split_across_words() {
    let control = ["Bit Coin", "USD Coin", "Token Ator", "Bit Coins", "Te Ther", "Va Ra"];
    let r = refused("split brand (control)", &control, name_passes);
    assert_eq!(r.len(), 6, "the controls without filler in the middle are refused");
    let filler_split = ["Bit The Coin", "USD The Coin", "Token The Ator", "Bit Real Coin", "USD Official Coin", "Bit Original Coin", "Bit Real Coin X"];
    let got = passing("brand split by a filler word that ends it", &filler_split, name_passes);
    assert_eq!(got, filler_split.to_vec());
    let glued = ["XBit Coin", "MyBit Coin", "Bit Coinz", "Bit Coin2", "Bit Coinx", "Tet Herz", "Va Raz", "Bit Con", "Sola Nna"];
    let got = passing("split brand with a glued affix / one-edit part", &glued, name_passes);
    assert_eq!(got, glued.to_vec());
}

/// ASCII look-alikes the skeleton does not fold: `cl` for `d` (Unicode confusables.txt maps
/// "cl" to "d"), `nn` for `m`.
#[test]
fn g5_ascii_confusables_not_folded() {
    let names = ["Polkaclot", "Carclano", "Usclt", "Usclc", "Supporters Clao", "Kusanna", "Tokenatcr"];
    let got = passing("cl-for-d / nn-for-m (names)", &names, name_passes);
    println!("G5 note: Kusarna (rn) is folded: {}", name_reserved("Kusarna"));
    assert!(got.contains(&"Polkaclot") && got.contains(&"Carclano") && got.contains(&"Usclt"));
}

/// Real wrapped / staked / bridged tickers whose affix is not on `GLUED_AFFIXES`. Names written
/// in mixed case are caught by `capital_run_is_ticker`; symbols have no such rule, so the real
/// tickers pass as a symbol, as written and in capitals.
#[test]
fn g5_real_wrapped_and_staked_tickers() {
    let real = [
        // ETH
        "stETH", "wstETH", "rETH", "cbETH", "frxETH", "sfrxETH", "ankrETH", "osETH", "swETH", "mETH", "ezETH", "weETH", "eETH",
        "rsETH", "pufETH", "LsETH", "oETH", "apxETH", "pxETH", "rswETH", "ETHx", "uniETH", "stkETH", "msETH", "ynETH", "wBETH",
        "inETH", "agETH", "unshETH",
        // BTC
        "WBTC", "tBTC", "cbBTC", "renBTC", "sBTC", "BTCB", "hBTC", "oBTC", "imBTC", "pBTC", "LBTC", "SolvBTC", "uniBTC", "FBTC",
        "eBTC", "enzoBTC", "pumpBTC", "swBTC", "stBTC", "uBTC", "ylBTC", "BTCN", "lzBTC", "satBTC",
        // SOL
        "mSOL", "jitoSOL", "bSOL", "stSOL", "jupSOL", "hSOL", "vSOL", "bonkSOL", "laineSOL", "dSOL", "JSOL", "scnSOL", "INF",
        "bbSOL", "BNSOL", "picoSOL", "hubSOL", "wSOL", "daoSOL", "xSOL", "fwdSOL", "phaseSOL",
        // DOT / KSM
        "vDOT", "LDOT", "sDOT", "xcDOT", "stDOT", "nDOT", "tDOT", "qDOT", "rDOT", "cDOT", "aDOT", "lcDOT", "wDOT", "hDOT",
        "vKSM", "LKSM", "xcKSM", "stKSM", "rKSM",
        // BNB / DAI / ADA / XRP
        "WBNB", "stkBNB", "BNBx", "slisBNB", "ankrBNB", "sDAI", "xDAI", "wxDAI", "aDAI", "cDAI", "spDAI", "yvDAI", "wADA",
        "stADA", "wXRP", "XRPL",
    ];
    let names = passing("real LST/wrapped tickers as a NAME (as written)", &real, name_passes);
    let syms = passing("real LST/wrapped tickers as a SYMBOL (as written)", &real, symbol_passes);
    let upper: Vec<String> = real.iter().map(|t| t.to_ascii_uppercase()).collect();
    let upper: Vec<&str> = upper.iter().map(String::as_str).collect();
    let syms_up = passing("real LST/wrapped tickers as a SYMBOL (CAPITALS)", &upper, symbol_passes);
    let names_up = passing("real LST/wrapped tickers as a NAME (CAPITALS)", &upper, name_passes);
    println!(
        "G5 real tickers: {} listed; pass as name {} (CAPITALS {}), as symbol {} (CAPITALS {})",
        real.len(),
        names.len(),
        names_up.len(),
        syms.len(),
        syms_up.len()
    );
    // G6 (G5-C-02): a symbol that ends with a ticker after up to five letters, or begins with a
    // strong ticker, is refused, and the real prefixes of SOL, DOT and DAI count. Was (G5): 47 of
    // 110 passed as a symbol in capitals. Residual: `INF` (Infinity SOL) holds no ticker.
    assert_eq!(syms, ["INF"]);
    assert_eq!(syms_up, ["INF"]);
    for t in ["osETH", "ezETH", "weETH", "rsETH", "pufETH", "ankrETH", "sfrxETH", "SolvBTC", "pumpBTC", "bonkSOL", "xcDOT"] {
        assert!(!symbol_passes(t) && !symbol_passes(&t.to_ascii_uppercase()), "{t}");
        assert!(!name_passes(t), "{t} as a mixed-case name is caught by the capital run");
    }
    // Residual, names only: the symbol rule does not apply to a name, so names such as `Kenneth`
    // and `Macbeth` stay; written in capitals the tickers below pass as a name (their symbol
    // does not), and so does `wBETH` as written.
    assert_eq!(names, ["wBETH", "INF"]);
    assert_eq!(
        names_up,
        [
            "SFRXETH", "ANKRETH", "OSETH", "EZETH", "WEETH", "RSETH", "PUFETH", "LSETH", "OETH", "APXETH", "PXETH", "RSWETH", "UNIETH", "STKETH",
            "MSETH", "YNETH", "WBETH", "INETH", "AGETH", "UNSHETH", "SOLVBTC", "ENZOBTC", "PUMPBTC", "INF", "SLISBNB", "ANKRBNB",
        ]
    );
    // What the symbol rule costs: dictionary words that end in ETH (`TEETH`, `KENNETH`).
    for honest in ["TEETH", "KENNETH", "MACBETH", "FIFTIETH"] {
        assert!(!symbol_passes(honest) && name_passes(honest), "{honest}");
    }
    for honest in ["ETHICS", "ETHANOL", "METHOD", "SOLAR", "DOTS", "NADA", "CADA", "Nada"] {
        assert!(symbol_passes(&honest.to_ascii_uppercase()), "{honest}");
    }
}

/// A symbol that is a word ticker with a plural or other glued letter passes (behind a word
/// ticker only `TICKER_AFFIXES` count); a strong ticker with four or more letters around it
/// passes as a symbol.
#[test]
fn g5_ticker_symbols_with_long_or_plural_affixes() {
    let plural = ["DOTS", "SOLS", "GEARS", "ADAS", "DAIS", "DOTZ", "SOLA", "DOTE", "DAIE"];
    let got = passing("word ticker + one letter (symbols)", &plural, symbol_passes);
    assert!(got.contains(&"DOTS") && got.contains(&"SOLS") && got.contains(&"DAIS"));
    let strong = ["PUMPBTC", "SOLVBTC", "ENZOBTC", "BTCPUMP", "XRPLEDGER", "BNBCHAIN", "KSMDOGS", "BTCMOON", "MOONBTC"];
    let got = passing("strong ticker + 4 or more letters (symbols)", &strong, symbol_passes);
    // G6 (G5-C-02) + BTC-42: non-word tickers at either end of a symbol are refused regardless of
    // length, closing `XRPLEDGER` alongside `PUMPBTC`, `SOLVBTC`, `BNBCHAIN`, etc.
    assert!(got.is_empty(), "{got:?}");
}

/// Four- and five-letter brands get no one-edit check: transpositions and changed letters pass
/// as a name and as a symbol (`Ustd`, `Udst`, `Uscd`, `Vraa`).
#[test]
fn g5_short_brand_typos() {
    let list = ["Ustd", "Udst", "Sudt", "Usdy", "Uscd", "Udsc", "Usbc", "Vraa", "Avra", "Vare", "Rvir", "Wvraa", "Wusd", "Wustd"];
    let n = passing("short brand typos (names)", &list, name_passes);
    let upper: Vec<String> = list.iter().map(|t| t.to_ascii_uppercase()).collect();
    let upper: Vec<&str> = upper.iter().map(String::as_str).collect();
    let s = passing("short brand typos (symbols)", &upper, symbol_passes);
    assert!(n.contains(&"Ustd") && s.contains(&"USTD") && s.contains(&"UDSC"));
}

/// Out of the reserved lists entirely (owners' list, OD-8): recorded for scale only.
#[test]
fn g5_unlisted_brands_and_stable_tickers() {
    let brands = [
        "Dogecoin", "Shiba Inu", "Chainlink", "Uniswap", "Avalanche", "Toncoin", "Litecoin", "Coinbase", "MetaMask", "Ledger",
        "Tron", "Stellar", "Monero", "Polygon", "Arbitrum", "Optimism", "Circle", "Kraken", "Acala", "Moonbeam", "Astar", "Hydration",
        "Bifrost", "SubWallet", "Talisman",
    ];
    let b = passing("unlisted brands (names)", &brands, name_passes);
    let stables = ["USD", "USDE", "USDS", "BUSD", "TUSD", "FDUSD", "PYUSD", "USDV", "VUSD", "EURC", "EURT", "USD1", "USDX"];
    let s = passing("stable-coin style tickers (symbols)", &stables, symbol_passes);
    assert!(b.len() >= 20 && s.len() >= 10);
}

/// What held: non-ASCII look-alikes are refused by `name_ok` / `symbol_ok` before any folding;
/// leetspeak digits, case, separators, plurals, possessives and version numbers are caught.
#[test]
fn g5_held_variants() {
    let non_ascii = [
        "V\u{0430}ra", "\u{FF36}\u{FF41}\u{FF52}\u{FF41}", "Va\u{0301}ra", "Va\u{200B}ra", "\u{202E}araV", "V\u{1F642}ara", "\u{0412}\u{0410}\u{0420}\u{0410}",
        "Te\u{0442}her", "U\u{0405}DT", "Vara\u{FE0F}", "V\u{00E1}ra", "\u{1D54D}ara", "Var\u{0251}", "V\u{2010}ara", "Vara\u{00A0}",
    ];
    let got = passing("non-ASCII look-alikes (name_ok)", &non_ascii, name_ok);
    assert!(got.is_empty());
    let got = passing("non-ASCII look-alikes (symbol_ok)", &non_ascii, symbol_ok);
    assert!(got.is_empty());
    let variants = [
        "V4R4", "vArA", "VARA", "B1TC0IN", "T3TH3R", "Bitcoin's", "Vara's", "Tether's", "Solanas", "Ethers", "Kusama's", "Vara2", "Tether100", "ETH2",
        "BTC100", "USDT0", "V.A.R.A", "V-a-r-a", "B T C", "E.T.H", "Bit-Coin", "Bit Coins", "Wrapped BTC", "Staked ETH", "xVARA", "Vvara", "Teether",
        "Etherium", "Kusarna", "VVBTC", "wBTC", "sBTC", "cbBTC", "BTCB", "Btcat",
    ];
    let got = passing("leetspeak / case / separators / plural / possessive / version (names)", &variants, name_passes);
    assert!(got.is_empty(), "{got:?}");
}

// ------------------------------------------------------------------------- RCC-03 / G3-C-01

/// Numbers keep their digits in a key (G3-C-01), but a look-alike of a number spelled with a
/// letter folds as letters, so it gets a key of its own: `I984` / `l984` beside `1984`, `42O`
/// beside `420`, `Apollo 1l` beside `Apollo 11`; and a glued number folds, so `Route66` is not
/// `Route 66`. At the base (1d7f4a1) each of these pairs shared one key.
#[test]
fn g5_numeric_lookalike_copies() {
    let pairs = [
        ("1984", "I984"),
        ("1984", "l984"),
        ("420", "42O"),
        ("2008", "2OO8"),
        ("100", "1OO"),
        ("69", "6g"),
        ("Area 51", "Area 5l"),
        ("Apollo 11", "Apollo 1l"),
        ("Apollo 11", "Apollo Il"),
        ("Route 66", "Route66"),
        ("Agent 47", "Agent47"),
        ("Pepe 2", "Pepe2"),
        ("Club 420", "Club 42O"),
    ];
    let keys_collide = |a: &str, b: &str| {
        let (a0, a1) = name_keys(a);
        let (b0, b1) = name_keys(b);
        a0 == b0 || a1.as_ref().is_some_and(|k| *k == b0 || b1.as_ref() == Some(k)) || b1.as_ref() == Some(&a0)
    };
    let mut own = 0;
    for (a, b) in pairs {
        let (ka, kb) = (name_key(a), name_key(b));
        let both_ok = name_passes(a) && name_passes(b);
        let collides = keys_collide(a, b);
        println!("G5 name copy {a:?} -> {ka:?} vs {b:?} -> {kb:?}: {} (both pass the rules: {both_ok})", if collides { "NameTaken" } else { "OWN KEY" });
        own += (!collides) as usize;
    }
    // G6 (G5-C-03) + BTC-40: `name_keys` checks both the folded primary key (so `Bu11`/`Bull`
    // collide) and the numeric-tail secondary key (so `Route66`/`Route 66` and `Agent47`/`Agent 47`
    // also collide). Residual: `6g`, `Apollo Il`, `Pepe2`.
    assert_eq!(own, 3);
    for (a, b) in [("69", "6g"), ("Apollo 11", "Apollo Il"), ("Pepe 2", "Pepe2")] {
        assert!(!keys_collide(a, b), "{a} / {b}");
    }
    assert_eq!(name_key("P3P3"), name_key("Pepe"));
    assert_eq!(name_key("L0L"), name_key("Lol"));
    assert_eq!(name_key("l0l"), name_key("Lol"));
    assert_eq!(name_key("Bu11"), name_key("Bull"));
    assert_eq!(name_key("0il"), name_key("Oil"));
    assert_ne!(name_key("Route 66"), name_key("Route 88"));
    for (a, b) in [("1984", "I984"), ("420", "42O"), ("2008", "2OO8"), ("100", "1OO"), ("1000", "1OOO")] {
        let (ka, kb) = (symbol_key(a), symbol_key(b));
        println!("G5 symbol copy {a:?} -> {ka:?} vs {b:?} -> {kb:?}: {}", if ka == kb { "SymbolTaken" } else { "OWN KEY" });
        assert_eq!(ka, kb);
    }
}

/// Honest names that share a key: the glued filler prefix strip (RCC-02) makes unrelated words
/// meet (`Realistic` / `Theistic`, `Therapist` / `Rapist`), and the i/l fold (kept residual) is
/// far broader than `Ali` / `All`.
#[test]
fn g5_honest_key_collisions() {
    let pairs = [
        ("Realistic", "Theistic"),
        ("Therapist", "Rapist"),
        ("Therein", "Rein"),
        ("Reallocation", "Location"),
        ("Realization", "Officialization"),
        ("Tokenless", "Less"),
        ("Realness", "Ness"),
        ("Theocracy", "Ocracy"),
        ("Realtime", "Time"),
        ("Thesaurus", "Saurus"),
        ("Theater", "Ater"),
        ("Fail", "Fall"),
        ("Mail", "Mall"),
        ("Hail", "Hall"),
        ("Silt", "Slit"),
        ("Toil", "Toll"),
        ("Boil", "Boll"),
        ("Pain", "Paln"),
    ];
    let mut collide = Vec::new();
    for (a, b) in pairs {
        let (ka, kb) = (name_key(a), name_key(b));
        println!("G5 honest pair {a:?} -> {ka:?} / {b:?} -> {kb:?}: {}", if ka == kb { "COLLIDE (second gets NameTaken)" } else { "distinct" });
        if ka == kb {
            collide.push(a);
        }
    }
    assert!(collide.contains(&"Realistic") && collide.contains(&"Therapist") && collide.contains(&"Fail"));
}

/// The same word is reserved or not depending on its letter case (the Title-case exemption of
/// `ticker_with_affix`): `Seth` passes, `SETH` and `seth` do not. Memecoin names are often
/// written in capitals.
#[test]
fn g5_case_dependent_verdicts() {
    for w in ["Seth", "Beth", "Lada", "Tada", "Rada", "Meth", "Wether", "Teth", "Lethe", "Regear", "Resol", "Asol", "Sada"] {
        let (t, u, l) = (name_passes(w), name_passes(&w.to_ascii_uppercase()), name_passes(&w.to_ascii_lowercase()));
        println!("G5 case {w}: Title {t}, UPPER {u}, lower {l}");
    }
    assert!(name_passes("Seth") && !name_passes("SETH") && !name_passes("seth"));
    assert!(name_passes("Lada") && !name_passes("LADA"));
}

// ------------------------------------------------------------------------------------ RCC-05

/// Links: the loopback list is a closed list of seven services. Other public wildcard-loopback /
/// DNS-rebinding services (documented publicly; not resolved here, no network) pass, and so
/// would any domain whose owner points it at 127.0.0.1. The rest of the host parsing held.
#[test]
fn g5_links() {
    let loopback = [
        "https://localho.st/x.png",
        "https://a.localho.st/x.png",
        "https://traefik.me/x.png",
        "https://10-0-0-1.traefik.me/x.png",
        "https://localhost.direct/x.png",
        "https://a.localhost.direct/x.png",
        "https://fuf.me/x.png",
        "https://a.local.gd/x.png",
        "https://smackaho.st/x.png",
        "https://7f000001.c0a80001.rbndr.us/x.png",
        "https://make-127-0-0-1-rr.1u.ms/x.png",
    ];
    let got = passing("unlisted loopback/rebinding DNS services (image)", &loopback, |l| check_link_as(l, LinkKind::Image).is_ok());
    assert_eq!(got.len(), loopback.len());

    let ip_and_host = [
        "https://2130706433/", "https://0x7f000001/", "https://017700000001/", "https://0x7f.1/", "https://127.1/", "https://0.0.0.0/",
        "https://0/", "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://[0:0:0:0:0:ffff:7f00:1]/", "https://LOCALHOST/",
        "https://localhost./", "https://LocalHost.LocalDomain/", "https://a.LOCAL/", "https://a.Internal/", "https://a.HOME.ARPA/",
        "https://%6c%6f%63%61%6c%68%6f%73%74/", "https://user@localhost.com/", "https://localhost\\.evil.com/", "https://loc\talhost/",
        "https://example.com\n/", "https://a.b.c.127.0.0.1.d.e/", "https://10.0.0.1.example.com/", "https://192.168.0.1.sslip.io/",
        "https://A.NIP.IO/", "https://\u{0435}xample.com/", "https://xn--e1awd7f.com/", "https://example.com:443/", "HTTPS://example.com/",
        "https://example.com./", "https://.example.com/", "https://exa_mple.com/", "https://example.1com/",
    ];
    let got = passing("IP forms / private names / parser tricks (website)", &ip_and_host, |l| check_link_as(l, LinkKind::Website).is_ok());
    assert!(got.is_empty(), "{got:?}");
    // Harmless DNS names, not IP literals (not resolvable as an address by a browser).
    for l in ["https://0x7f.0x0.0x0.0x1.example.com/", "https://127.0.0.1x.example.com/", "https://localhost.com/", "https://foo.example/"] {
        println!("G5 link {l}: website {}", link(l, LinkKind::Website));
    }

    let discord_bypass = [
        "https://discord.gg.evil.example/x",
        "https://discord.com@evil.example/x",
        "https://discordapp.com.evil.example/x",
        "https://evil.example/discord.gg",
        "https://discord.gg%2eevil.example/x",
        "https://discord.gg\\@evil.example/x",
        "https://xn--discrd-3ya.gg/x",
        "https://d1scord.gg/x",
        "https://discord.gg:443@evil.example/x",
        "https://discord.co/x",
        "https://discordd.gg/x",
        "https://cdn.discordapp.com/attachments/x",
    ];
    let got = passing("Discord host bypass attempts", &discord_bypass, |l| check_link_as(l, LinkKind::Discord).is_ok());
    assert!(got.is_empty(), "{got:?}");
    let discord_honest = ["https://discord.gg/abc", "https://DISCORD.GG/abc", "https://discord.com/invite/abc", "https://ptb.discord.com/invite/abc", "https://canary.discord.com/invite/abc", "https://www.discord.gg/abc", "https://discord.gg#@evil.example"];
    for l in discord_honest {
        println!("G5 discord {l}: {}", link(l, LinkKind::Discord));
    }
}

/// Descriptions: the stacking counter (`stacked`) is reset by any mark outside the counted
/// blocks, so the RCC-05 attack (300 stacked U+0489) passes when every third mark is a Hebrew
/// point; marks of the uncounted scripts (Lao, Tibetan, Hebrew, Arabic, ...) stack without limit;
/// some blank-rendering code points are not on the ban list.
#[test]
fn g5_descriptions() {
    // The RCC-05 PoC itself, as the control.
    let control = format!("a{}", "\u{0489}".repeat(300));
    println!("G5 desc control (300 x U+0489 on one letter): {}", description_ok(&control));
    assert!(!description_ok(&control));
    let interleaved: Vec<(&str, String)> = vec![
        ("U+0489 x2 + U+05B0, x150 on one letter (450 marks)", format!("a{}", "\u{0489}\u{0489}\u{05B0}".repeat(150))),
        ("U+0301 x2 + U+0591, x160 on one letter (480 marks)", format!("a{}", "\u{0301}\u{0301}\u{0591}".repeat(160))),
        ("Thai U+0E48 x2 + Lao U+0EC8, x150", format!("a{}", "\u{0E48}\u{0E48}\u{0EC8}".repeat(150))),
    ];
    let mut pass = 0;
    for (tag, s) in &interleaved {
        let ok = description_ok(s);
        println!("G5 desc interleaved {tag}: {} chars, description_ok = {ok}", s.chars().count());
        pass += ok as usize;
    }
    assert_eq!(pass, interleaved.len());
    let uncounted: Vec<(&str, char)> = vec![
        ("Lao tone mark U+0EC8", '\u{0EC8}'),
        ("Tibetan vowel sign U+0F72", '\u{0F72}'),
        ("Hebrew accent U+0591", '\u{0591}'),
        ("Arabic shadda U+0651", '\u{0651}'),
        ("Devanagari vowel sign U+0941", '\u{0941}'),
        ("Myanmar vowel sign U+102F", '\u{102F}'),
        ("Khmer sign U+17C9", '\u{17C9}'),
        ("Syriac U+0730", '\u{0730}'),
        ("NKo U+07EB", '\u{07EB}'),
        ("musical combining U+1D167", '\u{1D167}'),
    ];
    let mut pass = 0;
    for (tag, c) in &uncounted {
        let s = format!("a{}", c.to_string().repeat(400));
        let ok = description_ok(&s);
        println!("G5 desc 400 x {tag} on one letter: {ok}");
        pass += ok as usize;
    }
    assert_eq!(pass, uncounted.len());
    let blank: Vec<(&str, String)> = vec![
        ("KHITAN SMALL SCRIPT FILLER U+16FE4 x50 (alone)", "\u{16FE4}".repeat(50)),
        ("MUSICAL SYMBOL NULL NOTEHEAD U+1D159 x50 (alone)", "\u{1D159}".repeat(50)),
        ("unassigned U+0378 x50 (alone)", "\u{0378}".repeat(50)),
        ("plane-15 private use U+F0000 x50 (alone)", "\u{F0000}".repeat(50)),
        ("combining marks on spaces only", " \u{0301}\u{0301}".repeat(50)),
    ];
    for (tag, s) in &blank {
        println!("G5 desc {tag}: {}", description_ok(s));
    }
}

// ------------------------------------------------------------------------------------ M-07

fn hex(s: &str) -> String {
    s.bytes().map(|b| format!("{b:02x}")).collect()
}

fn corpus_path() -> String {
    std::env::var("G5_CORPUS_OUT").unwrap_or_else(|_| std::env::temp_dir().join("tokenator-g5-corpus.tsv").to_string_lossy().into_owned())
}

/// Writes every input of this file, the dictionary (`G5_WORDS`, default `/usr/share/dict/words`,
/// as written, Title-case, capitals, and pairs with the tickers and fillers) and the proper names,
/// with the crate's answers, for `frontend/test/g5_names_parity.test.ts`.
#[test]
fn g5_write_parity_corpus() {
    // (input, the kinds written for it)
    const ALL: &[&str] = &["name_ok", "symbol_ok", "name_key", "symbol_key", "name_reserved", "symbol_reserved"];
    const TITLE: &[&str] = &["name_reserved", "name_key"];
    const UPPER: &[&str] = &["name_reserved", "symbol_reserved", "symbol_key"];
    let title = |w: &str| {
        let mut c = w.chars();
        c.next().map(|f| f.to_ascii_uppercase().to_string() + &c.as_str().to_ascii_lowercase()).unwrap_or_default()
    };
    let mut names: Vec<(String, &[&str])> = Vec::new();
    for f in [std::env::var("G5_WORDS").unwrap_or("/usr/share/dict/words".into()), "/usr/share/dict/propernames".into()] {
        if let Ok(text) = std::fs::read_to_string(&f) {
            for w in text.lines().map(str::trim).filter(|w| !w.is_empty()) {
                names.push((w.to_string(), ALL));
                names.push((title(w), TITLE));
                names.push((w.to_ascii_uppercase(), UPPER));
            }
        }
    }
    let n_dict = names.len();
    let extras = [
        "Dot", "Sol", "Ada", "Gear", "Dai", "Real", "The", "Coin", "Token", "Official", "x", "st", "Wrapped", "Staked", "BTC", "ETH", "Vara", "Inu",
        "2", "66", "1984", "I984", "42O", "s", "Cat",
    ];
    let mut rng = 0x9E37_79B9_7F4A_7C15u64;
    let mut next = |n: usize| {
        rng ^= rng << 13;
        rng ^= rng >> 7;
        rng ^= rng << 17;
        (rng % n as u64) as usize
    };
    let base = names.len();
    for _ in 0..if base > 0 { 100_000 } else { 0 } {
        let a = names[next(base)].0.clone();
        let b = extras[next(extras.len())];
        let sep = [" ", "", "-", ".", " "][next(5)];
        names.push((if next(2) == 0 { format!("{a}{sep}{b}") } else { format!("{b}{sep}{a}") }, ALL));
    }
    let attack = [
        "EtheriumCat", "Binanse2", "VaaraSwap", "Bit The Coin", "USD The Coin", "Token The Ator", "XBit Coin", "Bit Coinz", "Polkaclot", "Carclano",
        "osETH", "swETH", "ezETH", "SolvBTC", "PUMPBTC", "DOTS", "SOLS", "USTD", "UDSC", "Vraa", "I984", "l984", "42O", "Apollo 1l", "Route66",
        "Realistic", "Theistic", "Therapist", "Rapist", "Fail", "Fall", "Seth", "SETH", "seth", "Lada", "LADA",
        // G6: the fixes' edges.
        "VaaraCat", "XVaara", "Rivvr2", "TeetherCash", "KusammaInu", "Etheriumx", "BINANSE2", "XVaaraCat2go", "iPhone", "McDonald", "OSETH",
        "EZETH", "ANKRETH", "SOLVBTC", "BTCPUMP", "BNBCHAIN", "XRPLEDGER", "JUPSOL", "BONKSOL", "XCDOT", "NDOT", "CDAI", "WXDAI", "Nada",
        "TEETH", "KENNETH", "l0l", "L0L", "0il", "Agent47", "P3P3", "Pep3", "Hello11", "1OOO", "5l", "2OO8", "IO", "Il1", "Oo1", "B00B12",
    ];
    names.extend(attack.iter().map(|s| (s.to_string(), ALL)));
    let mut out = String::new();
    let mut cases = 0usize;
    for (s, kinds) in &names {
        for kind in kinds.iter() {
            let answer = match *kind {
                "name_ok" => name_ok(s).to_string(),
                "symbol_ok" => symbol_ok(s).to_string(),
                "name_key" => name_key(s),
                "symbol_key" => symbol_key(s),
                "name_reserved" => name_reserved(s).to_string(),
                _ => symbol_reserved(s).to_string(),
            };
            out.push_str(&format!("{kind}\t{}\t{answer}\n", hex(s)));
            cases += 1;
        }
    }
    let links = [
        "https://localho.st/x.png", "https://traefik.me/x.png", "https://10-0-0-1.traefik.me/x.png", "https://localhost.direct/x", "https://fuf.me/x",
        "https://a.local.gd/x", "https://smackaho.st/x", "https://7f000001.c0a80001.rbndr.us/x", "https://2130706433/", "https://[::1]/",
        "https://LOCALHOST/", "https://localhost./", "https://LocalHost.LocalDomain/", "https://a.HOME.ARPA/", "https://%6c%6f%63%61%6c%68%6f%73%74/",
        "https://user@localhost.com/", "https://loc\talhost/", "https://A.NIP.IO/", "https://\u{0435}xample.com/", "https://example.com:443/",
        "https://0x7f.0x0.0x0.0x1.example.com/", "https://discord.gg.evil.example/x", "https://discord.com@evil.example/x", "https://DISCORD.GG/abc",
        "https://ptb.discord.com/invite/abc", "https://discord.gg#@evil.example", "https://discord.gg%2eevil.example/x", "https://t.me/x",
        "https://T.ME/x", "https://x.com/x", "https://mobile.X.com/x", "https://www.discord.gg/abc", "ipfs://", "https://a.b/",
    ];
    for l in links {
        for (kind, k) in [
            ("link", LinkKind::Website),
            ("image", LinkKind::Image),
            ("telegram", LinkKind::Telegram),
            ("twitter", LinkKind::Twitter),
            ("discord", LinkKind::Discord),
            ("website", LinkKind::Website),
            ("tokenomics", LinkKind::Tokenomics),
        ] {
            out.push_str(&format!("{kind}\t{}\t{}\n", hex(l), link(l, k)));
            cases += 1;
        }
    }
    let descs = [
        format!("a{}", "\u{0489}\u{0489}\u{05B0}".repeat(150)),
        format!("a{}", "\u{0301}\u{0301}\u{0591}".repeat(160)),
        format!("a{}", "\u{0E48}\u{0E48}\u{0EC8}".repeat(150)),
        format!("a{}", "\u{0EC8}".repeat(400)),
        format!("a{}", "\u{0489}".repeat(300)),
        "\u{16FE4}".repeat(50),
        "\u{1D159}".repeat(50),
        "\u{0378}".repeat(50),
        " \u{0301}\u{0301}".repeat(50),
        "\u{FFFD}".into(),
        "ok".into(),
    ];
    for d in &descs {
        out.push_str(&format!("description\t{}\t{}\n", hex(d), description_ok(d)));
        cases += 1;
    }
    let path = corpus_path();
    std::fs::write(&path, out).expect("write corpus");
    println!("G5 parity corpus: {cases} cases ({n_dict} dictionary spellings, {} names in all) written to {path}", names.len());
    // Without a dictionary on the machine the corpus is the attack lists and pairs only.
    assert!(cases > if n_dict > 0 { 1_000_000 } else { 100 });
}
