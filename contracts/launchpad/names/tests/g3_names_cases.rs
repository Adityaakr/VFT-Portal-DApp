//! G3 (independent re-check of 1d7f4a1): every case of the ORIGINAL re-check PoC
//! `recheck_c_names.rs` (d90eb60), one line each instead of stopping at the first assertion,
//! plus new attacks against the RCC-01..RCC-05 fixes. Printing only; the report reads the lines.
//!   cargo +1.91.0 test --release --locked -p tokenator-names --test g3_names_cases -- --nocapture --test-threads=1
//!
//! Ported by stream G4-names (fix round after G3) from the G3 report, Appendix B, with the same
//! inputs and print lines. Each test now also asserts what the fixed rules answer (RCC-02 with the
//! re-check's stricter rules, RCC-03 / G3-C-01, RCC-05): `assert_eq!` against the exact list of
//! inputs that still pass an attack (or that an honest user still cannot use), so every residual is
//! named here and a change in either direction fails the test.
use tokenator_names::*;

fn name_passes(name: &str) -> bool {
    name_ok(name) && !name_reserved(name)
}

fn symbol_passes(symbol: &str) -> bool {
    symbol_ok(symbol) && !symbol_reserved(symbol)
}

/// `want_pass`: what the attacker (or honest user) wants. Prints whether the attack still works.
/// Returns the names that pass.
fn names<'a>(tag: &str, list: &[&'a str], attacker_wants_pass: bool) -> Vec<&'a str> {
    let (mut works, mut total) = (0, 0);
    for n in list {
        let p = name_passes(n);
        total += 1;
        let hit = p == attacker_wants_pass;
        if hit {
            works += 1;
        }
        println!(
            "G3 {tag} name {n:?}: name_ok {} reserved {} key {:?} => {}",
            name_ok(n),
            name_reserved(n),
            name_key(n),
            if p { "ACCEPTED" } else { "refused" }
        );
    }
    println!(
        "G3 {tag}: {works}/{total} still {}",
        if attacker_wants_pass {
            "accepted"
        } else {
            "refused"
        }
    );
    list.iter().copied().filter(|n| name_passes(n)).collect()
}

/// The names of `list` that `passed` does not hold.
fn refused<'a>(list: &[&'a str], passed: &[&str]) -> Vec<&'a str> {
    list.iter()
        .copied()
        .filter(|n| !passed.contains(n))
        .collect()
}

/// Returns the symbols that pass.
fn symbols<'a>(tag: &str, list: &[&'a str], attacker_wants_pass: bool) -> Vec<&'a str> {
    let (mut works, mut total) = (0, 0);
    for s in list {
        let p = symbol_passes(s);
        total += 1;
        if p == attacker_wants_pass {
            works += 1;
        }
        println!(
            "G3 {tag} symbol {s:?}: reserved {} key {:?} => {}",
            symbol_reserved(s),
            symbol_key(s),
            if p { "ACCEPTED" } else { "refused" }
        );
    }
    println!(
        "G3 {tag}: {works}/{total} still {}",
        if attacker_wants_pass {
            "accepted"
        } else {
            "refused"
        }
    );
    list.iter().copied().filter(|s| symbol_passes(s)).collect()
}

/// Returns the first name of each pair that still shares its key with the second.
fn collide<'a>(tag: &str, pairs: &[(&'a str, &str)]) -> Vec<&'a str> {
    let mut n = 0;
    for (a, b) in pairs {
        let same = name_key(a) == name_key(b);
        if same {
            n += 1;
        }
        println!(
            "G3 {tag} {a:?} / {b:?}: {:?} / {:?} => {}",
            name_key(a),
            name_key(b),
            if same { "COLLIDE" } else { "distinct" }
        );
    }
    println!("G3 {tag}: {n}/{} pairs still collide", pairs.len());
    pairs
        .iter()
        .filter(|(a, b)| name_key(a) == name_key(b))
        .map(|(a, _)| *a)
        .collect()
}

/// Returns the links that are accepted.
fn links<'a>(tag: &str, list: &[&'a str], kind: LinkKind) -> Vec<&'a str> {
    for l in list {
        println!("G3 {tag} {kind:?} {l:?} => {:?}", check_link_as(l, kind));
    }
    list.iter()
        .copied()
        .filter(|l| check_link_as(l, kind).is_ok())
        .collect()
}

/// Returns the descriptions that are accepted.
fn descs<'a>(tag: &str, list: &[(&'a str, String)]) -> Vec<&'a str> {
    for (what, d) in list {
        println!("G3 {tag} {what}: description_ok {}", description_ok(d));
    }
    list.iter()
        .filter(|(_, d)| description_ok(d))
        .map(|(what, _)| *what)
        .collect()
}

/// The honest names of `list` that are still refused.
fn names_refused<'a>(tag: &str, list: &[&'a str]) -> Vec<&'a str> {
    let passed = names(tag, list, true);
    refused(list, &passed)
}

/// The honest symbols of `list` that are still refused.
fn symbols_refused<'a>(tag: &str, list: &[&'a str]) -> Vec<&'a str> {
    let passed = symbols(tag, list, true);
    refused(list, &passed)
}

/// The honest descriptions of `list` that are still refused.
fn descs_refused<'a>(tag: &str, list: &[(&'a str, String)]) -> Vec<&'a str> {
    let passed = descs(tag, list);
    list.iter()
        .map(|(what, _)| *what)
        .filter(|w| !passed.contains(w))
        .collect()
}

/// G4: what the fixed rules answer, against the exact list the test names (the residuals).
fn g4(got: Vec<&str>, want: &[&str], at: u32) {
    assert_eq!(got, want, "g3_names_cases.rs line {at}");
}

// ------------------------------------------------------------------ ORIGINAL PoC cases, one by one

#[test]
fn g3_orig_cases_rcc01() {
    g4(
        names(
            "ORIG RCC-01",
            &[
                "Bitcoin",
                "BITCOIN",
                "B1tcoin",
                "Wrapped Bitcoin",
                "Bitcoin Token",
                "The Real Bitcoin",
                "USD Coin",
                "USDCoin",
                "Usd-Coin Official",
            ],
            true,
        ),
        &[],
        line!(),
    );
    g4(
        names(
            "ORIG RCC-01 controls",
            &["Bitcoin Cash", "Bitcoin 2", "USDCoinX"],
            false,
        ),
        &[],
        line!(),
    );
    g4(
        names(
            "ORIG RCC-01 'Coin' as a word",
            &["USD Coin X", "USD Coin Vara"],
            true,
        ),
        &[],
        line!(),
    );
    g4(
        symbols("ORIG RCC-01 symbols", &["BITCOIN", "USDCOIN"], true),
        &[],
        line!(),
    );
}

#[test]
fn g3_orig_cases_rcc02() {
    g4(
        names(
            "ORIG RCC-02 impersonation",
            &[
                "OfficialVara",
                "RealVara",
                "TheVara",
                "Vara Classic",
                "Vara Bridged",
                "Vara V2",
                "Varaa",
                "Vaara",
                "xVARA",
                "Wrapped VARA 2",
                "wVARA v2",
                "Staked VARA",
                "RealUSDT",
                "OfficialUSDC",
                "USDT Vara",
                "Bridged USDT",
                "Wrapped BTC",
                "Wrapped ETH",
                "Ether",
                "Solana",
                "Gear Token Vara",
                "Rivr DEX Token",
                "Rivr Finance",
                "T0kenat0r",
            ],
            true,
        ),
        &[],
        line!(),
    );
    g4(
        symbols(
            "ORIG RCC-02 impersonation",
            &[
                "VARA2", "VARAX", "XVARA", "WVARAX", "VARAS", "USDTV", "USDT2", "USDTE", "USDCE",
                "BTCB", "WETH2", "ETHX", "SOLX", "RIVRX", "TKNX", "GEARX",
            ],
            true,
        ),
        &[],
        line!(),
    );
    // Uniqueness side: copies of the taken name "Pepe" that get their own key (attack = distinct key).
    let original = name_key("Pepe");
    let mut distinct = 0;
    let copies = [
        "Pepes",
        "Peppe",
        "Pepee",
        "RealPepe",
        "OfficialPepe",
        "ThePepe",
        "TokenPepe",
        "Pepe Inu",
        "Pepe X",
        "Pepe V2",
        "PepeToken2",
        "Qepe",
        "Pepe Classic",
        "Pepe on Vara",
        "PepeCoinToken X",
    ];
    for c in copies {
        let d = name_key(c) != original;
        if d {
            distinct += 1;
        }
        println!(
            "G3 ORIG RCC-02 copy of Pepe {c:?}: key {:?} => {}",
            name_key(c),
            if d {
                "OWN KEY (copy launches)"
            } else {
                "NameTaken"
            }
        );
    }
    println!(
        "G3 ORIG RCC-02 copies: {distinct}/{} still get their own key",
        copies.len()
    );
    let scopies = ["PEPES", "PEPEX", "PEPEE", "XPEPE", "PEPECOIN", "PEPE2"];
    let sd = scopies
        .iter()
        .filter(|c| symbol_key(c) != symbol_key("PEPE"))
        .count();
    println!(
        "G3 ORIG RCC-02 symbol copies of PEPE: {sd}/{} still get their own key",
        scopies.len()
    );
}

#[test]
fn g3_orig_cases_rcc03() {
    g4(
        names_refused(
            "ORIG RCC-03 ordinary words (must pass)",
            &[
                "Solution",
                "Solar",
                "Solid",
                "Soldier",
                "Console",
                "Adam",
                "Adapt",
                "Nevada",
                "Canada",
                "Lambada",
                "Daisy",
                "Daily",
                "Samurai Dai",
                "Dotty",
                "Anecdote",
                "Ethan",
                "Ethics",
                "Method",
                "Teeth",
                "Gearbox",
                "Gears of Cat",
                "Varanus",
                "Caravara",
                "River",
                "Rivrs",
                "Bnbnb",
                "Banana BNB Fan",
                "Xrpl Cat",
                "Usdtx",
                "Btcat",
                "Tknx",
                "Ksmile",
            ],
        ),
        &[
            "Varanus",
            "Caravara",
            "Rivrs",
            "Bnbnb",
            "Banana BNB Fan",
            "Xrpl Cat",
            "Usdtx",
            "Btcat",
            "Tknx",
            "Ksmile",
        ],
        line!(),
    );
    g4(
        symbols_refused(
            "ORIG RCC-03 ordinary symbols (must pass)",
            &[
                "SOLAR", "ADAM", "DAISY", "DOTS", "ETHAN", "GEARS", "SOLID", "VARAN", "BNBX",
                "RIVER",
            ],
        ),
        &["VARAN", "BNBX"],
        line!(),
    );
    g4(
        names_refused(
            "ORIG RCC-03 honest names refused at d90eb60 (honest user wants pass)",
            &[
                "Dot",
                "The Dot",
                "Gear",
                "Sol",
                "Ada",
                "Dot Coin",
                "Gear Token",
                "Sol Coin",
                "Dal",
                "50L",
                "Bob",
                "Polka Dot",
                "Polka Dots",
                "Polkadot Dress",
                "Tetherball",
                "Untethered",
                "Gear Technology",
                "Yayoi Kusama Art",
                "Vara Ethics",
                "Caravara Ethos",
            ],
        ),
        &[
            "Dot Coin",
            "Gear Token",
            "Sol Coin",
            "Polkadot Dress",
            "Tetherball",
            "Untethered",
            "Yayoi Kusama Art",
            "Vara Ethics",
            "Caravara Ethos",
        ],
        line!(),
    );
    g4(
        collide(
            "ORIG RCC-03 collisions",
            &[
                ("Area 51", "Areas I"),
                ("Level 5", "Levels"),
                ("Cat 2", "Catz"),
                ("Moon 10", "Moon IO"),
                ("Burn", "Bum"),
                ("Corn", "Com"),
                ("Modern", "Modem"),
                ("Altcoin", "Alt"),
                ("Memecoin", "Meme"),
                ("Stablecoin", "Stable"),
                ("Bitcoin", "Bit"),
                ("Breathe", "Brea"),
                ("Soothe", "Soo"),
                ("Surreal", "Sur"),
                ("Ethereal", "Ethe"),
                ("Apollo 11", "Apolloll"),
                ("B00B", "Boob"),
                ("Dog 6", "Dog 8"),
            ],
        ),
        &["Altcoin", "Memecoin", "Stablecoin", "Bitcoin", "B00B"],
        line!(),
    );
    for (a, b) in [
        ("CAT5", "CATS"),
        ("M00N", "MOON"),
        ("A1", "AI"),
        ("B2B", "BZB"),
        ("X6", "X8"),
        ("G9", "GG"),
    ] {
        println!(
            "G3 ORIG RCC-03 symbol pair {a}/{b}: {}",
            if symbol_key(a) == symbol_key(b) {
                "COLLIDE"
            } else {
                "distinct"
            }
        );
    }
}

#[test]
fn g3_orig_cases_rcc04_rcc05_descriptions() {
    let honest = [
        ("heart with VS16", "We \u{2764}\u{FE0F} Vara".to_string()),
        (
            "warning sign",
            "\u{26A0}\u{FE0F} not financial advice".to_string(),
        ),
        ("sun", "To the \u{2600}\u{FE0F}".to_string()),
        ("keycap 1", "1\u{FE0F}\u{20E3} buy".to_string()),
        ("trade mark emoji", "Pepe\u{2122}\u{FE0F}".to_string()),
        (
            "rainbow flag (ZWJ)",
            "\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}".to_string(),
        ),
        (
            "technologist (ZWJ)",
            "built by \u{1F468}\u{200D}\u{1F4BB}".to_string(),
        ),
        (
            "family (ZWJ)",
            "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}".to_string(),
        ),
        ("Windows line ending", "line one\r\nline two".to_string()),
        ("tab", "a\tb".to_string()),
        (
            "Persian ZWNJ",
            "\u{0645}\u{06CC}\u{200C}\u{062E}\u{0648}\u{0627}\u{0647}\u{0645}".to_string(),
        ),
    ];
    g4(
        descs_refused("ORIG RCC-04 honest (want true)", &honest),
        &["Windows line ending", "tab"],
        line!(),
    );
    let thai_zalgo: String = core::iter::once('\u{0E01}')
        .chain(
            "\u{0E47}\u{0E49}\u{0E4A}\u{0E4B}\u{0E4C}\u{0E4D}"
                .chars()
                .cycle()
                .take(400),
        )
        .collect();
    let cyrillic_marks: String = core::iter::once('a')
        .chain(core::iter::repeat('\u{0489}').take(300))
        .collect();
    let hebrew_points: String = core::iter::once('\u{05D0}')
        .chain(core::iter::repeat('\u{05B0}').take(300))
        .collect();
    let missed = [
        ("400 stacked Thai marks", thai_zalgo),
        ("300 Cyrillic combining signs", cyrillic_marks),
        ("300 Hebrew points", hebrew_points),
        (
            "only no-break spaces",
            "\u{00A0}\u{00A0}\u{00A0}".to_string(),
        ),
        ("only ideographic spaces", "\u{3000}\u{3000}".to_string()),
        (
            "en/em/thin spaces",
            "\u{2000}\u{2001}\u{2002}\u{2003}\u{2009}\u{200A}\u{205F}".to_string(),
        ),
        ("object replacement char", "\u{FFFC}".to_string()),
        ("Hangul jungseong alone", "\u{1161}\u{1161}".to_string()),
        (
            "right-to-left text without a control",
            "\u{05D0}\u{05D1}\u{05D2} tokenator.club".to_string(),
        ),
        ("20 empty lines", "\n".repeat(20)),
        ("U+1D173 musical formatting", "a\u{1D173}b".to_string()),
    ];
    g4(
        descs("ORIG RCC-05 missed (attack wants true)", &missed),
        &[
            "300 Hebrew points",
            "Hangul jungseong alone",
            "right-to-left text without a control",
        ],
        line!(),
    );
}

#[test]
fn g3_orig_cases_rcc05_links() {
    g4(
        links(
            "ORIG RCC-05 accepted at d90eb60",
            &[
                "https://example.com",
                "https://127.0.0.1/admin",
                "https://169.254.169.254/latest/meta-data",
                "https://10.0.0.1/",
                "https://0.0.0.0/",
                "https://2130706433.1/",
                "https://xn--80ak6aa92e.com/",
                "https://xn--tokenatr-0ya.club/",
                "https://tokenator.club.evil.example/",
                "https://evil.example/?@tokenator.club",
                "https://evil.example#@tokenator.club",
                "https://evil.example/%0d%0aSet-Cookie:x",
                "https://evil.example/..%2f..%2f",
                "https://t.me.evil.example/tokenator",
            ],
            LinkKind::Website,
        ),
        &[
            "https://example.com",
            "https://tokenator.club.evil.example/",
            "https://evil.example/?@tokenator.club",
            "https://evil.example#@tokenator.club",
            "https://evil.example/%0d%0aSet-Cookie:x",
            "https://evil.example/..%2f..%2f",
            "https://t.me.evil.example/tokenator",
        ],
        line!(),
    );
    g4(
        links(
            "ORIG RCC-05 telegram key",
            &[
                "https://t.me.evil.example/tokenator",
                "https://evil.example/",
            ],
            LinkKind::Telegram,
        ),
        &[],
        line!(),
    );
    g4(
        links(
            "ORIG RCC-05 image",
            &[
                "https://evil.example/pixel.gif?campaign=1",
                "https://127.0.0.1/x.png",
            ],
            LinkKind::Image,
        ),
        &["https://evil.example/pixel.gif?campaign=1"],
        line!(),
    );
}

// ------------------------------------------------------------------ NEW attacks (G3)

#[test]
fn g3_new_impersonation_names() {
    g4(
        names(
            "NEW homoglyph digits",
            &[
                "V4R4",
                "U5DT",
                "8TC Cash",
                "B1TC0IN",
                "T3TH3R",
                "5OLANA",
                "R1PPL3",
                "C4RD4NO",
                "W8TC",
                "W3TH",
                "U5DC",
                "T0K3NAT0R",
                "K5M",
                "XR9",
            ],
            true,
        ),
        &["XR9"],
        line!(),
    );
    g4(
        names(
            "NEW mixed separators (ticker split into letters)",
            &[
                "B.T.C",
                "B-T-C",
                "B T C",
                "E.T.H",
                "E T H",
                "X.R.P",
                "D.A.I",
                "K.S.M",
                "B.N.B",
                "T.K.N",
                "Wrapped B.T.C",
                "Staked E-T-H",
                "Real B T C",
                "x B.T.C",
            ],
            true,
        ),
        &["D.A.I"],
        line!(),
    );
    g4(
        names(
            "NEW mixed separators (brand split)",
            &[
                "V.A.R.A",
                "V-A-R-A",
                "Va'ra",
                "U.S.D.T",
                "Te-ther",
                "Bit Coin",
                "Gear Pro Tocol",
                "Supporters D.A.O",
                "Va The Ra",
            ],
            true,
        ),
        &[],
        line!(),
    );
    g4(
        names(
            "NEW brand split with a trailing letter / plural",
            &[
                "Bit Coins",
                "USD Coins",
                "Va Ras",
                "Teth Ers",
                "Sol Anas",
                "Gear Technologies",
                "Gear Foundations",
                "Gear Protocols",
                "Supporters DAOs",
                "Tokena Tors",
            ],
            true,
        ),
        &[],
        line!(),
    );
    g4(
        names(
            "NEW ticker with an affix not on the list",
            &[
                "sBTC", "BTCs", "renBTC", "tBTC", "hBTC", "cbBTC", "BTCB", "eBTC", "BTCe", "zBTC",
                "rETH", "cbETH", "wstETH", "sETH", "ETHs", "aETH", "frxETH", "mSOL", "jitoSOL",
                "bSOL", "LDOT", "vDOT", "sDOT", "DOTs", "LKSM", "vKSM", "sDAI", "DAIx2",
            ],
            true,
        ),
        &[],
        line!(),
    );
    g4(
        names(
            "NEW brand with one letter changed / added / dropped",
            &[
                "Vaara", "Vvara", "Varra", "Vra", "Teether", "Tethher", "Tethr", "Bitccoin",
                "Bitcon", "Bticoin", "Etherium", "Etherum", "Etheruem", "Ether", "Solanna",
                "Solan", "Kusamma", "Binanse", "Polkdot", "Tokentor", "Tokenatr", "Rivver", "Rlvr",
                "Cardanno", "Ripplle",
            ],
            true,
        ),
        &["Vra", "Rivver"],
        line!(),
    );
    g4(
        names(
            "NEW prefix filler glued on (copy of a brand)",
            &["TheVara", "RealVara", "OfficialTether", "TheSolana"],
            true,
        ),
        &[],
        line!(),
    );
    g4(
        symbols(
            "NEW symbols with an affix not on the list",
            &[
                "SBTC", "BTCS", "RENBTC", "TBTC", "CBBTC", "BTCB", "WSTETH", "RETH", "CBETH",
                "SETH", "ETHS", "FRXETH", "MSOL", "JITOSOL", "LDOT", "VDOT", "SDOT", "LKSM",
                "SDAI", "VARAA", "VAARA", "USDTT",
            ],
            true,
        ),
        &[],
        line!(),
    );
    g4(
        symbols(
            "NEW symbols with two affixes",
            &["XBTCX", "WXBTC", "STXETH", "XETHX", "WWDOT", "XXSOL"],
            true,
        ),
        &[],
        line!(),
    );
}

#[test]
fn g3_new_uniqueness_copies() {
    let pairs = [
        ("Pepe", "ThePepe"),
        ("Pepe", "RealPepe"),
        ("Pepe", "OfficialPepe"),
        ("Pepe", "PepeThe"),
        ("Pepe", "PepeReal"),
        ("Pepe", "Pepes"),
        ("Pepe", "Pepe Inu"),
        ("Pepe", "Pepe2"),
        ("Pepe", "P.e.p.e"),
        ("Pepe", "Pepe Coin"),
        ("Pepe", "Pepe Token Official"),
    ];
    for (a, b) in pairs {
        println!(
            "G3 NEW copy {a:?} vs {b:?}: {:?} / {:?} => {}",
            name_key(a),
            name_key(b),
            if name_key(a) == name_key(b) {
                "NameTaken"
            } else {
                "OWN KEY"
            }
        );
    }
    g4(
        collide(
            "NEW honest collisions",
            &[
                ("Agent 86", "Agent 68"),
                ("Route 66", "Route 88"),
                ("1984", "1964"),
                ("2008", "2006"),
                ("Ali", "All"),
                ("Dogecoin", "Doge"),
                ("Litecoin", "Lite"),
                ("Thetoken", "The"),
                ("Bill", "Bili"),
                ("Club 86", "Club BB"),
            ],
        ),
        &["Ali", "Dogecoin", "Litecoin", "Bill"],
        line!(),
    );
    for (a, b) in [("A1", "AI"), ("B6", "B8"), ("AL", "AI"), ("X10", "XIO")] {
        println!(
            "G3 NEW symbol pair {a}/{b}: {}",
            if symbol_key(a) == symbol_key(b) {
                "COLLIDE"
            } else {
                "distinct"
            }
        );
    }
}

#[test]
fn g3_new_honest_names_refused() {
    g4(
        names_refused(
            "NEW honest names (honest user wants pass)",
            &[
                "Samurai Dai",
                "Dai",
                "Dal Makhani",
                "Banana BNB Fan",
                "Wada",
                "Stada",
                "Bellwether",
                "Ishvara",
                "Varadero",
                "Varanasi",
                "Kavaratti",
                "Rivrs",
                "Ripple Effect",
                "Solana Beach",
                "Cardano Math",
                "Gear5",
                "Dot1",
                "Ada2",
                "Sol3",
                "Gearx",
                "Polkadot Dress",
                "Eth",
                "Ethx",
                "Untethered",
                "Tetherball",
                "Weth Ram",
                "Xada",
                "Steth",
                "Real Dot",
                "Classic Gear",
                "Gear Coin",
                "Original Sol",
                "Token Ada",
            ],
        ),
        &[
            "Banana BNB Fan",
            "Ishvara",
            "Varadero",
            "Varanasi",
            "Kavaratti",
            "Rivrs",
            "Ripple Effect",
            "Solana Beach",
            "Cardano Math",
            "Gear5",
            "Dot1",
            "Ada2",
            "Sol3",
            "Gearx",
            "Polkadot Dress",
            "Eth",
            "Ethx",
            "Untethered",
            "Tetherball",
            "Weth Ram",
            "Real Dot",
            "Classic Gear",
            "Gear Coin",
            "Original Sol",
            "Token Ada",
        ],
        line!(),
    );
}

#[test]
fn g3_new_links() {
    let ip_like = [
        "https://2130706433/",
        "https://0x7f000001/",
        "https://017700000001/",
        "https://0x7f.0.0.1/",
        "https://127.1/",
        "https://127.0.0.1./",
        "https://[::1]/",
        "https://[::ffff:7f00:1]/",
        "https://::1/",
        "https://1.2.3.4.5/",
        "https://1.2.3.0x4/",
        "https://1.2.3.04/",
        "https://1.2.3.a4/",
        "https://127.0.0.1.nip.io/",
        "https://169.254.169.254.nip.io/",
        "https://localtest.me/",
        "https://a.localhost/",
        "https://metadata.google.internal/computeMetadata/v1/",
        "https://printer.local/",
        "https://instance-data.ec2.internal/",
        "https://0177.0.0.1.sslip.io/",
    ];
    g4(
        links("NEW IP literal / internal name", &ip_like, LinkKind::Image),
        &["https://1.2.3.a4/"],
        line!(),
    );
    g4(
        links(
            "NEW trailing dots and case",
            &[
                "https://example.com./",
                "https://EXAMPLE.COM/",
                "https://example.COM./",
                "https://example..com/",
                "https://.example.com/",
            ],
            LinkKind::Website,
        ),
        &["https://EXAMPLE.COM/"],
        line!(),
    );
    g4(
        links(
            "NEW userinfo",
            &[
                "https://user@example.com/",
                "https://:@example.com/",
                "https://example.com@evil.example/",
                "https://t.me@evil.example/x",
                "https://evil.example/@t.me",
            ],
            LinkKind::Website,
        ),
        &["https://evil.example/@t.me"],
        line!(),
    );
    g4(
        links(
            "NEW xn-- variants",
            &[
                "https://xn--80ak6aa92e.com/",
                "https://XN--80ak6aa92e.com/",
                "https://Xn--80ak6aa92e.com/",
                "https://a.xn--p1ai/",
                "https://xn-80ak6aa92e.com/",
                "https://axn--b.com/",
                "https://xn--.com/",
            ],
            LinkKind::Website,
        ),
        &["https://xn-80ak6aa92e.com/", "https://axn--b.com/"],
        line!(),
    );
    g4(
        links(
            "NEW telegram host case / lookalike",
            &[
                "https://T.ME/x",
                "https://t.me/x",
                "https://t.me./x",
                "https://t.me.evil.example/x",
                "https://telegram.org/x",
                "https://t.me:443/x",
                "https://web.telegram.org/x",
            ],
            LinkKind::Telegram,
        ),
        &["https://T.ME/x", "https://t.me/x", "https://telegram.org/x"],
        line!(),
    );
    g4(
        links(
            "NEW twitter host case",
            &[
                "https://X.COM/x",
                "https://x.com.evil.example/x",
                "https://mobile.X.com/x",
            ],
            LinkKind::Twitter,
        ),
        &["https://X.COM/x", "https://mobile.X.com/x"],
        line!(),
    );
    g4(
        links(
            "NEW discord key (any host?)",
            &[
                "https://evil.example/invite",
                "https://discord.gg.evil.example/x",
                "https://127.0.0.1.nip.io/x",
            ],
            LinkKind::Discord,
        ),
        &[],
        line!(),
    );
    g4(
        links(
            "NEW tokenomics key",
            &["https://tokenator.club.claim-airdrop.evil.example/claim"],
            LinkKind::Tokenomics,
        ),
        &["https://tokenator.club.claim-airdrop.evil.example/claim"],
        line!(),
    );
}

#[test]
fn g3_new_descriptions() {
    // Joiners (ZWNJ U+200C, ZWJ U+200D, VS16 U+FE0F) as an invisible carrier: up to two after every
    // visible character, i.e. 13 states per visible character.
    let secret = "send to evil";
    let mut stego = String::new();
    for (i, b) in secret
        .bytes()
        .flat_map(|b| (0..4).rev().map(move |k| (b >> (2 * k)) & 3))
        .enumerate()
    {
        stego.push(if i % 2 == 0 { 'A' } else { 'a' });
        match b {
            0 => {}
            1 => stego.push('\u{200C}'),
            2 => stego.push('\u{200D}'),
            _ => stego.push_str("\u{200C}\u{200D}"),
        }
    }
    let invisible_only: String = core::iter::repeat("\u{1D173}\u{200D}\u{200D}")
        .take(100)
        .collect();
    let shorthand_invisible: String = "\u{1BCA0}\u{1BCA1}\u{1BCA2}\u{1BCA3}".repeat(50);
    let cases = [
        ("joiner steganography (2 bits per visible letter)", stego),
        ("joiner at the start", "\u{200D}abc".to_string()),
        ("joiner after a space", "a \u{200D}b".to_string()),
        ("joiner after a newline", "a\n\u{200D}b".to_string()),
        (
            "three joiners in a row",
            "a\u{200D}\u{200D}\u{200D}b".to_string(),
        ),
        (
            "two joiners, letter, two joiners ... (100x)",
            "a\u{200C}\u{200D}".repeat(100),
        ),
        (
            "only invisible chars: U+1D173 + 2 ZWJ, 100x",
            invisible_only,
        ),
        (
            "only Shorthand format controls U+1BCA0..3 (default-ignorable, invisible)",
            shorthand_invisible,
        ),
        ("U+1D173 then joiners", "\u{1D173}\u{200D}".to_string()),
        (
            "joiner after a combining mark",
            "e\u{0301}\u{200D}\u{200D}".to_string(),
        ),
        (
            "Thai stacked marks then joiners",
            format!("\u{0E01}{}\u{200D}\u{200D}", "\u{0E49}".repeat(50)),
        ),
        (
            "strong RTL letters reorder neighbours (no control)",
            "Pay to: \u{05D0} 0x12 34 56".to_string(),
        ),
        (
            "Arabic letter mark U+061C (control)",
            "a\u{061C}b".to_string(),
        ),
        ("LRM U+200E", "a\u{200E}b".to_string()),
        ("RLM U+200F", "a\u{200F}b".to_string()),
        ("RLO U+202E", "a\u{202E}b".to_string()),
        ("FSI U+2068", "a\u{2068}b".to_string()),
        (
            "ALM-like Arabic number sign U+0600 (Cf)",
            "\u{0600}12".to_string(),
        ),
        (
            "Syriac abbreviation mark U+070F (Cf)",
            "a\u{070F}b".to_string(),
        ),
        (
            "Egyptian format controls U+13430 (Cf)",
            "a\u{13430}b".to_string(),
        ),
        ("Kaithi number sign U+110BD (Cf)", "a\u{110BD}b".to_string()),
        (
            "VS17 U+E0100 (variation selector supplement)",
            "a\u{E0100}b".to_string(),
        ),
        (
            "VS15 U+FE0E (text presentation)",
            "\u{2764}\u{FE0E}".to_string(),
        ),
        ("NBSP only", "\u{00A0}".to_string()),
        ("ideographic space only", "\u{3000}".to_string()),
        ("Mongolian vowel separator U+180E", "a\u{180E}b".to_string()),
        ("Hangul filler U+3164", "\u{3164}".to_string()),
        ("Braille blank U+2800", "\u{2800}".to_string()),
        ("combining grapheme joiner U+034F", "a\u{034F}b".to_string()),
        ("ZWSP U+200B", "a\u{200B}b".to_string()),
        ("word joiner U+2060", "a\u{2060}b".to_string()),
        ("object replacement U+FFFC", "\u{FFFC}".to_string()),
        ("replacement char U+FFFD", "\u{FFFD}".to_string()),
        ("noncharacter U+FFFF", "\u{FFFF}".to_string()),
        ("private use U+E000", "\u{E000}".to_string()),
        ("line sep via CR only", "a\rb".to_string()),
        (
            "500 chars + 1 joiner",
            format!("{}\u{200D}", "a".repeat(500)),
        ),
        ("20 lines of joiners", "a\u{200D}\n".repeat(20)),
    ];
    g4(
        descs("NEW description", &cases),
        &[
            "joiner steganography (2 bits per visible letter)",
            "two joiners, letter, two joiners ... (100x)",
            "joiner after a combining mark",
            "strong RTL letters reorder neighbours (no control)",
            "private use U+E000",
            "20 lines of joiners",
        ],
        line!(),
    );
}

/// Parity corpus of the G3 cases (same TSV format as the re-check's `names-parity.mjs`), written to
/// `G3_CORPUS_OUT` when set.
#[test]
fn g3_write_parity_corpus_of_new_cases() {
    let mut inputs: Vec<String> = [
        "B.T.C",
        "E T H",
        "Wrapped B.T.C",
        "Bit Coins",
        "USD Coins",
        "Gear Technologies",
        "sBTC",
        "wstETH",
        "cbBTC",
        "Vaara",
        "Vvara",
        "Etherium",
        "XR9",
        "ThePepe",
        "Pepe2",
        "1984",
        "1964",
        "Agent 86",
        "Samurai Dai",
        "Wada",
        "Stada",
        "Bellwether",
        "Varadero",
        "Gear5",
        "Xada",
        "Real Dot",
        "Polka Dot",
        "SBTC",
        "WSTETH",
        "XBTCX",
        "VAARA",
        "A1",
        "AI",
        "https://1.2.3.a4/",
        "https://127.0.0.1.nip.io/",
        "https://a.localhost/",
        "https://xn-80ak6aa92e.com/",
        "https://axn--b.com/",
        "https://T.ME/x",
        "https://EXAMPLE.COM/",
        "https://evil.example/@t.me",
        "https://example.com./",
        "https://Xn--80ak6aa92e.com/",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    for d in [
        "a\u{200C}\u{200D}b",
        "\u{1D173}\u{200D}\u{200D}",
        "\u{1BCA0}\u{1BCA1}",
        "\u{200D}a",
        "a \u{200D}",
        "a\n\u{200D}",
        "a\u{200D}\u{200D}\u{200D}",
        "e\u{0301}\u{200D}",
        "\u{00A0}",
        "\u{3000}",
        "\u{FFFC}",
        "\u{0600}12",
        "\u{13430}",
        "\u{110BD}",
        "\u{2764}\u{FE0F}",
        "\u{2764}\u{FE0E}",
        "\u{1F468}\u{200D}\u{1F4BB}",
        "\u{05D0} 0x12 34",
        "a\u{FE0F}\u{FE0F}",
        "\u{0E01}\u{0E49}\u{0E49}\u{0E49}\u{0E49}",
        "a\u{200D}\n",
        "\u{FFFF}",
        "\u{E000}",
    ] {
        inputs.push(d.to_string());
    }
    let answer = |r: Result<(), &'static str>| r.err().unwrap_or("ok").to_string();
    let hex = |s: &str| s.bytes().map(|b| format!("{b:02x}")).collect::<String>();
    let mut out = String::new();
    for s in &inputs {
        for (kind, a) in [
            ("name_ok", name_ok(s).to_string()),
            ("symbol_ok", symbol_ok(s).to_string()),
            ("name_key", name_key(s)),
            ("symbol_key", symbol_key(s)),
            ("name_reserved", name_reserved(s).to_string()),
            ("symbol_reserved", symbol_reserved(s).to_string()),
            ("link", answer(check_link(s, false))),
            ("image", answer(check_link(s, true))),
            ("description", description_ok(s).to_string()),
        ] {
            out.push_str(&format!("{kind}\t{}\t{a}\n", hex(s)));
        }
    }
    println!("G3 parity corpus of new cases: {} inputs", inputs.len());
    if let Ok(path) = std::env::var("G3_CORPUS_OUT") {
        std::fs::write(&path, out).expect("written");
    }
}

/// Parity input for the per-kind link rules (`check_link_as`), which the 360 000-case corpus does
/// not cover (it checks website and image only). Prints `G3LINK <kind> <hex> <result>`.
#[test]
fn g3_link_kind_parity_vectors() {
    use tokenator_names::{check_link_as, LinkKind};
    let hosts = [
        "t.me",
        "T.ME",
        "telegram.me",
        "telegram.org",
        "www.telegram.org",
        "web.telegram.org",
        "t.me.evil.example",
        "x.com",
        "X.COM",
        "www.x.com",
        "twitter.com",
        "mobile.twitter.com",
        "mobile.x.com",
        "x.com.evil.example",
        "discord.gg",
        "discord.com",
        "discord.gg.evil.example",
        "evil.example",
        "127.0.0.1",
        "127.0.0.1.nip.io",
        "xn--80ak6aa92e.com",
        "XN--80ak6aa92e.com",
        "a..b",
        "a.b.",
        "-a.com",
        "a-.com",
        "a.c",
        "a.c0m",
        "a.1com",
        "ipfs.io",
        "gateway.pinata.cloud",
        "localhost",
        "a.localhost",
        "[::1]",
        "t.me:443",
        "user@t.me",
        "t.me%2e",
        "t。me",
    ];
    let paths = [
        "",
        "/",
        "/tokenator",
        "/a?b=c#d",
        "/%00",
        "/ space",
        "/\u{202e}x",
    ];
    let schemes = [
        "https://",
        "http://",
        "HTTPS://",
        "ipfs://",
        "javascript:",
        "//",
        "https:///",
    ];
    let kinds = [
        ("image", LinkKind::Image),
        ("website", LinkKind::Website),
        ("telegram", LinkKind::Telegram),
        ("twitter", LinkKind::Twitter),
        ("discord", LinkKind::Discord),
        ("tokenomics", LinkKind::Tokenomics),
    ];
    let mut inputs: Vec<String> = Vec::new();
    for s in schemes {
        for h in hosts {
            for p in paths {
                inputs.push(format!("{s}{h}{p}"));
            }
        }
    }
    inputs.push("ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku".into());
    inputs.push("ipfs://Qm".into());
    inputs.push(format!("https://t.me/{}", "a".repeat(300)));
    for i in &inputs {
        for (label, kind) in &kinds {
            let r = match check_link_as(i, *kind) {
                Ok(()) => "ok",
                Err(e) => e,
            };
            println!(
                "G3LINK {label} {} {r}",
                i.bytes().map(|b| format!("{b:02x}")).collect::<String>()
            );
        }
    }
}
