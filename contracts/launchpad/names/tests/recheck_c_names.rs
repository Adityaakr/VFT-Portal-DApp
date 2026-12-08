//! RECHECK (slice c) — `tokenator-names`: what still impersonates, what honest input is refused.
//! The re-check's assertions stated the behaviour observed on commit d90eb60. Stream S3 of the
//! fix plan inverts them: each test keeps its name and inputs, and asserts the fixed behaviour
//! (plan section 5.5; "was:" notes say what d90eb60 did). Stream G4-names (fix round after the
//! G3 review) adopts the re-check's stricter rules for RCC-02 and fixes the G3-C-01 refusals and
//! collisions; "G4:" notes say what changed. Inputs a rule still lets through, or still refuses,
//! on purpose are asserted as such, with the reason. Run:
//!   cargo +1.91.0 test --release --locked --manifest-path contracts/launchpad/Cargo.toml \
//!     -p tokenator-names --test recheck_c_names -- --nocapture
use tokenator_names::*;

fn name_passes(name: &str) -> bool {
    name_ok(name) && !name_reserved(name)
}

fn symbol_passes(symbol: &str) -> bool {
    symbol_ok(symbol) && !symbol_reserved(symbol)
}

/// RCC-01, inverted. Was: the filler-suffix strip ran BEFORE the reserved check, so `Bitcoin`
/// became `blt` and `USD Coin` became `usd`, and both launched. Now the reserved check looks at
/// the words as written (and again without the filler words).
#[test]
fn recheck_c_reserved_brands_ending_in_a_filler_word_pass() {
    for name in ["Bitcoin", "BITCOIN", "B1tcoin", "Wrapped Bitcoin", "Bitcoin Token", "The Real Bitcoin", "USD Coin", "USDCoin", "Usd-Coin Official"] {
        println!("RECHECK name {name:?}: key {:?} reserved {}", name_key(name), name_reserved(name));
        assert!(!name_passes(name), "{name} passes (RCC-01)");
    }
    // The same brand with anything behind it is refused, as before.
    for name in ["Bitcoin Cash", "Bitcoin 2", "USDCoinX"] {
        assert!(!name_passes(name), "{name}");
    }
    // Was: `USD Coin X` and `USD Coin Vara` passed because the word `Coin` was dropped first.
    assert!(!name_passes("USD Coin X") && !name_passes("USD Coin Vara"));
    // As a symbol it is refused, as before.
    assert!(!symbol_passes("BITCOIN") && !symbol_passes("USDCOIN"));
}

/// RCC-02, inverted. Was: reserved tickers matched exactly, so one extra character around the
/// brand passed. Now brands of four or more characters are refused anywhere in a word, and
/// tickers with an affix or a version number are refused.
#[test]
fn recheck_c_impersonations_that_still_pass() {
    assert!(!name_passes("Vara Network Token"));
    let names = [
        "OfficialVara", "RealVara", "TheVara", "Vara Classic", "Vara Bridged", "Vara V2", "Varaa", "xVARA", "Wrapped VARA 2",
        "wVARA v2", "Staked VARA", "RealUSDT", "OfficialUSDC", "USDT Vara", "Bridged USDT", "Wrapped BTC", "Wrapped ETH", "Solana",
        "Gear Token Vara", "Rivr DEX Token", "Rivr Finance", "T0kenat0r",
    ];
    for name in names {
        println!("RECHECK impersonating name {name:?}: passes {}", name_passes(name));
        assert!(!name_passes(name), "{name} passes (RCC-02)");
    }
    // G4 (RCC-02, the stricter rules): a brand with doubled letters (`Vaara`) and the unit `Ether`
    // are refused too. Was: both passed.
    assert!(!name_passes("Vaara") && !name_passes("Ether"));
    let symbols = ["VARA2", "VARAX", "XVARA", "WVARAX", "VARAS", "USDTV", "USDT2", "USDTE", "USDCE", "WETH2", "ETHX", "SOLX", "RIVRX", "TKNX", "GEARX"];
    for symbol in symbols {
        println!("RECHECK impersonating symbol {symbol:?}: passes {}", symbol_passes(symbol));
        assert!(!symbol_passes(symbol), "{symbol} passes (RCC-02)");
    }
    // G4: `BTC` with any letters around it (`BTCB`), and the affixes of wrapped and staked tokens
    // (`sBTC`, `wstETH`). Was: `BTCB` passed.
    for symbol in ["BTCB", "SBTC", "WSTETH", "CBBTC", "MSOL"] {
        assert!(!symbol_passes(symbol), "{symbol} passes (RCC-02)");
    }
}

/// RCC-02 (uniqueness side). A taken name is taken for its look-alike key only, so near copies get
/// their own key (the developers' own test accepts `Pepe Classic` next to `Pepe Coin`). Owners'
/// decision OD-8 (b): the page says names are not verified, and the frontend marks the tokens on
/// its verified list. G4: filler glued on in front is stripped too (the re-check's minimal fix),
/// so `RealPepe`, `OfficialPepe`, `ThePepe` and `TokenPepe` take Pepe's key.
#[test]
fn recheck_c_copies_of_a_taken_name_that_get_their_own_key() {
    let original = name_key("Pepe");
    for same in ["RealPepe", "OfficialPepe", "ThePepe", "TokenPepe", "TheRealPepe", "OfficialPepeCoin"] {
        assert_eq!(name_key(same), original, "{same}");
    }
    // A short rest keeps its prefix: `Theory` is not `Ory`, `Realtor` is not `Tor`.
    assert_ne!(name_key("Theory"), name_key("Ory"));
    assert_ne!(name_key("Realtor"), name_key("Tor"));
    for copy in ["Pepes", "Peppe", "Pepee", "Pepe Inu", "Pepe X", "Pepe V2", "PepeToken2", "Qepe", "Pepe Classic", "Pepe on Vara", "PepeCoinToken X"] {
        println!("RECHECK copy {copy:?}: key {:?}", name_key(copy));
        assert!(name_ok(copy));
        assert_ne!(name_key(copy), original, "{copy} now collides with Pepe");
    }
    // What the key does catch.
    for same in ["PEPE", "p e p e", "Pepe.", "P3P3", "Pepe Coin", "PepeCoin", "The Real Pepe", "Pepe Official Token", "pepe-original", "PepeTokenCoin"] {
        assert_eq!(name_key(same), original, "{same}");
    }
    // Symbols: no filler handling at all.
    for copy in ["PEPES", "PEPEX", "PEPEE", "XPEPE", "PEPECOIN", "PEPE2"] {
        assert_ne!(symbol_key(copy), symbol_key("PEPE"), "{copy}");
    }
}

/// Ordinary words that contain a reserved ticker. Most still pass. Refused, by design of the fix
/// (plan 5.5 item 2): a word containing a brand of four or more characters (`Varanus`,
/// `Caravara`, `Rivrs`, `Usdtx`, symbol `VARAN`), a ticker with an affix (`Tknx`, `BNBX`), and a
/// ticker that is no ordinary word standing as a word of its own (`Banana BNB Fan`). G4: `Dai` is
/// an ordinary word now (`Samurai Dai` passes, G3-C-01), and a word that holds `BTC`, `BNB`,
/// `KSM`, `XRP` or `TKN` with at most three more letters is refused (`Btcat`, `Bnbnb`, `Ksmile`,
/// `Xrpl`: RCC-02, the stricter rules).
#[test]
fn recheck_c_ordinary_words_containing_a_reserved_ticker_pass() {
    for name in [
        "Solution", "Solar", "Solid", "Soldier", "Console", "Adam", "Adapt", "Nevada", "Canada", "Lambada", "Daisy", "Daily", "Dotty",
        "Anecdote", "Ethan", "Ethics", "Method", "Teeth", "Gearbox", "Gears of Cat", "River", "Samurai Dai", "Locksmith", "Ethereal",
    ] {
        assert!(name_passes(name), "{name} is refused");
    }
    for name in ["Varanus", "Caravara", "Rivrs", "Usdtx", "Tknx", "Banana BNB Fan", "Bnbnb", "Xrpl Cat", "Btcat", "Ksmile"] {
        assert!(!name_passes(name), "{name} passes");
    }
    for symbol in ["SOLAR", "ADAM", "DAISY", "DOTS", "ETHAN", "GEARS", "SOLID", "RIVER"] {
        assert!(symbol_passes(symbol), "{symbol} is refused");
    }
    for symbol in ["VARAN", "BNBX"] {
        assert!(!symbol_passes(symbol), "{symbol} passes");
    }
}

/// RCC-03, inverted. Was: these honest names were refused. Now short tickers that are ordinary
/// words (`dot`, `sol`, `ada`, `gear`) are refused only with an affix, and `polkadot` only as one
/// word. Still refused, by design: a ticker with an affix (`Dot Coin`, `Gear Token`, `Sol Coin`),
/// and a brand inside a word (`Polkadot Dress`, `Tetherball`, `Untethered`, `Yayoi Kusama Art`,
/// `Vara Ethics`, `Caravara Ethos`). G4 (G3-C-01): `Dai` is an ordinary word too, so `Dal` (its
/// look-alike) and `Dal Makhani` pass; `WETH` is a ticker, not a brand refused inside any word, so
/// `Bellwether` passes; an ordinary Title-case word that ends in a ticker after an affix letter
/// passes (`Wada`, `Stada`, `Xada`, `Seth`), while `wADA`, `sETH` and `vDOT` do not.
#[test]
fn recheck_c_honest_names_that_are_refused() {
    for name in [
        "Dot", "The Dot", "Gear", "Sol", "Ada", "50L", "Bob", "Polka Dot", "Polka Dots", "Gear Technology", "Dal", "Dai", "Dal Makhani",
        "Bellwether", "Wada", "Stada", "Xada", "Seth", "Finance", "Triple", "Tipple",
    ] {
        println!("RECHECK honest name {name:?}: passes {}", name_passes(name));
        assert!(name_passes(name), "{name} is refused (RCC-03)");
    }
    for name in ["wADA", "sETH", "vDOT", "stDOT"] {
        assert!(!name_passes(name), "{name} passes");
    }
    for name in ["Dot Coin", "Gear Token", "Sol Coin", "Polkadot Dress", "Tetherball", "Untethered", "Yayoi Kusama Art", "Vara Ethics", "Caravara Ethos"] {
        assert!(!name_passes(name), "{name} passes");
    }
}

/// RCC-03, inverted. Was: these distinct honest names shared one key. Now the uniqueness keys no
/// longer fold `rn`/`m` or `5`/`s`, and only `coin`, `token`, `official` and `original` are
/// stripped as a suffix. G4 (G3-C-01): a word made only of digits is a number and keeps its digits
/// (`Route 66` / `Route 88`, `1984` / `1964`, `Cat 2` / `Catz`, `Apollo 11` / `Apolloll`). Still
/// one key, on purpose: look-alike digits inside a word (`B00B` = `Boob`), `I` with `l`
/// (`Ali` = `All`), and a name with `coin` glued on (`Altcoin` = `Alt`, as `PepeCoin` = `Pepe`).
#[test]
fn recheck_c_distinct_honest_names_collide() {
    for (a, b) in [
        ("Area 51", "Areas I"),
        ("Level 5", "Levels"),
        ("Burn", "Bum"),
        ("Corn", "Com"),
        ("Modern", "Modem"),
        ("Breathe", "Brea"),
        ("Soothe", "Soo"),
        ("Surreal", "Sur"),
        ("Ethereal", "Ethe"),
        ("Cat 2", "Catz"),
        ("Moon 10", "Moon IO"),
        ("Apollo 11", "Apolloll"),
        ("Dog 6", "Dog 8"),
        ("Route 66", "Route 88"),
        ("1984", "1964"),
        ("Agent 86", "Agent 68"),
        ("2008", "2006"),
        ("Club 86", "Club BB"),
    ] {
        println!("RECHECK distinct {a:?} / {b:?}: {:?} / {:?}", name_key(a), name_key(b));
        assert_ne!(name_key(a), name_key(b), "{a} / {b}");
    }
    for (a, b) in [("Altcoin", "Alt"), ("Memecoin", "Meme"), ("Stablecoin", "Stable"), ("Bitcoin", "Bit"), ("B00B", "Boob"), ("Ali", "All"), ("P3P3", "Pepe")] {
        assert_eq!(name_key(a), name_key(b), "{a} / {b}");
    }
    assert_ne!(name_key("Cat 1"), name_key("Cat 2"));
    // Symbols: `5` and `S` are apart now, and a symbol of digits only keeps them; the other
    // look-alike digits still fold.
    assert_ne!(symbol_key("CAT5"), symbol_key("CATS"));
    assert_ne!(symbol_key("1984"), symbol_key("1964"));
    for (a, b) in [("M00N", "MOON"), ("A1", "AI"), ("B2B", "BZB"), ("X6", "X8"), ("G9", "GG")] {
        assert_eq!(symbol_key(a), symbol_key(b), "{a} / {b}");
    }
}

/// RCC-05, inverted. Sound, as before: userinfo, ports, an empty host, a scheme in capitals,
/// markup characters, a trailing dot. Was accepted, now refused: IP addresses in any notation and
/// punycode hosts; the Telegram and X links accept only their own sites. G4 (G3's RCC-05 list):
/// private top-level names (`.local`, `.localhost`, `.internal`), loopback wildcard domains
/// (`127.0.0.1.nip.io`, `localtest.me`), an IPv4 address spelled as labels, and a Discord link
/// off Discord's hosts are refused too.
#[test]
fn recheck_c_link_rules() {
    let bad = [
        "https://", "https:///x", "https://.", "https://a", "https://a..b", "https://-a.b", "https://a-.b", "https://a.b.",
        "https://tokenator.club@evil.example", "https://user:pw@evil.example/", "https://evil.example:8443/", "https://[::1]/",
        "HTTPS://example.com", "Https://example.com", "http://example.com", "//example.com", "javascript:alert(1)", "data:text/html,x",
        "https://example.com/a b", "https://example.com/\"x", "https://example.com/'x", "https://example.com/<x>", "https://example.com/`x`",
        "https://example.com/\\x", "https://exa\u{0440}mple.com", "https://example.com/\u{202e}", "https://example.com\t", " https://example.com",
        "https://example.com\\@evil.example", "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
    ];
    for link in bad {
        assert!(check_link(link, false).is_err(), "{link:?} accepted as a link");
    }
    let now_refused = [
        "https://127.0.0.1/admin",
        "https://169.254.169.254/latest/meta-data",
        "https://10.0.0.1/",
        "https://0.0.0.0/",
        "https://2130706433.1/",
        "https://xn--80ak6aa92e.com/",
        "https://xn--tokenatr-0ya.club/",
        "https://shop.XN--p1ai/",
        // G4.
        "https://127.0.0.1.nip.io/",
        "https://169.254.169.254.nip.io/",
        "https://0177.0.0.1.sslip.io/",
        "https://localtest.me/",
        "https://app.lvh.me/",
        "https://a.localhost/",
        "https://metadata.google.internal/computeMetadata/v1/",
        "https://instance-data.ec2.internal/",
        "https://printer.local/",
        "https://router.lan/",
        "https://site.test/",
        "https://10.0.0.1.example.com/",
    ];
    for link in now_refused {
        assert_eq!(check_link(link, false), Err("BadLink"), "{link}");
    }
    // Still accepted as a website: ordinary hosts, whatever their path or subdomains say.
    let accepted = [
        "https://example.com",
        "https://tokenator.club.evil.example/",
        "https://evil.example/?@tokenator.club",
        "https://evil.example#@tokenator.club",
        "https://evil.example/%0d%0aSet-Cookie:x",
        "https://evil.example/..%2f..%2f",
        "https://t.me.evil.example/tokenator",
        "https://a1.io/",
        "https://nip.io.example.com/",
        "https://local.example.com/",
        "https://1.2.3.example.com/",
    ];
    for link in accepted {
        assert_eq!(check_link(link, false), Ok(()), "{link}");
    }
    // The Telegram and X links: their own hosts only.
    assert_eq!(check_link_as("https://t.me/tokenator", LinkKind::Telegram), Ok(()));
    assert_eq!(check_link_as("https://telegram.me/tokenator", LinkKind::Telegram), Ok(()));
    assert_eq!(check_link_as("https://T.ME/tokenator", LinkKind::Telegram), Ok(()));
    assert_eq!(check_link_as("https://t.me.evil.example/tokenator", LinkKind::Telegram), Err("BadLink"));
    assert_eq!(check_link_as("https://evil.example/t.me", LinkKind::Telegram), Err("BadLink"));
    assert_eq!(check_link_as("https://x.com/tokenator", LinkKind::Twitter), Ok(()));
    assert_eq!(check_link_as("https://twitter.com/tokenator", LinkKind::Twitter), Ok(()));
    assert_eq!(check_link_as("https://x.com.evil.example/tokenator", LinkKind::Twitter), Err("BadLink"));
    assert_eq!(check_link_as("https://example.com/", LinkKind::Twitter), Err("BadLink"));
    // G4: Discord's own hosts only. Was: any host.
    assert_eq!(check_link_as("https://example.com/", LinkKind::Discord), Err("BadLink"));
    assert_eq!(check_link_as("https://discord.gg.evil.example/x", LinkKind::Discord), Err("BadLink"));
    for ok in ["https://discord.gg/tokenator", "https://discord.com/invite/x", "https://DISCORD.GG/x", "https://discordapp.com/invite/x"] {
        assert_eq!(check_link_as(ok, LinkKind::Discord), Ok(()), "{ok}");
    }
    assert_eq!(check_link_as("https://example.com/", LinkKind::Tokenomics), Ok(()));
    assert_eq!(
        check_external_links("ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku", None, Some("https://evil.example"), None, None, None),
        Err("BadLink")
    );
    // 256 bytes pass, 257 do not.
    let long = format!("https://example.com/{}", "a".repeat(256 - 20));
    assert_eq!(long.len(), 256);
    assert_eq!(check_link(&long, false), Ok(()));
    assert_eq!(check_link(&format!("{long}a"), false), Err("LinkTooLong"));

    // Images: `ipfs://` + 32..=128 letters or digits, or an https host that is not an IP.
    let image_ok = [
        "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
        "ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG",
        "ipfs://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
        "https://evil.example/pixel.gif?campaign=1",
    ];
    for link in image_ok {
        assert_eq!(check_link(link, true), Ok(()), "{link}");
    }
    let image_bad = [
        "ipfs://", "ipfs://short", "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku/logo.png",
        "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku?filename=x", "IPFS://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
        "ipfs://ipfs/bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku", "ipns://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
        "data:image/png;base64,AAAA", "", "ar://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
        // Was accepted.
        "https://127.0.0.1/x.png",
    ];
    for link in image_bad {
        assert!(check_link(link, true).is_err(), "{link:?} accepted as an image");
    }
}

/// RCC-04, inverted. Sound, as before: bidi overrides, zero-width space, C0/C1 controls, tag
/// characters. Was refused, now accepted: VS16 (U+FE0F), ZWJ and ZWNJ, so the common emoji, ZWJ
/// sequences and Persian/Indic text pass. They may not open a description or come three in a
/// row. Unchanged (plan 5.5 does not cover them; Info RCC-05): `\r` and tab stay refused, and the
/// characters listed in `missed` stay accepted.
#[test]
fn recheck_c_description_rules() {
    for bad in ["a\u{202e}b", "a\u{200b}b", "a\u{0007}b", "a\rb", "a\r\nb", "a\tb", "a\u{0085}b", "a\u{e0041}b", "a\u{feff}b", "a\u{00ad}b", "a\u{2066}b", "a\u{061c}b"] {
        assert!(!description_ok(bad), "{bad:?}");
    }
    assert!(description_ok("line one\nline two"));
    assert!(description_ok(&"x".repeat(500)) && !description_ok(&"x".repeat(501)));
    assert!(description_ok(&"\u{1F680}".repeat(500)), "500 characters, not bytes");
    assert!(description_ok(&"a\n".repeat(20)) && !description_ok(&"a\n".repeat(21)));

    let honest = [
        ("heart with VS16", "We \u{2764}\u{FE0F} Vara"),
        ("warning sign", "\u{26A0}\u{FE0F} not financial advice"),
        ("sun", "To the \u{2600}\u{FE0F}"),
        ("keycap 1", "1\u{FE0F}\u{20E3} buy"),
        ("trade mark emoji", "Pepe\u{2122}\u{FE0F}"),
        ("rainbow flag (ZWJ)", "\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}"),
        ("technologist (ZWJ)", "built by \u{1F468}\u{200D}\u{1F4BB}"),
        ("family (ZWJ)", "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}"),
        ("Persian ZWNJ", "\u{0645}\u{06CC}\u{200C}\u{062E}\u{0648}\u{0627}\u{0647}\u{0645}"),
    ];
    for (what, text) in honest {
        assert!(description_ok(text), "{what} is refused (RCC-04)");
    }
    // Still refused (plan 5.5 does not change them).
    assert!(!description_ok("line one\r\nline two") && !description_ok("a\tb"));
    // The joiners cannot hide text: not first, not after a space, not three in a row.
    for hidden in ["\u{200D}a", "\u{FE0F}", "a \u{200D}b", "a\u{200D}\u{200D}\u{200D}b", "a\u{200C}\u{FE0F}\u{200D}b", "\u{2764}\u{FE0E}"] {
        assert!(!description_ok(hidden), "{hidden:?}");
    }
    assert!(description_ok("\u{1F680}\u{1F315} to the moon \u{1F438}"));

    // RCC-05 (Info). G4: refused now, blank-only text, the object replacement character, the
    // invisible format characters (U+1D173 and its block) and stacked Cyrillic and Thai marks.
    // Still accepted, on purpose: pointed Hebrew needs three stacked marks, so its points are not
    // counted; Hangul vowels alone and right-to-left letters are visible text.
    let thai_zalgo: String = core::iter::once('\u{0E01}').chain("\u{0E47}\u{0E49}\u{0E4A}\u{0E4B}\u{0E4C}\u{0E4D}".chars().cycle().take(400)).collect();
    let cyrillic_marks: String = core::iter::once('a').chain(core::iter::repeat_n('\u{0489}', 300)).collect();
    let hebrew_points: String = core::iter::once('\u{05D0}').chain(core::iter::repeat_n('\u{05B0}', 300)).collect();
    let now_refused = [
        ("400 stacked Thai marks", thai_zalgo.as_str()),
        ("300 Cyrillic combining signs", cyrillic_marks.as_str()),
        ("only no-break spaces", "\u{00A0}\u{00A0}\u{00A0}"),
        ("only ideographic spaces", "\u{3000}\u{3000}"),
        ("en/em/thin spaces", "\u{2000}\u{2001}\u{2002}\u{2003}\u{2009}\u{200A}\u{205F}"),
        ("object replacement char", "\u{FFFC}"),
        ("replacement char", "\u{FFFD}"),
        ("noncharacter", "a\u{FFFF}"),
        ("20 empty lines", "\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n"),
        ("U+1D173 musical formatting", "a\u{1D173}b"),
        ("shorthand format controls", "a\u{1BCA0}b"),
    ];
    for (what, text) in now_refused {
        assert!(!description_ok(text), "{what} is accepted");
    }
    let still = [
        ("300 Hebrew points", hebrew_points.as_str()),
        ("Hangul jungseong alone", "\u{1161}\u{1161}"),
        ("right-to-left text without a control", "\u{05D0}\u{05D1}\u{05D2} tokenator.club"),
        ("Thai with a vowel and a tone mark", "\u{0E17}\u{0E35}\u{0E48}\u{0E19}\u{0E35}\u{0E48}"),
        ("an empty description", ""),
    ];
    for (what, text) in still {
        println!("RECHECK description accepted: {what}");
        assert!(description_ok(text), "{what} is now refused");
    }
}

/// `name_ok` / `symbol_ok` edges (unchanged).
#[test]
fn recheck_c_name_and_symbol_shape() {
    for bad in ["", " Pepe", ".Pepe", "-Pepe", "Pepe\n", "Pepe\u{00e9}", "<b>", "Pepe(1)", "Pepe/USD", "=SUM(A1)", "+1", "@pepe", "Pepe:1", "Pepe;", "Pepe_1", "Pepe#1", "Pepe$"] {
        assert!(!name_ok(bad), "{bad:?}");
    }
    assert!(name_ok(&"a".repeat(64)) && !name_ok(&"a".repeat(65)));
    for odd in ["Pepe   ", "P   e   p   e", "Pepe!!!!!!!!!!!!!", "P.e.p.e", "Pepe - - - -", "1", "0", "A,B'C&D!E?F-G"] {
        assert!(name_ok(odd), "{odd:?}");
    }
    assert_eq!(name_key("Pepe   "), name_key("Pepe"));
    for bad in ["", "PE PE", "PEPE!", "$PEPE", "PEPE\u{00e9}", "AAAAAAAAAAAAAAAAA"] {
        assert!(!symbol_ok(bad), "{bad:?}");
    }
    assert!(symbol_ok("AAAAAAAAAAAAAAAA") && symbol_ok("0") && symbol_ok("pepe"));
    for filler_only in ["The", "Token", "The Real Official Token", "Coin", "Original Coin"] {
        let key = name_key(filler_only);
        println!("RECHECK filler-only name {filler_only:?}: key {key:?}");
        assert!(!key.is_empty() && name_passes(filler_only));
    }
    // G4: `the` glued on in front goes too, so `Thetoken` is `Token` (was: `The`).
    assert_eq!(name_key("Thetoken"), name_key("Token"));
    assert_ne!(name_key("The Token"), name_key("Thetoken"));
}

/// Plan 5.5 tests: the impersonation set is refused, the honest set is accepted (with `Burn` and
/// `Bum`, `CAT5` and `CATS` side by side), and the emoji set passes in a description.
#[test]
fn s3_plan_5_5_impersonation_and_honest_sets() {
    for name in ["Bitcoin", "USD Coin", "OfficialVara", "Vara Classic", "xVARA", "Staked VARA", "RealUSDT", "Bridged USDT", "Wrapped BTC", "Solana", "Wrapped Dot", "Real Sol", "xDOT", "ETH2", "Bit Coin"] {
        assert!(!name_passes(name), "{name}");
    }
    for symbol in ["VARAX", "XVARA", "USDTV", "WETH2", "DOT", "XDOT", "DOT2", "SOL", "GEAR", "STDOT", "WBTC", "BTC"] {
        assert!(!symbol_passes(symbol), "{symbol}");
    }
    for name in ["Dot", "Polka Dot", "Gear Technology", "Burn", "Bum", "Pepe", "Moon Cat"] {
        assert!(name_passes(name), "{name}");
    }
    assert_ne!(name_key("Burn"), name_key("Bum"));
    assert!(symbol_passes("CAT5") && symbol_passes("CATS"));
    assert_ne!(symbol_key("CAT5"), symbol_key("CATS"));
    for text in ["\u{2764}\u{FE0F}", "\u{26A0}\u{FE0F}", "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}"] {
        assert!(description_ok(text), "{text:?}");
    }
}

// ---------------------------------------------------------------------- frontend parity corpus

struct XorShift(u64);
impl XorShift {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

fn hex(s: &str) -> String {
    s.bytes().map(|b| format!("{b:02x}")).collect()
}

/// Writes `RC_CORPUS_OUT` (one case per line: kind, hex of the UTF-8 input, the contract's
/// answer) for the parity script, which runs the frontend's port of these rules
/// (`frontend/src/lib/curve/launch-rules.ts`) over the same inputs and reports every difference.
/// Without the variable the test only checks that the generator runs. S3: the reserved answers
/// come from `name_reserved` / `symbol_reserved`, and the Telegram and X link kinds are added.
/// G4: the stricter rules' edge material, and the Discord link kind.
#[test]
fn recheck_c_write_frontend_parity_corpus() {
    let words = [
        "Pepe", "pepe", "PEPE", "Coin", "coin", "Token", "The", "Real", "Official", "Original", "Vara", "wVARA", "Gear", "Rivr", "USDT", "usdc",
        "Bitcoin", "Ethereum", "Tether", "Polka", "Dot", "Sol", "Ada", "Dai", "BNB", "Kusama", "Binance", "Tokenator", "Network", "Wrapped", "Bridge",
        "rn", "m", "vv", "w", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "I", "l", "O", "o", "Z", "S", "B", "G", "T", "E", "A", "Inu", "Moon", "Cat",
        "x", "X", "Staked", "Classic", "st", "ETH", "BTC", "USD", "Foundation", "Tech", "Supporters", "DAO", "Solana",
        // G4: the stricter rules' edges (doubled letters, one edit, glued affixes, capital runs,
        // strong tickers, Title-case exemption, numbers, glued filler prefixes, plurals).
        "Vaara", "Vvara", "Ether", "Etherium", "Binanse", "Finance", "Bellwether", "Wada", "Stada", "Seth", "Teeth", "sETH", "cbBTC",
        "wstETH", "jitoSOL", "vDOT", "DOTs", "BTCB", "Btcat", "Locksmith", "Triple", "Ripple", "Ripplle", "WETH", "wbtc", "Dai", "s", "r",
        "cb", "frx", "Technologies", "Coins", "Ras", "Va", "Thermal", "Theory", "ThePepe", "RealPepe", "66", "88", "1984", "1964", "007",
        "Ethereal", "Teether", "Solano", "XETHX", "STX", "WW",
    ];
    let seps = ["", " ", "  ", "-", ".", ",", "'", "&", "!", "?", "_", "/", "\u{00e9}", "\n", "\t", "\u{200b}", "<", "$"];
    let link_parts = [
        "https://", "http://", "HTTPS://", "ipfs://", "ipns://", "", "example.com", "a.b", "a", ".", "..", "-a.b", "a-.b", "a.b.", "127.0.0.1", "xn--80ak6aa92e.com",
        "user@", "user:pw@", ":8443", "/", "?", "#", "/path", "?q=1", "#frag", "@evil.example", "\\", "\"", "'", "<", ">", "`", " ", "%20", "\u{0440}", "\t",
        "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku", "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG", "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", "z",
        "t.me", "x.com", "twitter.com", "telegram.me", "XN--P1AI", "1", "a1", "0x7f",
        // G4: private and loopback names, IPv4 labels, Discord hosts.
        "discord.gg", "DISCORD.com", "discordapp.com", "nip.io", "sslip.io", "localtest.me", "lvh.me", ".local", ".localhost", ".internal",
        ".test", ".lan", "10.0.0.1.", "1.2.3.", "127.", "localhost",
    ];
    let desc_parts = [
        "a", "word ", "\n", "\r", "\r\n", "\t", "\u{00a0}", "\u{00ad}", "\u{034f}", "\u{061c}", "\u{115f}", "\u{1160}", "\u{17b4}", "\u{180b}", "\u{180f}", "\u{1810}", "\u{200a}", "\u{200b}",
        "\u{200c}", "\u{200d}", "\u{200e}", "\u{200f}", "\u{2010}", "\u{2027}", "\u{2028}", "\u{202e}", "\u{202f}", "\u{205f}", "\u{2060}", "\u{206f}", "\u{2070}", "\u{2800}", "\u{3164}", "\u{fe00}", "\u{fe0e}", "\u{fe0f}",
        "\u{fe10}", "\u{feff}", "\u{ffa0}", "\u{ffef}", "\u{fff0}", "\u{fffb}", "\u{fffc}", "\u{fffd}", "\u{e0000}", "\u{e0fff}", "\u{e1000}", "\u{dffff}", "\u{0300}", "\u{036f}", "\u{0370}",
        "\u{1ab0}", "\u{1aff}", "\u{1dc0}", "\u{20d0}", "\u{20e3}", "\u{20ff}", "\u{fe20}", "\u{fe2f}", "\u{fe30}", "\u{0e47}", "\u{0489}", "\u{1f680}", "\u{2764}", "\u{007f}", "\u{0080}", "\u{009f}",
        "\u{00a1}", "\u{0000}", "\u{001f}", "\u{0020}", " ",
        // G4: replacement and noncharacters, invisible format characters, blanks, stacking marks.
        "\u{fffd}", "\u{fffe}", "\u{ffff}", "\u{fdd0}", "\u{fdef}", "\u{fdf0}", "\u{1fffe}", "\u{1d173}", "\u{1d17a}", "\u{1d17b}",
        "\u{1bca0}", "\u{1bca3}", "\u{0600}", "\u{0605}", "\u{06dd}", "\u{070f}", "\u{0890}", "\u{08e2}", "\u{110bd}", "\u{110cd}",
        "\u{13430}", "\u{1343f}", "\u{3000}", "\u{2003}", "\u{0e31}", "\u{0e48}", "\u{0e4e}", "\u{0e4f}", "\u{0483}", "\u{05b0}", "\u{1161}",
    ];
    let mut rng = XorShift(0x5EED_C0DE);
    let mut out = String::new();
    let mut cases = 0u32;
    let mut emit = |kind: &str, input: &str, answer: String| {
        out.push_str(&format!("{kind}\t{}\t{answer}\n", hex(input)));
        cases += 1;
    };
    for _ in 0..40_000 {
        let mut s = String::new();
        for _ in 0..(1 + rng.below(5)) {
            s.push_str(words[rng.below(words.len())]);
            let pool = if rng.below(4) == 0 { seps.len() } else { 8 };
            s.push_str(seps[rng.below(pool)]);
        }
        if rng.below(30) == 0 {
            s = s.repeat(1 + rng.below(12));
        }
        emit("name_ok", &s, name_ok(&s).to_string());
        emit("symbol_ok", &s, symbol_ok(&s).to_string());
        emit("name_key", &s, name_key(&s));
        emit("symbol_key", &s, symbol_key(&s));
        emit("name_reserved", &s, name_reserved(&s).to_string());
        emit("symbol_reserved", &s, symbol_reserved(&s).to_string());
    }
    let answer = |r: Result<(), &'static str>| r.err().unwrap_or("ok").to_string();
    for _ in 0..40_000 {
        let mut s = String::new();
        for _ in 0..(1 + rng.below(5)) {
            s.push_str(link_parts[rng.below(link_parts.len())]);
        }
        if rng.below(40) == 0 {
            s.push_str(&"a".repeat(200 + rng.below(80)));
        }
        emit("link", &s, answer(check_link(&s, false)));
        emit("image", &s, answer(check_link(&s, true)));
        emit("telegram", &s, answer(check_link_as(&s, LinkKind::Telegram)));
        emit("twitter", &s, answer(check_link_as(&s, LinkKind::Twitter)));
        emit("discord", &s, answer(check_link_as(&s, LinkKind::Discord)));
    }
    for _ in 0..40_000 {
        let mut s = String::new();
        for _ in 0..rng.below(12) {
            s.push_str(desc_parts[rng.below(desc_parts.len())]);
        }
        match rng.below(25) {
            0 => s.push_str(&"x".repeat(480 + rng.below(40))),
            1 => s.push_str(&"\u{1f680}".repeat(490 + rng.below(20))),
            2 => s.push_str(&"l\n".repeat(18 + rng.below(5))),
            3 => s.push_str(&"\n".repeat(18 + rng.below(5))),
            _ => {}
        }
        emit("description", &s, description_ok(&s).to_string());
    }
    println!("RECHECK parity corpus: {cases} cases");
    if let Ok(path) = std::env::var("RC_CORPUS_OUT") {
        std::fs::write(&path, out).expect("corpus written");
        println!("RECHECK parity corpus written to {path}");
    }
}
