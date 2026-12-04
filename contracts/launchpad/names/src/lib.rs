//! Launch metadata rules shared by the launchpad and the Classic factory: names and symbols are
//! plain ASCII and unique up to look-alikes, brand names are reserved, links are plain `https`
//! and descriptions carry no invisible characters (audit 2026-12-03, M-07, P2C-07, P2C-11,
//! P2C-12, P3-11, P5-08). The frontend keeps a port of these functions
//! (`frontend/src/lib/curve/launch-rules.ts`) and checks the same rules before signing.
#![no_std]

extern crate alloc;

use alloc::{string::String, vec::Vec};

/// Look-alike skeleton shared by names and symbols: ASCII case folded, everything but letters
/// and digits dropped, and the usual look-alike glyphs mapped together (0/o, 1/l/i, 2/z, 3/e,
/// 4/a, 5/s, 6/b, 7/t, 8/b, 9/g, rn/m, vv/w), so `Pepe Coin.`, `PEPE-COIN`, `D0GECOIN`,
/// `IIIuminati` and `9ear` meet the original.
pub fn skeleton(s: &str) -> String {
    let folded: String = s
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| match c.to_ascii_lowercase() {
            '0' => 'o',
            '1' | 'i' => 'l',
            '2' => 'z',
            '3' => 'e',
            '4' => 'a',
            '5' => 's',
            '6' | '8' => 'b',
            '7' => 't',
            '9' => 'g',
            c => c,
        })
        .collect();
    folded.replace("rn", "m").replace("vv", "w")
}

/// Words that do not make a name different: `Pepe`, `Pepe Official`, `The Real Pepe` and
/// `Pepe Token` are one name.
pub const FILLER_WORDS: [&str; 6] = ["official", "real", "the", "token", "coin", "original"];

/// Names and symbols nobody may launch, compared by skeleton: tickers and short names of the
/// platform, the chain, wrapped VARA, the DEX, the tokens bridged to Vara and the best-known
/// assets ...
pub const RESERVED_EXACT: [&str; 20] = [
    "vara", "wvara", "gear", "rivr", "tkn", "usdt", "usdc", "wusdt", "wusdc", "dai", "btc", "wbtc", "eth",
    "weth", "dot", "ksm", "sol", "bnb", "xrp", "ada",
];
/// ... and brand names that may not appear anywhere in a name or symbol.
pub const RESERVED_ANYWHERE: [&str; 17] = [
    "tokenator", "varanetwork", "wrappedvara", "varabridge", "varaeth", "gearprotocol", "gearfoundation",
    "geartech", "supportersdao", "rivrdex", "tether", "usdcoin", "bitcoin", "ethereum", "polkadot", "kusama",
    "binance",
];

/// Uniqueness key of a launch name.
pub fn name_key(name: &str) -> String {
    let filler: Vec<String> = FILLER_WORDS.iter().map(|f| skeleton(f)).collect();
    let words: Vec<&str> = name
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty() && !filler.contains(&skeleton(w)))
        .collect();
    let mut key = skeleton(&words.concat());
    // Filler glued on as a suffix (`PepeCoin`, `PepeOfficial`) goes too, as long as a real
    // name of three or more characters is left.
    while let Some(f) = filler.iter().find(|f| key.ends_with(f.as_str()) && key.len() >= f.len() + 3) {
        key.truncate(key.len() - f.len());
    }
    // A name made only of filler words is its own key.
    if key.is_empty() { skeleton(name) } else { key }
}

/// Uniqueness key of a symbol.
pub fn symbol_key(symbol: &str) -> String {
    skeleton(symbol)
}

/// Whether a name or symbol key is reserved.
pub fn is_reserved(key: &str) -> bool {
    RESERVED_EXACT.iter().any(|r| skeleton(r) == key) || RESERVED_ANYWHERE.iter().any(|r| key.contains(skeleton(r).as_str()))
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

/// A link: `https://` and a plain host name (no user part, so `https://tokenator.club@evil` is
/// refused), then printable ASCII without quotes, angle brackets, backslashes or backticks. An
/// image may also be `ipfs://<cid>` (audit 2026-12-03, P2C-11).
pub fn check_link(link: &str, image: bool) -> Result<(), &'static str> {
    if link.len() > 256 {
        return Err("LinkTooLong");
    }
    let markup = |c: char| !c.is_ascii_graphic() || "\"'<>\\`".contains(c);
    if link.chars().any(markup) {
        return Err("BadLink");
    }
    if image {
        if let Some(cid) = link.strip_prefix("ipfs://") {
            let ok = (32..=128).contains(&cid.len()) && cid.chars().all(|c| c.is_ascii_alphanumeric());
            return if ok { Ok(()) } else { Err("BadLink") };
        }
    }
    let rest = link.strip_prefix("https://").ok_or("BadLink")?;
    let host = &rest[..rest.find(['/', '?', '#']).unwrap_or(rest.len())];
    let label_ok = |l: &str| !l.is_empty() && !l.starts_with('-') && !l.ends_with('-');
    let host_ok = host.contains('.')
        && host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
        && host.split('.').all(label_ok);
    if host_ok { Ok(()) } else { Err("BadLink") }
}

/// A description: at most 500 characters and 20 lines. Line breaks are allowed; control,
/// format, invisible, bidi, tag and blank characters are not, and combining marks may not
/// stack (audit 2026-12-03, P2C-12).
pub fn description_ok(text: &str) -> bool {
    let banned = |c: char| {
        (c.is_control() && c != '\n')
            || matches!(
                c,
                '\u{00AD}' | '\u{034F}' | '\u{061C}' | '\u{115F}' | '\u{1160}' | '\u{17B4}' | '\u{17B5}'
                    | '\u{180B}'..='\u{180F}' | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}'
                    | '\u{2060}'..='\u{206F}' | '\u{2800}' | '\u{3164}' | '\u{FE00}'..='\u{FE0F}'
                    | '\u{FEFF}' | '\u{FFA0}' | '\u{FFF0}'..='\u{FFFB}' | '\u{E0000}'..='\u{E0FFF}'
            )
    };
    let combining = |c: char| {
        matches!(c, '\u{0300}'..='\u{036F}' | '\u{1AB0}'..='\u{1AFF}' | '\u{1DC0}'..='\u{1DFF}' | '\u{20D0}'..='\u{20FF}' | '\u{FE20}'..='\u{FE2F}')
    };
    let mut stacked = 0;
    for c in text.chars() {
        if banned(c) {
            return false;
        }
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
            assert!(is_reserved(&symbol_key(reserved)), "{reserved}");
        }
        for name in ["Gear Foundation Fan", "Supporters DAO Club", "Vara Bridge Coin", "VaraEth", "Kusama Kat", "Binance Moon"] {
            assert!(is_reserved(&name_key(name)), "{name}");
        }
        // Ordinary names that merely contain a short reserved ticker stay allowed.
        for name in ["Solar Cat", "Adam", "Ethan Dog", "Daisy", "Dotty", "Gearbox Hero"] {
            assert!(!is_reserved(&name_key(name)), "{name}");
        }
        // The filler words still fold away before the reserved check.
        assert!(is_reserved(&name_key("The Official Vara Token")));
        assert_eq!(name_key("Pepe Coin"), name_key("PEPE-OFFICIAL"));
        assert_eq!(name_key("D0GECOIN"), name_key("Doge"));
    }
}
