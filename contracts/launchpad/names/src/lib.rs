//! Launch metadata rules shared by the launchpad, the Classic factory and the token's own
//! metadata setters: names and symbols are plain ASCII and unique up to look-alikes, brand names
//! are reserved, links are plain `https` and descriptions carry no invisible characters (audit
//! 2026-12-03, M-07, P2C-07, P2C-11, P2C-12, P3-11, P5-08; re-check 2026-12-04, RCC-01 to
//! RCC-05, RCC-09). The frontend keeps a port of these functions
//! (`frontend/src/lib/curve/launch-rules.ts`) and checks the same rules before signing.
//!
//! Two foldings, on purpose (RCC-03):
//! - `skeleton` folds every look-alike, and is used only to decide whether a name or symbol is
//!   reserved, where a false alarm costs little and a miss lets an impersonation through.
//! - `unique_skeleton` folds less (`rn` stays `rn`, `5` stays `5`), and is used for the
//!   uniqueness keys, so honest names such as `Burn` and `Bum` or symbols `CAT5` and `CATS` do
//!   not take each other's place.
#![no_std]

extern crate alloc;

use alloc::{string::String, vec::Vec};

/// Folds case, drops everything but letters and digits, and maps look-alike digits to letters
/// (0/o, 1/l/i, 2/z, 3/e, 4/a, 6/b, 7/t, 8/b, 9/g). `fold_more` adds the pairs that also merge
/// honest words (5/s, rn/m, vv/w).
fn fold(s: &str, fold_more: bool) -> String {
    let folded: String = s
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| match c.to_ascii_lowercase() {
            '0' => 'o',
            '1' | 'i' => 'l',
            '2' => 'z',
            '3' => 'e',
            '4' => 'a',
            '5' if fold_more => 's',
            '6' | '8' => 'b',
            '7' => 't',
            '9' => 'g',
            c => c,
        })
        .collect();
    if fold_more && (folded.contains("rn") || folded.contains("vv")) {
        folded.replace("rn", "m").replace("vv", "w")
    } else {
        folded
    }
}

/// Look-alike skeleton for the reserved check: every look-alike folded, so `D0GE`, `IIIuminati`,
/// `9ear`, `V4RA`, `U5DT` and `rnoon` meet the original.
pub fn skeleton(s: &str) -> String {
    fold(s, true)
}

/// Look-alike skeleton for uniqueness keys: as `skeleton`, but `5`/`s`, `rn`/`m` and `vv`/`w`
/// stay apart (RCC-03).
pub fn unique_skeleton(s: &str) -> String {
    fold(s, false)
}

/// Words that do not make a name different: `Pepe`, `Pepe Official`, `The Real Pepe` and
/// `Pepe Token` are one name.
pub const FILLER_WORDS: [&str; 6] = ["official", "real", "the", "token", "coin", "original"];

/// Filler words that are also stripped when glued on as a suffix (`PepeCoin`, `PepeOfficial`).
/// `the` and `real` are not: they end too many honest words (`Breathe`, `Surreal`; RCC-03).
pub const FILLER_SUFFIXES: [&str; 4] = ["coin", "token", "official", "original"];

/// Brands nobody may use: refused anywhere inside a word of a name or a symbol (`xVARA`,
/// `RealUSDT`, `VARAX`, `USDTV`, `WETH2`, `Bitcoin`), and as consecutive whole words of a name
/// (`USD Coin`, `Gear Foundation`, `Bit Coin`). Four or more characters each (RCC-01, RCC-02).
pub const RESERVED_BRANDS: [&str; 24] = [
    "vara", "wvara", "usdt", "usdc", "wusdt", "wusdc", "wbtc", "weth", "rivr", "tokenator", "usdcoin",
    "tether", "bitcoin", "ethereum", "polkadot", "kusama", "binance", "solana", "cardano", "ripple",
    "gearprotocol", "gearfoundation", "geartech", "supportersdao",
];

/// Brands matched inside one word only: as two words they are an ordinary phrase (`Polka Dot`).
pub const WORD_ONLY_BRANDS: [&str; 1] = ["polkadot"];

/// Short tickers: a symbol that is one of them is refused, and so is a name or symbol that is one
/// of them with an affix or a version number (`xDOT`, `DOTX`, `Wrapped BTC`, `Staked DOT`,
/// `ETH2`). Ordinary words among them (`gear`, `dot`, `sol`, `ada`) are a fine name on their own
/// (`Dot`, `Polka Dot`, `Gear Technology`); the rest are refused as a whole word of a name too
/// (`BTC Cat`).
pub const RESERVED_TICKERS: [&str; 11] = ["gear", "dot", "sol", "ada", "tkn", "dai", "btc", "eth", "ksm", "bnb", "xrp"];

/// The tickers above that are ordinary words.
pub const WORD_TICKERS: [&str; 4] = ["gear", "dot", "sol", "ada"];

/// What turns a ticker into an impersonation when put before or after it, as one word (`xDOT`)
/// or as the next word (`Wrapped BTC`).
pub const TICKER_AFFIXES: [&str; 12] =
    ["x", "w", "st", "real", "official", "classic", "wrapped", "bridged", "staked", "original", "token", "coin"];

// The lists above, folded once by hand so the checks allocate nothing per entry (gas). The unit
// test `folded_lists_match` checks each against `skeleton` / `unique_skeleton` of the list above.
const FILLER_FOLDED: [&str; 6] = ["offlclal", "real", "the", "token", "coln", "orlglnal"];
const FILLER_SUFFIXES_FOLDED: [&str; 4] = ["coln", "token", "offlclal", "orlglnal"];
const BRANDS_FOLDED: [&str; 24] = [
    "vara", "wvara", "usdt", "usdc", "wusdt", "wusdc", "wbtc", "weth", "rlvr", "tokenator", "usdcoln", "tether",
    "bltcoln", "ethereum", "polkadot", "kusama", "blnance", "solana", "cardano", "rlpple", "gearprotocol",
    "gearfoundatlon", "geartech", "supportersdao",
];
const WORD_ONLY_BRANDS_FOLDED: [&str; 1] = ["polkadot"];
const TICKERS_FOLDED: [&str; 11] = ["gear", "dot", "sol", "ada", "tkn", "dal", "btc", "eth", "ksm", "bnb", "xrp"];
const WORD_TICKERS_FOLDED: [&str; 4] = ["gear", "dot", "sol", "ada"];
const AFFIXES_FOLDED: [&str; 12] =
    ["x", "w", "st", "real", "offlclal", "classlc", "wrapped", "brldged", "staked", "orlglnal", "token", "coln"];

fn words(s: &str) -> impl Iterator<Item = &str> {
    s.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty())
}

/// Uniqueness key of a launch name.
pub fn name_key(name: &str) -> String {
    let mut key = String::new();
    for word in words(name) {
        let folded = unique_skeleton(word);
        if !FILLER_FOLDED.contains(&folded.as_str()) {
            key.push_str(&folded);
        }
    }
    // Filler glued on as a suffix (`PepeCoin`, `PepeOfficial`) goes too, as long as a real
    // name of three or more characters is left.
    while let Some(f) = FILLER_SUFFIXES_FOLDED.iter().find(|f| key.ends_with(*f) && key.len() >= f.len() + 3) {
        key.truncate(key.len() - f.len());
    }
    // A name made only of filler words is its own key.
    if key.is_empty() { unique_skeleton(name) } else { key }
}

/// Uniqueness key of a symbol.
pub fn symbol_key(symbol: &str) -> String {
    unique_skeleton(symbol)
}

/// Whether a word is a ticker with an affix glued on either side, or with a version number after
/// it (`xDOT`, `DOTX`, `ETH2`, `D0T10`). `folded` is `skeleton(raw)`.
fn ticker_with_affix(raw: &str, folded: &str, ticker: &str) -> bool {
    let affixed = AFFIXES_FOLDED
        .iter()
        .any(|a| folded.strip_prefix(a) == Some(ticker) || folded.strip_suffix(a) == Some(ticker));
    if affixed {
        return true;
    }
    let stem = raw.trim_end_matches(|c: char| c.is_ascii_digit());
    stem.len() < raw.len() && !stem.is_empty() && skeleton(stem) == ticker
}

/// Whether a run of consecutive whole words spells `brand`.
fn words_spell<'a>(words: impl Iterator<Item = &'a str> + Clone, brand: &str) -> bool {
    let mut words = words;
    loop {
        let mut rest = brand;
        for w in words.clone() {
            match rest.strip_prefix(w) {
                Some("") => return true,
                Some(r) => rest = r,
                None => break,
            }
        }
        if words.next().is_none() {
            return false;
        }
    }
}

/// Whether a name is reserved (RCC-01, RCC-02). Checked on the words as written and again with
/// the filler words dropped, so a filler word can neither hide a brand (`Bitcoin`, `USD Coin`)
/// nor split one (`USD The Coin`).
pub fn name_reserved(name: &str) -> bool {
    let raw: Vec<&str> = words(name).collect();
    let folded: Vec<String> = raw.iter().map(|w| skeleton(w)).collect();
    let all = folded.iter().map(String::as_str);
    let cored = all.clone().filter(|w| !FILLER_FOLDED.contains(w));
    for brand in BRANDS_FOLDED {
        if all.clone().any(|w| w.contains(brand)) {
            return true;
        }
        if !WORD_ONLY_BRANDS_FOLDED.contains(&brand) && (words_spell(all.clone(), brand) || words_spell(cored.clone(), brand)) {
            return true;
        }
    }
    let is_affix = |j: Option<usize>| j.and_then(|j| folded.get(j)).is_some_and(|w| AFFIXES_FOLDED.contains(&w.as_str()));
    for (i, w) in folded.iter().enumerate() {
        for ticker in TICKERS_FOLDED {
            if ticker_with_affix(raw[i], w, ticker) {
                return true;
            }
            if w == ticker && (!WORD_TICKERS_FOLDED.contains(&ticker) || is_affix(i.checked_sub(1)) || is_affix(i.checked_add(1))) {
                return true;
            }
        }
    }
    false
}

/// Whether a symbol is reserved: it contains a brand, is a ticker, or is a ticker with an affix
/// or a version number (RCC-02).
pub fn symbol_reserved(symbol: &str) -> bool {
    let s = skeleton(symbol);
    BRANDS_FOLDED.iter().any(|b| s.contains(b)) || TICKERS_FOLDED.iter().any(|t| s == *t || ticker_with_affix(symbol, &s, t))
}

/// A name: 1-64 bytes of Latin letters, digits, spaces and `. , ' & ! ? -`, starting with a
/// letter or digit. No markup, no spreadsheet formula, no look-alike Unicode.
pub fn name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || " .,'&!?-".contains(c))
}

/// A symbol: 1-16 Latin letters or digits.
pub fn symbol_ok(symbol: &str) -> bool {
    !symbol.is_empty() && symbol.len() <= 16 && symbol.chars().all(|c| c.is_ascii_alphanumeric())
}

/// Which link of a token's metadata a URL is: the image may also be `ipfs://`, and the Telegram
/// and X links must point at their own sites (RCC-05).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinkKind {
    Image,
    Website,
    Telegram,
    Twitter,
    Discord,
    Tokenomics,
}

/// Hosts the Telegram link may use.
pub const TELEGRAM_HOSTS: [&str; 4] = ["t.me", "telegram.me", "telegram.org", "www.telegram.org"];
/// Hosts the X (Twitter) link may use.
pub const TWITTER_HOSTS: [&str; 6] =
    ["x.com", "www.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com", "mobile.x.com"];

/// A link: `https://` and a plain host name (no user part, so `https://tokenator.club@evil` is
/// refused; no IP literal, no punycode label), then printable ASCII without quotes, angle
/// brackets, backslashes or backticks. An image may also be `ipfs://<cid>` (audit 2026-12-03,
/// P2C-11; re-check RCC-05). `image` picks the image rules, otherwise those of a website.
pub fn check_link(link: &str, image: bool) -> Result<(), &'static str> {
    check_link_as(link, if image { LinkKind::Image } else { LinkKind::Website })
}

/// `check_link` for one kind of link.
pub fn check_link_as(link: &str, kind: LinkKind) -> Result<(), &'static str> {
    if link.len() > 256 {
        return Err("LinkTooLong");
    }
    let markup = |c: char| !c.is_ascii_graphic() || "\"'<>\\`".contains(c);
    if link.chars().any(markup) {
        return Err("BadLink");
    }
    if kind == LinkKind::Image {
        if let Some(cid) = link.strip_prefix("ipfs://") {
            let ok = (32..=128).contains(&cid.len()) && cid.chars().all(|c| c.is_ascii_alphanumeric());
            return if ok { Ok(()) } else { Err("BadLink") };
        }
    }
    let rest = link.strip_prefix("https://").ok_or("BadLink")?;
    let host = &rest[..rest.find(['/', '?', '#']).unwrap_or(rest.len())];
    let label_ok = |l: &str| !l.is_empty() && !l.starts_with('-') && !l.ends_with('-') && !l.to_ascii_lowercase().starts_with("xn--");
    // The last label is a top-level domain: two or more characters starting with a letter, so an
    // IP literal in any notation (`127.0.0.1`, `169.254.169.254`, `0x7f.1`) is refused.
    let tld_ok = host.rsplit('.').next().is_some_and(|t| t.len() >= 2 && t.starts_with(|c: char| c.is_ascii_alphabetic()));
    let host_ok = host.contains('.')
        && host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
        && host.split('.').all(label_ok)
        && tld_ok;
    if !host_ok {
        return Err("BadLink");
    }
    let host = host.to_ascii_lowercase();
    let allowed: &[&str] = match kind {
        LinkKind::Telegram => &TELEGRAM_HOSTS,
        LinkKind::Twitter => &TWITTER_HOSTS,
        _ => return Ok(()),
    };
    if allowed.contains(&host.as_str()) { Ok(()) } else { Err("BadLink") }
}

/// Every link of a token's metadata, each with its own rules.
pub fn check_external_links(
    image: &str,
    website: Option<&str>,
    telegram: Option<&str>,
    twitter: Option<&str>,
    discord: Option<&str>,
    tokenomics: Option<&str>,
) -> Result<(), &'static str> {
    check_link_as(image, LinkKind::Image)?;
    for (link, kind) in [
        (website, LinkKind::Website),
        (telegram, LinkKind::Telegram),
        (twitter, LinkKind::Twitter),
        (discord, LinkKind::Discord),
        (tokenomics, LinkKind::Tokenomics),
    ] {
        if let Some(link) = link {
            check_link_as(link, kind)?;
        }
    }
    Ok(())
}

/// The joiners and the emoji selector that emoji and some scripts need (RCC-04): ZWNJ, ZWJ and
/// VS16.
fn joiner(c: char) -> bool {
    matches!(c, '\u{200C}' | '\u{200D}' | '\u{FE0F}')
}

/// A description: at most 500 characters and 20 lines. Line breaks are allowed; control,
/// format, invisible, bidi, tag and blank characters are not, and combining marks may not
/// stack (audit 2026-12-03, P2C-12). ZWNJ, ZWJ and the emoji selector VS16 are allowed after a
/// visible character, at most two in a row, so `❤️`, `⚠️`, flags and ZWJ families pass and
/// cannot be used to hide text (re-check RCC-04).
pub fn description_ok(text: &str) -> bool {
    let banned = |c: char| {
        (c.is_control() && c != '\n')
            || matches!(
                c,
                '\u{00AD}' | '\u{034F}' | '\u{061C}' | '\u{115F}' | '\u{1160}' | '\u{17B4}' | '\u{17B5}'
                    | '\u{180B}'..='\u{180F}' | '\u{200B}' | '\u{200E}' | '\u{200F}' | '\u{2028}'..='\u{202E}'
                    | '\u{2060}'..='\u{206F}' | '\u{2800}' | '\u{3164}' | '\u{FE00}'..='\u{FE0E}'
                    | '\u{FEFF}' | '\u{FFA0}' | '\u{FFF0}'..='\u{FFFB}' | '\u{E0000}'..='\u{E0FFF}'
            )
    };
    let combining = |c: char| {
        matches!(c, '\u{0300}'..='\u{036F}' | '\u{1AB0}'..='\u{1AFF}' | '\u{1DC0}'..='\u{1DFF}' | '\u{20D0}'..='\u{20FF}' | '\u{FE20}'..='\u{FE2F}')
    };
    let (mut stacked, mut joined) = (0, 0);
    let mut after_visible = false;
    for c in text.chars() {
        if banned(c) {
            return false;
        }
        if joiner(c) {
            joined += 1;
            if !after_visible || joined > 2 {
                return false;
            }
            continue;
        }
        joined = 0;
        after_visible = !c.is_whitespace();
        stacked = if combining(c) { stacked + 1 } else { 0 };
        if stacked > 2 {
            return false;
        }
    }
    text.chars().count() <= 500 && text.lines().count() <= 20
}

#[cfg(test)]
mod tests {
    use super::*;

    /// M-07 review (owners' decision 2026-12-04): the extra look-alike digits and the added
    /// reserved names, the bridged tokens and the platform's organisations among them.
    #[test]
    fn m07_reviewed_lists_and_look_alikes() {
        assert_eq!(skeleton("9EAR"), skeleton("gear"));
        assert_eq!(skeleton("2ebra"), skeleton("zebra"));
        assert_eq!(skeleton("6oo6"), skeleton("boob"));
        for reserved in ["WUSDC", "wUSDT", "WETH", "W8TC", "DAI", "KSM", "S0L", "BNB", "XRP", "ADA", "9ear", "Gear"] {
            assert!(symbol_reserved(reserved), "{reserved}");
        }
        for name in ["Gear Foundation Fan", "Supporters DAO Club", "Vara Bridge Coin", "VaraEth", "Kusama Kat", "Binance Moon"] {
            assert!(name_reserved(name), "{name}");
        }
        // Ordinary names that merely contain a short reserved ticker stay allowed.
        for name in ["Solar Cat", "Adam", "Ethan Dog", "Daisy", "Dotty", "Gearbox Hero"] {
            assert!(!name_reserved(name), "{name}");
        }
        // The filler words never hide a reserved name.
        assert!(name_reserved("The Official Vara Token"));
        assert_eq!(name_key("Pepe Coin"), name_key("PEPE-OFFICIAL"));
        assert_eq!(name_key("D0GECOIN"), name_key("Doge"));
    }

    /// The hand-folded lists the checks use are the public lists, folded.
    #[test]
    fn folded_lists_match() {
        let strong = |l: &[&str]| l.iter().map(|w| skeleton(w)).collect::<Vec<_>>();
        let unique = |l: &[&str]| l.iter().map(|w| unique_skeleton(w)).collect::<Vec<_>>();
        assert_eq!(strong(&RESERVED_BRANDS), BRANDS_FOLDED);
        assert_eq!(strong(&WORD_ONLY_BRANDS), WORD_ONLY_BRANDS_FOLDED);
        assert_eq!(strong(&RESERVED_TICKERS), TICKERS_FOLDED);
        assert_eq!(strong(&WORD_TICKERS), WORD_TICKERS_FOLDED);
        assert_eq!(strong(&TICKER_AFFIXES), AFFIXES_FOLDED);
        // Name keys compare by `unique_skeleton`; `name_reserved` drops filler by `skeleton`. The
        // two foldings agree on the filler words, so one list serves both.
        assert_eq!(unique(&FILLER_WORDS), FILLER_FOLDED);
        assert_eq!(strong(&FILLER_WORDS), FILLER_FOLDED);
        assert_eq!(unique(&FILLER_SUFFIXES), FILLER_SUFFIXES_FOLDED);
    }
}
