//! RC-F (re-check 2026-12-04): prints what `tokenator-names` answers for 60 000 pseudo-random and
//! hand-picked inputs, one line each, so a node script can compare the frontend's port
//! (`frontend/src/lib/curve/launch-rules.ts`) field by field:
//!   cargo test -p tokenator-names --test recheck_f_names_vectors -- --nocapture > vectors.txt
//!   node --import ./audit-mythos/f/register.mjs audit-mythos/f/poc-names-diff.mjs vectors.txt
//! S3 (re-check fixes): `is_reserved(key)` became `name_reserved(name)` / `symbol_reserved(symbol)`
//! (RCC-01, RCC-02); the vectors print those. Printing only, no assertion.
use tokenator_names::{check_link, description_ok, name_key, name_ok, name_reserved, symbol_key, symbol_ok, symbol_reserved};

fn hex(s: &str) -> String {
    s.bytes().map(|b| format!("{b:02x}")).collect()
}

fn line(s: &str) {
    let link = |image| match check_link(s, image) {
        Ok(()) => "ok",
        Err(e) => e,
    };
    println!(
        "RECHECKV {} {} {} {} {} {} {} {} {} {}",
        hex(s),
        name_ok(s) as u8,
        symbol_ok(s) as u8,
        if name_key(s).is_empty() { "-".into() } else { name_key(s) },
        if symbol_key(s).is_empty() { "-".into() } else { symbol_key(s) },
        name_reserved(s) as u8,
        symbol_reserved(s) as u8,
        link(false),
        link(true),
        description_ok(s) as u8,
    );
}

#[test]
fn recheck_f_print_vectors() {
    let words = [
        "Pepe", "Coin", "Official", "The", "Real", "Token", "Original", "Vara", "wVARA", "Gear", "Rivr", "RivrDEX",
        "Tokenator", "USDT", "U5DT", "8TC", "Bitcoin", "8itcoin", "Ethereum", "3thereum", "Kusama", "Binance", "rn", "vv",
        "m", "w", "0", "1", "l", "I", "i", "2", "9", "6", "Supporters", "DAO", "Wrapped", "Bridge", "Sol", "Solar", "ADA",
        "Adam", "coin", "tOkEn", "TKN", "DAI", "Daisy", "Dot", "dotty", "x", "A", "Zz", "varaeth", "Gear Tech", "https://",
        "ipfs://", "t.me", "x.com", "evil.example", "a-b.c", "-a.b", "a.b-", "a..b", "user@", ":443", "/path?q=1#f", "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    ];
    let chars: Vec<char> = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,'&!?-_/:@#%\"<>\\`\n\r\t\u{0}\u{7f}\u{a0}\u{ad}\u{301}\u{336}\u{489}\u{34f}\u{61c}\u{115f}\u{1160}\u{17b4}\u{180e}\u{200b}\u{200f}\u{2028}\u{202e}\u{2060}\u{2800}\u{3164}\u{fe0f}\u{feff}\u{ffa0}\u{fff9}\u{e0041}\u{1f600}é中Я"
        .chars()
        .collect();
    let mut seed: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut next = move || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    for w in words {
        line(w);
    }
    line("");
    for len in [63usize, 64, 65, 255, 256, 257, 499, 500, 501] {
        line(&"a".repeat(len));
        line(&format!("https://a.b/{}", "x".repeat(len.saturating_sub(12))));
        line(&format!("ipfs://{}", "b".repeat(len.min(140))));
    }
    for lines in [19usize, 20, 21] {
        line(&"x\n".repeat(lines));
        line(&format!("{}x", "x\n".repeat(lines - 1)));
    }
    for _ in 0..60_000 {
        let mode = next() % 5;
        let mut s = String::new();
        match mode {
            // words glued with separators (names, look-alikes, fillers, reserved)
            0 | 1 => {
                for _ in 0..(1 + next() % 4) {
                    s.push_str(words[(next() % words.len() as u64) as usize]);
                    if next() % 2 == 0 {
                        s.push(chars[(next() % chars.len() as u64) as usize]);
                    }
                }
            }
            // links
            2 => {
                s.push_str(["https://", "http://", "ipfs://", "HTTPS://", "https:/", ""][(next() % 6) as usize]);
                for _ in 0..(1 + next() % 5) {
                    s.push_str(words[(next() % words.len() as u64) as usize]);
                    s.push(['.', '/', '-', '?', '#', '@', ':'][(next() % 7) as usize]);
                }
                s.push_str(words[(next() % words.len() as u64) as usize]);
            }
            // random characters, including the invisible ones
            _ => {
                for _ in 0..(next() % 40) {
                    s.push(chars[(next() % chars.len() as u64) as usize]);
                }
            }
        }
        line(&s);
    }
}
