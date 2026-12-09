//! Launch metadata rules shared by the launchpad, the Classic factory and the token itself (its
//! constructor and its metadata setters): names and symbols are plain ASCII and unique up to
//! look-alikes, brand names are reserved, links are plain `https` and descriptions carry no
//! invisible characters (audit 2026-12-03, M-07, P2C-07, P2C-11, P2C-12, P3-11, P5-08; re-check
//! 2026-12-04, RCC-01 to RCC-05, RCC-09; G3 review, G3-C-01). The frontend keeps a port of these
//! functions (`frontend/src/lib/curve/launch-rules.ts`) and checks the same rules before signing.
//!
//! Two foldings, on purpose (RCC-03):
//! - `skeleton` folds every look-alike, and is used only to decide whether a name or symbol is
//!   reserved, where a false alarm costs little and a miss lets an impersonation through.
//! - `unique_skeleton` folds less (`rn` stays `rn`, `5` stays `5`), and is used for the
//!   uniqueness keys, so honest names such as `Burn` and `Bum` or symbols `CAT5` and `CATS` do
//!   not take each other's place. A word made only of digits is a number and keeps its digits in
//!   a key, so `Route 66` and `Route 88`, or `1984` and `1964`, are two names (G3-C-01); so is a
//!   number written with `O` or `I` (`I984` is `1984`), and two or more digits glued to a word
//!   (`Route66` is `Route 66`; G5-C-03).
//!
//! The reserved check is strict (RCC-02, owners' choice of the re-check's stricter rules): next to
//! the exact brands and tickers it refuses a brand with a doubled or one changed letter (`Vaara`,
//! `Teether`, `Etherium`, `Binanse`), a ticker spelled with separators (`B.T.C`, `E T H`), a ticker
//! with the affixes of wrapped and staked tokens (`BTCB`, `sBTC`, `cbBTC`, `wstETH`, `mSOL`), the
//! unit `Ether`, and a brand split into words with a plural (`Bit Coins`). Doubled letters count
//! anywhere in a word, and one edit in a part of a word that its case or digits set apart
//! (`VaaraCat`, `EtheriumCat`, `Binanse2`; G5-C-01). A symbol may not end with a ticker after a
//! few letters (`OSETH`, `SOLVBTC`; G5-C-02). What it still lets through, on purpose, is listed in
//! `names/tests/g3_names_cases.rs` and `names/tests/g5_names_attacks.rs`.
#![no_std]

extern crate alloc;

use alloc::{string::String, vec::Vec};

/// Folds case, drops everything but letters and digits, and maps look-alike digits to letters
/// (0/o, 1/l/i, 2/z, 3/e, 4/a, 6/b, 7/t, 8/b, 9/g). `fold_five` also maps 5 to s.
fn fold_letters(s: &str, fold_five: bool) -> String {
    s.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| match c.to_ascii_lowercase() {
            '0' => 'o',
            '1' | 'i' => 'l',
            '2' => 'z',
            '3' => 'e',
            '4' => 'a',
            '5' if fold_five => 's',
            '6' | '8' => 'b',
            '7' => 't',
            '9' => 'g',
            c => c,
        })
        .collect()
}

/// `fold_letters`; `fold_more` adds the pairs that also merge honest words (5/s, rn/m, vv/w).
fn fold(s: &str, fold_more: bool) -> String {
    let folded = fold_letters(s, fold_more);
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

/// Whether `word` contains `brand`, some of its letters perhaps doubled (`Vaara`, `Vvara`,
/// `Teether`, `Kusamma`), also glued to anything (`VaaraCat`, `XVaara`, `Rivvr2`, `TeetherCash`;
/// G5-C-01). Each run of one letter in the brand must be met by a run at least as long, so
/// `Triple` does not hold `ripple`. Both are folded as `fold_letters(_, true)`, so `vv` stays two
/// `v` here.
fn holds_doubled(word: &[u8], brand: &[u8]) -> bool {
    (0..word.len()).any(|start| {
        let (mut i, mut j) = (start, 0);
        while j < brand.len() {
            let c = brand[j];
            let run = brand[j..].iter().take_while(|&&b| b == c).count();
            let have = word[i..].iter().take_while(|&&b| b == c).count();
            if have < run {
                return false;
            }
            i += have;
            j += run;
        }
        true
    })
}

/// Whether a word that its case or digits cut into parts (`VaaraCat` is `Vaara` and `Cat`,
/// `XVaara` is `X` and `Vaara`, `Binanse2` is `Binanse` and `2`) has a part that is a brand of six
/// letters or more with one edit (`EtheriumCat`, `XBinanse`, `Binanse2`; G5-C-01). A word in one
/// case and without digits is one part, checked as a whole by `word_is_brand`.
fn part_is_edited_brand(raw: &str) -> bool {
    let b = raw.as_bytes();
    let mut start = 0;
    for i in 1..=b.len() {
        let cut = i == b.len() || {
            let (p, c) = (b[i - 1], b[i]);
            p.is_ascii_digit() != c.is_ascii_digit()
                || (p.is_ascii_lowercase() && c.is_ascii_uppercase())
                || (p.is_ascii_uppercase() && c.is_ascii_uppercase() && b.get(i + 1).is_some_and(u8::is_ascii_lowercase))
        };
        if cut {
            if i - start < b.len() {
                let f = skeleton(&raw[start..i]);
                if BRANDS_FOLDED.iter().any(|brand| brand.len() >= MIN_EDIT_BRAND && one_edit(f.as_bytes(), brand.as_bytes())) {
                    return true;
                }
            }
            start = i;
        }
    }
    false
}

/// Whether `a` becomes `b` with one edit: a letter added, dropped, changed (but not the first
/// letter: `Finance` is not `Binance`), or two neighbours swapped (`Bticoin`).
fn one_edit(a: &[u8], b: &[u8]) -> bool {
    if a == b {
        return false;
    }
    let p = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    if a.len() == b.len() {
        let changed = p > 0 && a[p + 1..] == b[p + 1..];
        let swapped = p + 1 < a.len() && a[p] == b[p + 1] && a[p + 1] == b[p] && a[p + 2..] == b[p + 2..];
        changed || swapped
    } else if a.len() + 1 == b.len() {
        a[p..] == b[p + 1..]
    } else if b.len() + 1 == a.len() {
        a[p + 1..] == b[p..]
    } else {
        false
    }
}

/// Words that do not make a name different: `Pepe`, `Pepe Official`, `The Real Pepe` and
/// `Pepe Token` are one name.
pub const FILLER_WORDS: [&str; 6] = ["official", "real", "the", "token", "coin", "original"];

/// Filler words that are also stripped when glued on as a suffix (`PepeCoin`, `PepeOfficial`).
/// `the` and `real` are not: they end too many honest words (`Breathe`, `Surreal`; RCC-03).
pub const FILLER_SUFFIXES: [&str; 4] = ["coin", "token", "official", "original"];

/// Filler words that are also stripped when glued on in front (`ThePepe`, `RealPepe`,
/// `OfficialPepe`, `TokenPepe`; RCC-02), as long as `MIN_KEY_AFTER_PREFIX` characters are left.
pub const FILLER_PREFIXES: [&str; 5] = ["the", "real", "official", "original", "token"];

/// What must be left of a key for a glued filler prefix to go (`Theory` keeps its `the`).
pub const MIN_KEY_AFTER_PREFIX: usize = 4;

/// Brands nobody may use: refused anywhere inside a word of a name or a symbol (`xVARA`,
/// `RealUSDT`, `VARAX`, `USDTV`, `Bitcoin`), as consecutive whole words of a name (`USD Coin`,
/// `Gear Foundation`, `Bit Coin`, `Bit Coins`), with doubled letters (`Vaara`), and, from six
/// letters on, with one letter added, dropped, changed or swapped (`Etherium`). Four or more
/// characters each (RCC-01, RCC-02).
pub const RESERVED_BRANDS: [&str; 23] = [
    "vara", "wvara", "usdt", "usdc", "wusdt", "wusdc", "rivr", "tokenator", "usdcoin", "tether", "bitcoin",
    "ethereum", "polkadot", "kusama", "binance", "solana", "cardano", "ripple", "gearprotocol", "gearfoundation",
    "geartech", "geartechnologies", "supportersdao",
];

/// Brands matched inside one word only: as two words they are an ordinary phrase (`Polka Dot`).
pub const WORD_ONLY_BRANDS: [&str; 1] = ["polkadot"];

/// Brands checked for one edit (`one_edit`): those of six letters or more.
const MIN_EDIT_BRAND: usize = 6;

/// Tickers and short asset names: a symbol that is one of them is refused, and so is a name or
/// symbol that is one of them with an affix or a version number (`xDOT`, `DOTX`, `Wrapped BTC`,
/// `Staked DOT`, `ETH2`, `sBTC`, `BTCB`), or one of them spelled with separators (`B.T.C`).
/// Ordinary words among them (`gear`, `dot`, `sol`, `ada`, `dai`) are a fine name on their own
/// (`Dot`, `Polka Dot`, `Gear Technology`, `Samurai Dai`); the rest are refused as a whole word
/// of a name too (`BTC Cat`, `Ether`).
pub const RESERVED_TICKERS: [&str; 14] =
    ["gear", "dot", "sol", "ada", "dai", "tkn", "btc", "eth", "ksm", "bnb", "xrp", "weth", "wbtc", "ether"];

/// The tickers above that are ordinary words.
pub const WORD_TICKERS: [&str; 5] = ["gear", "dot", "sol", "ada", "dai"];

/// Tickers that no honest word contains with a few letters around it: a word or symbol that
/// contains one with at most `STRONG_TICKER_SLACK` more letters is refused (`Btcat`, `XBTCX`,
/// `LKSM`, `Xrpl`), a longer word is not (`Locksmith`).
pub const STRONG_TICKERS: [&str; 5] = ["tkn", "btc", "ksm", "bnb", "xrp"];

/// Letters a word or symbol may have around a strong ticker before it is just a word.
pub const STRONG_TICKER_SLACK: usize = 3;

/// What turns a ticker into an impersonation when put before or after it, as one word (`xDOT`)
/// or as the next word (`Wrapped BTC`).
pub const TICKER_AFFIXES: [&str; 12] =
    ["x", "w", "st", "real", "official", "classic", "wrapped", "bridged", "staked", "original", "token", "coin"];

/// The prefixes and suffixes of wrapped, staked and bridged tokens, glued on (`sBTC`, `rETH`,
/// `cbBTC`, `wstETH`, `frxETH`, `jitoSOL`, `mSOL`, `LDOT`, `vKSM`, `BTCB`, `ETHs`; RCC-02). In front
/// of every ticker; behind the tickers that are not ordinary words only, so `Dots`, `Gears` and
/// `ADAM` stay.
pub const GLUED_AFFIXES: [&str; 17] =
    ["s", "r", "a", "b", "e", "h", "l", "m", "t", "v", "z", "cb", "wst", "ren", "frx", "jito", "re"];

/// The prefixes of real staked, wrapped and bridged tokens of the tickers that are ordinary words,
/// beyond `TICKER_AFFIXES` and `GLUED_AFFIXES`: `jupSOL`, `bonkSOL`, `BNSOL`, `xcDOT`, `nDOT`,
/// `cDAI`, `sDAI`, `wxDAI` (G5-C-02). For that ticker only, so `Nada` and `Cada` stay.
pub const WORD_TICKER_PREFIXES: [(&str, &[&str]); 3] = [
    ("sol", &["jup", "bonk", "laine", "d", "j", "scn", "bb", "bn", "pico", "hub", "dao", "fwd", "phase"]),
    ("dot", &["xc", "n", "q", "c", "lc"]),
    ("dai", &["wx", "c", "sp", "yv"]),
];

/// Tickers a symbol may not end with after up to `SYMBOL_TICKER_SLACK` letters (`OSETH`, `EZETH`,
/// `ANKRETH`, `SOLVBTC`, `PUMPBTC`; G5-C-02). The strong tickers among them may not begin one
/// either (`BTCPUMP`, `BNBCHAIN`). For symbols only: names such as `Kenneth` and `Macbeth` stay.
pub const SYMBOL_SUFFIX_TICKERS: [&str; 6] = ["tkn", "btc", "eth", "ksm", "bnb", "xrp"];

/// Letters a symbol may have beside a ticker of `SYMBOL_SUFFIX_TICKERS` before it is refused.
pub const SYMBOL_TICKER_SLACK: usize = 5;

// The lists above, folded once by hand so the checks allocate nothing per entry (gas). The unit
// test `folded_lists_match` checks each against `skeleton` / `unique_skeleton` of the list above.
const FILLER_FOLDED: [&str; 6] = ["offlclal", "real", "the", "token", "coln", "orlglnal"];
const FILLER_SUFFIXES_FOLDED: [&str; 4] = ["coln", "token", "offlclal", "orlglnal"];
const FILLER_PREFIXES_FOLDED: [&str; 5] = ["the", "real", "offlclal", "orlglnal", "token"];
const BRANDS_FOLDED: [&str; 23] = [
    "vara", "wvara", "usdt", "usdc", "wusdt", "wusdc", "rlvr", "tokenator", "usdcoln", "tether", "bltcoln",
    "ethereum", "polkadot", "kusama", "blnance", "solana", "cardano", "rlpple", "gearprotocol", "gearfoundatlon",
    "geartech", "geartechnologles", "supportersdao",
];
const WORD_ONLY_BRANDS_FOLDED: [&str; 1] = ["polkadot"];
const TICKERS_FOLDED: [&str; 14] =
    ["gear", "dot", "sol", "ada", "dal", "tkn", "btc", "eth", "ksm", "bnb", "xrp", "weth", "wbtc", "ether"];
const WORD_TICKERS_FOLDED: [&str; 5] = ["gear", "dot", "sol", "ada", "dal"];
const STRONG_TICKERS_FOLDED: [&str; 5] = ["tkn", "btc", "ksm", "bnb", "xrp"];
const AFFIXES_FOLDED: [&str; 12] =
    ["x", "w", "st", "real", "offlclal", "classlc", "wrapped", "brldged", "staked", "orlglnal", "token", "coln"];
const GLUED_FOLDED: [&str; 17] =
    ["s", "r", "a", "b", "e", "h", "l", "m", "t", "v", "z", "cb", "wst", "ren", "frx", "jlto", "re"];
const WORD_TICKER_PREFIXES_FOLDED: [(&str, &[&str]); 3] = [
    ("sol", &["jup", "bonk", "lalne", "d", "j", "scn", "bb", "bn", "plco", "hub", "dao", "fwd", "phase"]),
    ("dot", &["xc", "n", "q", "c", "lc"]),
    ("dal", &["wx", "c", "sp", "yv"]),
];
const SYMBOL_SUFFIX_FOLDED: [&str; 6] = ["tkn", "btc", "eth", "ksm", "bnb", "xrp"];

fn words(s: &str) -> impl Iterator<Item = &str> {
    s.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty())
}

/// The words of a name, with every run of one-character words joined into one (`B.T.C`,
/// `U S D T`, `Supporters D.A.O`), so separators cannot split a ticker (RCC-02).
fn joined_words(s: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut run = false;
    for w in words(s) {
        let single = w.len() == 1;
        match out.last_mut() {
            Some(last) if single && run => last.push_str(w),
            _ => out.push(String::from(w)),
        }
        run = single;
    }
    out
}

/// Key of one word. A number keeps its digits (`66` is not `bb`; G3-C-01), and so does a number
/// written with look-alike letters (`I984` is `1984`, `42O` is `420`, `5l` is `51`, `1OO` is
/// `100`; G5-C-03), while words starting with a digit before lowercase look-alike letters (`0il`
/// beside `Oil`; BTC-40) fold as letters. When `keep_digit_tail` is true, two or more digits
/// glued to the end of a word stay digits (`Route66` matches `Route 66`); when false (the primary
/// key), they fold as look-alikes so `Bu11` collides with `Bull` and `M00` with `Moo` (BTC-40).
fn key_word_mode(word: &str, keep_digit_tail: bool) -> String {
    let b = word.as_bytes();
    let digits = b.iter().filter(|c| c.is_ascii_digit()).count();
    let number = digits > 0
        && b.iter().all(|c| c.is_ascii_digit() || b"OoIil".contains(c))
        && (2 * digits >= b.len()
            || (b[0].is_ascii_digit() && b[1..].iter().all(|c| c.is_ascii_digit() || *c == b'O')));
    if number {
        return b
            .iter()
            .map(|&c| if c.is_ascii_digit() { c as char } else if c == b'O' || c == b'o' { '0' } else { '1' })
            .collect();
    }
    if keep_digit_tail {
        let tail = b.iter().rev().take_while(|c| c.is_ascii_digit()).count();
        if tail >= 2 {
            let mut key = unique_skeleton(&word[..word.len() - tail]);
            key.push_str(&word[word.len() - tail..]);
            return key;
        }
    }
    unique_skeleton(word)
}

fn build_name_key(name: &str, keep_digit_tail: bool) -> String {
    let mut key = String::new();
    for word in words(name) {
        let folded = key_word_mode(word, keep_digit_tail);
        if !FILLER_FOLDED.contains(&folded.as_str()) {
            key.push_str(&folded);
        }
    }
    // Filler glued on in front (`ThePepe`, `RealPepe`) goes, as long as four or more characters
    // of a real name are left (RCC-02).
    while let Some(f) = FILLER_PREFIXES_FOLDED.iter().find(|f| key.starts_with(*f) && key.len() >= f.len() + MIN_KEY_AFTER_PREFIX) {
        key.replace_range(..f.len(), "");
    }
    // Filler glued on as a suffix (`PepeCoin`, `PepeOfficial`) goes too, as long as a real
    // name of three or more characters is left.
    while let Some(f) = FILLER_SUFFIXES_FOLDED.iter().find(|f| key.ends_with(*f) && key.len() >= f.len() + 3) {
        key.truncate(key.len() - f.len());
    }
    // A name made only of filler words is its own key.
    if key.is_empty() { unique_skeleton(name) } else { key }
}

/// Primary uniqueness key of a launch name (folds glued look-alike digit tails, BTC-40).
pub fn name_key(name: &str) -> String {
    build_name_key(name, false)
}

/// Primary and optional numeric-tail uniqueness keys of a launch name (BTC-40 + G5-C-03):
/// catches both `Bu11`/`Bull` (primary) and `Route66`/`Route 66` (secondary).
pub fn name_keys(name: &str) -> (String, Option<String>) {
    let primary = build_name_key(name, false);
    let alt = build_name_key(name, true);
    let alt = (alt != primary).then_some(alt);
    (primary, alt)
}

/// Primary uniqueness key of a symbol (folds glued look-alike digit tails, BTC-40).
pub fn symbol_key(symbol: &str) -> String {
    key_word_mode(symbol, false)
}

/// Primary and optional numeric-tail uniqueness keys of a symbol (BTC-40 + G5-C-03).
pub fn symbol_keys(symbol: &str) -> (String, Option<String>) {
    let primary = key_word_mode(symbol, false);
    let alt = key_word_mode(symbol, true);
    let alt = (alt != primary).then_some(alt);
    (primary, alt)
}

/// Whether `rest` may stand in front of a ticker: nothing, one of `TICKER_AFFIXES` or
/// `GLUED_AFFIXES`, or two of `TICKER_AFFIXES` (`STX`, `WW`).
fn prefix_affixes(rest: &str) -> bool {
    rest.is_empty()
        || AFFIXES_FOLDED.contains(&rest)
        || GLUED_FOLDED.contains(&rest)
        || AFFIXES_FOLDED.iter().any(|a| rest.strip_prefix(a).is_some_and(|r| AFFIXES_FOLDED.contains(&r)))
}

/// Whether a word is a ticker with an affix glued on (up to two in front, one behind), or with a
/// version number after it (`xDOT`, `DOTX`, `ETH2`, `D0T10`, `sBTC`, `wstETH`, `XETHX`, `WWDOT`).
/// `folded` is `skeleton(raw)`. Behind a ticker that is an ordinary word only `TICKER_AFFIXES`
/// count (`Dots`). `title` exempts an ordinary Title-case word that ends in a ticker (`Wada`,
/// `Stada`, `Seth`): the affix before the ticker must then be set apart by its case (`sETH`).
fn ticker_with_affix(raw: &str, folded: &str, ticker: &str, title: bool) -> bool {
    let word_ticker = WORD_TICKERS_FOLDED.contains(&ticker);
    let exempt = title && raw.len() > 1 && is_title_case(raw);
    let mut found = false;
    let mut from = 0;
    while let Some(at) = folded[from..].find(ticker) {
        let at = from + at;
        let (before, after) = (&folded[..at], &folded[at + ticker.len()..]);
        let after_ok = after.is_empty()
            || AFFIXES_FOLDED.contains(&after)
            || (!word_ticker && GLUED_FOLDED.contains(&after));
        let real_prefix = WORD_TICKER_PREFIXES_FOLDED.iter().any(|(t, p)| *t == ticker && p.contains(&before));
        // Title-case exemption (`Wada`, `Stada`, `Seth`, `Regear`) applies only to short or glued
        // affixes, never to full affix words such as `Wrappedbtc` or `Stakedeth` (BTC-42).
        let title_exempt = exempt && at > 0 && (before.len() <= 2 || GLUED_FOLDED.contains(&before) || real_prefix);
        if (!before.is_empty() || !after.is_empty()) && after_ok && (prefix_affixes(before) || real_prefix) && !title_exempt {
            found = true;
            break;
        }
        from = at + 1;
    }
    if found {
        return true;
    }
    let stem = raw.trim_end_matches(|c: char| c.is_ascii_digit());
    stem.len() < raw.len() && !stem.is_empty() && skeleton(stem) == ticker
}

/// A word written `Xxxx`: one capital, then small letters only.
fn is_title_case(raw: &str) -> bool {
    let mut letters = raw.bytes().filter(u8::is_ascii_alphabetic);
    letters.next().is_some_and(|c| c.is_ascii_uppercase()) && letters.all(|c| c.is_ascii_lowercase())
}

/// Whether a word that mixes small and capital letters has a run of two or more capitals that is
/// a ticker (`sDOT`, `cbBTC`, `jitoSOL`, `ETHs`, `DAIx2`), including when the run's last capital
/// starts the next Title-case word (`BTCBridge`, `ETHVault`, `WBTCVault`; BTC-42).
fn capital_run_is_ticker(raw: &str) -> bool {
    if !raw.bytes().any(|c| c.is_ascii_lowercase()) {
        return false;
    }
    let b = raw.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if !b[i].is_ascii_uppercase() {
            i += 1;
            continue;
        }
        let start = i;
        while i < b.len() && b[i].is_ascii_uppercase() {
            i += 1;
        }
        let run = &raw[start..i];
        if run.len() >= 2 && TICKERS_FOLDED.contains(&skeleton(run).as_str()) {
            return true;
        }
        if run.len() >= 3
            && b.get(i).is_some_and(u8::is_ascii_lowercase)
            && TICKERS_FOLDED.contains(&skeleton(&run[..run.len() - 1]).as_str())
        {
            return true;
        }
    }
    false
}

/// Whether a word holds a strong ticker with at most `STRONG_TICKER_SLACK` more letters.
fn holds_strong_ticker(folded: &str) -> bool {
    STRONG_TICKERS_FOLDED.iter().any(|t| folded.len() <= t.len() + STRONG_TICKER_SLACK && folded.contains(t))
}

/// Whether one folded word is a brand: it contains one, also with doubled letters, or (six letters
/// on) is one with one edit. `strong` is the word folded with 5/s but without rn/m and vv/w.
fn word_is_brand(folded: &str, strong: &str) -> bool {
    BRANDS_FOLDED.iter().any(|brand| {
        folded.contains(brand)
            || holds_doubled(strong.as_bytes(), brand.as_bytes())
            || (brand.len() >= MIN_EDIT_BRAND && one_edit(folded.as_bytes(), brand.as_bytes()))
    })
}

/// Whether a run of consecutive whole words spells `brand`, the last word perhaps with a plural
/// `s` (`Bit Coins`, `Gear Foundations`).
fn words_spell<'a>(words: impl Iterator<Item = &'a str> + Clone, brand: &str) -> bool {
    let mut words = words;
    loop {
        let mut rest = brand;
        for w in words.clone() {
            if w.strip_suffix('s') == Some(rest) {
                return true;
            }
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

/// Whether a name is reserved (RCC-01, RCC-02). Checked on the words as written, with runs of
/// one-character words joined, and again with the filler words dropped, so a filler word can
/// neither hide a brand (`Bitcoin`, `USD Coin`) nor split one (`USD The Coin`), and separators
/// cannot split a ticker (`B.T.C`).
pub fn name_reserved(name: &str) -> bool {
    let raw = joined_words(name);
    let folded: Vec<String> = raw.iter().map(|w| skeleton(w)).collect();
    let all = folded.iter().map(String::as_str);
    let cored = all.clone().filter(|w| !FILLER_FOLDED.contains(w));
    for brand in BRANDS_FOLDED {
        if !WORD_ONLY_BRANDS_FOLDED.contains(&brand) && (words_spell(all.clone(), brand) || words_spell(cored.clone(), brand)) {
            return true;
        }
    }
    for ticker in TICKERS_FOLDED {
        if !WORD_TICKERS_FOLDED.contains(&ticker) && (words_spell(all.clone(), ticker) || words_spell(cored.clone(), ticker)) {
            return true;
        }
    }
    let is_affix = |j: Option<usize>| j.and_then(|j| folded.get(j)).is_some_and(|w| AFFIXES_FOLDED.contains(&w.as_str()));
    for (i, w) in folded.iter().enumerate() {
        if word_is_brand(w, &fold_letters(&raw[i], true))
            || part_is_edited_brand(&raw[i])
            || holds_strong_ticker(w)
            || capital_run_is_ticker(&raw[i])
        {
            return true;
        }
        for ticker in TICKERS_FOLDED {
            if ticker_with_affix(&raw[i], w, ticker, true) {
                return true;
            }
            if w == ticker && (!WORD_TICKERS_FOLDED.contains(&ticker) || is_affix(i.checked_sub(1)) || is_affix(i.checked_add(1))) {
                return true;
            }
        }
    }
    false
}

/// Whether a symbol is reserved: it is or contains a brand (also with doubled letters or one
/// edit), is a ticker, is a ticker with affixes or a version number, holds a strong ticker
/// (RCC-02), or ends/starts with a non-word ticker regardless of length (`OSETH`, `SOLVBTC`,
/// `BRIDGEBTC`, `RESTAKEDETH`, `XRPLEDGER`, `VAULTETHX`; G5-C-02, BTC-42).
pub fn symbol_reserved(symbol: &str) -> bool {
    let s = skeleton(symbol);
    word_is_brand(&s, &fold_letters(symbol, true))
        || part_is_edited_brand(symbol)
        || holds_strong_ticker(&s)
        || SYMBOL_SUFFIX_FOLDED
            .iter()
            .any(|t| s.len() > t.len() && (s.ends_with(t) || s.strip_suffix('x').is_some_and(|r| r.len() > t.len() && r.ends_with(t))))
        || STRONG_TICKERS_FOLDED.iter().any(|t| s.len() > t.len() && s.starts_with(t))
        || TICKERS_FOLDED.iter().any(|t| s == *t || ticker_with_affix(symbol, &s, t, false))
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

/// Which link of a token's metadata a URL is: the image may also be `ipfs://`, and the Telegram,
/// X and Discord links must point at their own sites (RCC-05).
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
/// Hosts the Discord link may use (RCC-05).
pub const DISCORD_HOSTS: [&str; 5] = ["discord.gg", "discord.com", "www.discord.com", "discordapp.com", "www.discordapp.com"];

/// Top-level names that never reach the public internet (special-use and private names), so a
/// link to them points at the reader's own machine or network: `printer.local`, `a.localhost`,
/// `metadata.google.internal` (RCC-05).
pub const PRIVATE_TLDS: [&str; 14] = [
    "localhost", "local", "internal", "intranet", "lan", "home", "corp", "private", "localdomain", "test", "invalid", "arpa",
    "onion", "alt",
];

/// Public domains that answer every name under them with a private or loopback address
/// (`127.0.0.1.nip.io`, `localtest.me`): refused with every subdomain (RCC-05).
pub const LOOPBACK_DOMAINS: [&str; 7] = ["nip.io", "sslip.io", "xip.io", "localtest.me", "lvh.me", "vcap.me", "lacolhost.com"];

/// A link: `https://` and a plain host name (no user part, so `https://tokenator.club@evil` is
/// refused; no IP literal, no punycode label, no private or loopback name, no IPv4 address
/// spelled as labels), then printable ASCII without quotes, angle brackets, backslashes or
/// backticks. An image may also be `ipfs://<cid>` (audit 2026-12-03, P2C-11; re-check RCC-05).
/// `image` picks the image rules, otherwise those of a website.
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
    let tld = host.rsplit('.').next().unwrap_or("");
    let under = |d: &str| host == d || host.strip_suffix(d).is_some_and(|h| h.ends_with('.'));
    // Four numeric labels in a row are an IPv4 address inside a name (`10.0.0.1.example.com`).
    let mut numeric_run = 0;
    let ipv4_inside = host.split('.').any(|l| {
        numeric_run = if l.bytes().all(|b| b.is_ascii_digit()) { numeric_run + 1 } else { 0 };
        numeric_run >= 4
    });
    if PRIVATE_TLDS.contains(&tld) || LOOPBACK_DOMAINS.iter().any(|d| under(d)) || ipv4_inside {
        return Err("BadLink");
    }
    let allowed: &[&str] = match kind {
        LinkKind::Telegram => &TELEGRAM_HOSTS,
        LinkKind::Twitter => &TWITTER_HOSTS,
        LinkKind::Discord => &DISCORD_HOSTS,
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
/// format, invisible, bidi, tag, replacement and noncharacter code points are not, combining
/// marks may not stack, and a description that is not empty must show something: blank-only text
/// (no-break or ideographic spaces, empty lines) is refused (audit 2026-12-03, P2C-12; re-check
/// RCC-05; G3-C-02). ZWNJ, ZWJ and the emoji selector VS16 are allowed after a visible character,
/// at most two in a row, so `❤️`, `⚠️`, flags and ZWJ families pass and cannot be used to hide
/// text (re-check RCC-04).
pub fn description_ok(text: &str) -> bool {
    let banned = |c: char| {
        (c.is_control() && c != '\n')
            || (c as u32 & 0xFFFE) == 0xFFFE
            || matches!(
                c,
                '\u{00AD}' | '\u{034F}' | '\u{0600}'..='\u{0605}' | '\u{061C}' | '\u{06DD}' | '\u{070F}' | '\u{0890}'
                    | '\u{0891}' | '\u{08E2}' | '\u{115F}' | '\u{1160}' | '\u{17B4}' | '\u{17B5}' | '\u{180B}'..='\u{180F}'
                    | '\u{200B}' | '\u{200E}' | '\u{200F}' | '\u{2028}'..='\u{202E}' | '\u{2060}'..='\u{206F}'
                    | '\u{2800}' | '\u{3164}' | '\u{FDD0}'..='\u{FDEF}' | '\u{FE00}'..='\u{FE0E}' | '\u{FEFF}'
                    | '\u{FFA0}' | '\u{FFF0}'..='\u{FFFF}' | '\u{110BD}' | '\u{110CD}' | '\u{13430}'..='\u{1343F}'
                    | '\u{1BCA0}'..='\u{1BCA3}' | '\u{1D173}'..='\u{1D17A}' | '\u{E0000}'..='\u{E0FFF}'
            )
    };
    // Combining marks that may not stack more than two deep: the general blocks, Cyrillic's and
    // Thai's (RCC-05: 300 U+0489 or 400 Thai tone marks on one letter). Pointed Hebrew and Arabic
    // need three, so their marks are not counted.
    let combining = |c: char| {
        matches!(
            c,
            '\u{0300}'..='\u{036F}' | '\u{0483}'..='\u{0489}' | '\u{0E31}' | '\u{0E34}'..='\u{0E3A}' | '\u{0E47}'..='\u{0E4E}'
                | '\u{1AB0}'..='\u{1AFF}' | '\u{1DC0}'..='\u{1DFF}' | '\u{20D0}'..='\u{20FF}' | '\u{FE20}'..='\u{FE2F}'
        )
    };
    let (mut stacked, mut joined) = (0, 0);
    let (mut after_visible, mut shows) = (false, false);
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
        shows |= after_visible;
        stacked = if combining(c) { stacked + 1 } else { 0 };
        if stacked > 2 {
            return false;
        }
    }
    (text.is_empty() || shows) && text.chars().count() <= 500 && text.lines().count() <= 20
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
        assert_eq!(strong(&STRONG_TICKERS), STRONG_TICKERS_FOLDED);
        assert_eq!(strong(&TICKER_AFFIXES), AFFIXES_FOLDED);
        assert_eq!(strong(&GLUED_AFFIXES), GLUED_FOLDED);
        assert_eq!(strong(&SYMBOL_SUFFIX_TICKERS), SYMBOL_SUFFIX_FOLDED);
        assert!(SYMBOL_SUFFIX_FOLDED.iter().all(|t| TICKERS_FOLDED.contains(t) && !WORD_TICKERS_FOLDED.contains(t)));
        for ((t, p), (ft, fp)) in WORD_TICKER_PREFIXES.iter().zip(&WORD_TICKER_PREFIXES_FOLDED) {
            assert_eq!(skeleton(t), *ft);
            assert!(WORD_TICKERS_FOLDED.contains(ft));
            assert_eq!(strong(p), fp.to_vec());
        }
        // Every word ticker and strong ticker is on the ticker list.
        assert!(WORD_TICKERS_FOLDED.iter().chain(&STRONG_TICKERS_FOLDED).all(|t| TICKERS_FOLDED.contains(t)));
        // Name keys compare by `unique_skeleton`; `name_reserved` drops filler by `skeleton`. The
        // two foldings agree on the filler words, so one list serves both.
        assert_eq!(unique(&FILLER_WORDS), FILLER_FOLDED);
        assert_eq!(strong(&FILLER_WORDS), FILLER_FOLDED);
        assert_eq!(unique(&FILLER_SUFFIXES), FILLER_SUFFIXES_FOLDED);
        assert_eq!(unique(&FILLER_PREFIXES), FILLER_PREFIXES_FOLDED);
        assert_eq!(strong(&FILLER_PREFIXES), FILLER_PREFIXES_FOLDED);
    }

    #[test]
    fn one_edit_and_doubled_letters() {
        for (a, b) in [("tethr", "tether"), ("teether", "tether"), ("bltcon", "bltcoln"), ("btlcoln", "bltcoln"), ("etherlum", "ethereum")] {
            assert!(one_edit(a.as_bytes(), b.as_bytes()), "{a} / {b}");
        }
        // Not the first letter, not two edits, not the same word.
        for (a, b) in [("flnance", "blnance"), ("tether", "tether"), ("tlpple", "rlpple"), ("solar", "solana"), ("etherea", "ethereum")] {
            assert!(!one_edit(a.as_bytes(), b.as_bytes()), "{a} / {b}");
        }
        let held = |w: &str, b: &str| holds_doubled(w.as_bytes(), b.as_bytes());
        assert!(held("vaara", "vara") && held("vvara", "vara") && held("vaaracat", "vara") && held("xteethercash", "tether"));
        assert!(!held("trlple", "rlpple") && !held("vra", "vara") && !held("tetter", "tether") && !held("var", "vara"));
        for raw in ["XEtheriumCat", "Etherium2go", "XBinanse", "KusamaaInu", "SOLANNA2"] {
            assert!(part_is_edited_brand(raw), "{raw}");
        }
        // One part: the whole word is `word_is_brand`'s.
        for raw in ["Etherium", "ETHERIUM", "etheriumx", "EtheriumX9X", "McDonald"] {
            assert_eq!(part_is_edited_brand(raw), raw == "EtheriumX9X", "{raw}");
        }
    }
}
