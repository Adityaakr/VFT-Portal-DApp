//! The new Classic factory keeps the interface its consumers are built against.
//!
//! The frontend (`frontend/src/lib/sails/meme-factory.idl`) and the indexer
//! (`indexer/assets/meme-factory.idl`) use the live factory's interface. Every type, constructor,
//! method, query and event in those files must be in the generated IDL with the same shape; the
//! new factory may only add methods, queries, and events or enum variants after the existing ones.
//! The one exception is `REMOVED`: the live factory's instant admin powers, dropped on purpose
//! (re-check RCC-14, owners' decision OD-6). No consumer calls them: the frontend's generated
//! client has them but nothing in the app uses them, and the indexer reads events only.
//!
//! `contracts/meme-factory/wasm/meme-factory.idl` is an older build of the source in this repo:
//! its methods return `result (null, MemeError)` and its config lacks `gas_for_reply_deposit`.
//! The live factory, and so its consumers, moved away from it; the last test pins exactly those
//! differences so any other drift fails.

use classic_factory_app::ClassicFactoryProgram;
use sails_idl_parser::ast::{parse_idl, EnumVariant, Program, TypeDecl, TypeDef, TypeId};
use std::{collections::BTreeSet, path::PathBuf};

fn repo(path: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..").join(path)
}

fn read(path: &str) -> String {
    std::fs::read_to_string(repo(path)).unwrap_or_else(|e| panic!("{path}: {e}"))
}

fn generated_idl() -> String {
    let mut idl = Vec::new();
    sails_idl_gen::program::generate_idl::<ClassicFactoryProgram>(&mut idl).expect("IDL generates");
    String::from_utf8(idl).unwrap()
}

fn parse(text: &str, what: &str) -> Program {
    parse_idl(text).unwrap_or_else(|e| panic!("{what} does not parse: {e}"))
}

// Canonical text of a type, without doc comments.

fn decl(t: &TypeDecl) -> String {
    match t {
        TypeDecl::Vector(item) => format!("vec {}", decl(item)),
        TypeDecl::Array { item, len } => format!("[{}, {len}]", decl(item)),
        TypeDecl::Map { key, value } => format!("map ({}, {})", decl(key), decl(value)),
        TypeDecl::Optional(item) => format!("opt {}", decl(item)),
        TypeDecl::Result { ok, err } => format!("result ({}, {})", decl(ok), decl(err)),
        TypeDecl::Id(TypeId::Primitive(p)) => format!("{p:?}").to_lowercase(),
        TypeDecl::Id(TypeId::UserDefined(name)) => name.clone(),
        TypeDecl::Def(def) => type_def(def),
    }
}

fn type_def(def: &TypeDef) -> String {
    match def {
        TypeDef::Struct(s) => {
            let fields: Vec<String> = s
                .fields()
                .iter()
                .map(|f| match f.name() {
                    Some(name) => format!("{name}: {}", decl(f.type_decl())),
                    None => decl(f.type_decl()),
                })
                .collect();
            format!("struct {{ {} }}", fields.join(", "))
        }
        TypeDef::Enum(e) => format!("enum {{ {} }}", e.variants().iter().map(variant).collect::<Vec<_>>().join(", ")),
    }
}

fn variant(v: &EnumVariant) -> String {
    match v.type_decl() {
        Some(t) => format!("{}: {}", v.name(), decl(t)),
        None => v.name().to_string(),
    }
}

fn params(p: &[sails_idl_parser::ast::FuncParam]) -> String {
    p.iter().map(|p| format!("{}: {}", p.name(), decl(p.type_decl()))).collect::<Vec<_>>().join(", ")
}

/// Commands of the live interface the new factory drops on purpose (RCC-14): the code id is fixed
/// by the constructor, there is one admin handed over through the timelock, and the gas settings
/// change only through the timelock.
const REMOVED: [&str; 5] = ["AddAdminToFactory", "RemoveAdminFromFactory", "UpdateCodeId", "UpdateGasForProgram", "UpdateGasForReplyDeposit"];

/// Every way `new` fails to keep an item of `old`, one line each.
fn drift(old: &Program, new: &Program) -> Vec<String> {
    let mut out = Vec::new();
    for t in old.types() {
        match new.types().iter().find(|n| n.name() == t.name()) {
            None => out.push(format!("type {}: missing", t.name())),
            Some(n) => match (t.def(), n.def()) {
                // Variants are encoded by index: new ones may only follow the old ones.
                (TypeDef::Enum(o), TypeDef::Enum(nv)) => {
                    let (o, nv): (Vec<_>, Vec<_>) = (o.variants().iter().map(variant).collect(), nv.variants().iter().map(variant).collect());
                    if nv.len() < o.len() || nv[..o.len()] != o[..] {
                        out.push(format!("type {}: {} -> {}", t.name(), type_def(t.def()), type_def(n.def())));
                    }
                }
                (o, nv) if type_def(o) != type_def(nv) => {
                    out.push(format!("type {}: {} -> {}", t.name(), type_def(o), type_def(nv)))
                }
                _ => {}
            },
        }
    }
    let new_ctors = new.ctor().map(|c| c.funcs()).unwrap_or_default();
    for f in old.ctor().map(|c| c.funcs()).unwrap_or_default() {
        match new_ctors.iter().find(|n| n.name() == f.name()) {
            None => out.push(format!("constructor {}: missing", f.name())),
            Some(n) if params(n.params()) != params(f.params()) => {
                out.push(format!("constructor {}: ({}) -> ({})", f.name(), params(f.params()), params(n.params())))
            }
            _ => {}
        }
    }
    for s in old.services() {
        let Some(ns) = new.services().iter().find(|n| n.name() == s.name()) else {
            out.push(format!("service {}: missing", s.name()));
            continue;
        };
        for f in s.funcs() {
            let shape = |f: &sails_idl_parser::ast::ServiceFunc| {
                format!("{}({}) -> {}", if f.is_query() { "query " } else { "" }, params(f.params()), decl(f.output()))
            };
            match ns.funcs().iter().find(|n| n.name() == f.name()) {
                None if REMOVED.contains(&f.name()) => {}
                None => out.push(format!("{}.{}: missing", s.name(), f.name())),
                Some(n) if shape(n) != shape(f) => out.push(format!("{}.{}: {} -> {}", s.name(), f.name(), shape(f), shape(n))),
                _ => {}
            }
        }
        let (old_events, new_events): (Vec<_>, Vec<_>) =
            (s.events().iter().map(variant).collect(), ns.events().iter().map(variant).collect());
        if new_events.len() < old_events.len() || new_events[..old_events.len()] != old_events[..] {
            out.push(format!("{} events: {old_events:?} -> {new_events:?}", s.name()));
        }
    }
    out
}

/// Items of `new` that `old` does not have.
fn additions(old: &Program, new: &Program) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for t in new.types() {
        if !old.types().iter().any(|o| o.name() == t.name()) {
            out.insert(format!("type {}", t.name()));
        }
    }
    for s in new.services() {
        let os = old.services().iter().find(|o| o.name() == s.name());
        for f in s.funcs() {
            if !os.is_some_and(|os| os.funcs().iter().any(|o| o.name() == f.name())) {
                out.insert(format!("{}.{}{}", s.name(), if f.is_query() { "query " } else { "" }, f.name()));
            }
        }
        for e in s.events() {
            if !os.is_some_and(|os| os.events().iter().any(|o| o.name() == e.name())) {
                out.insert(format!("{} event {}", s.name(), e.name()));
            }
        }
    }
    out
}

#[test]
fn every_item_of_the_live_interface_is_kept() {
    let new = parse(&generated_idl(), "generated IDL");
    for path in ["indexer/assets/meme-factory.idl", "frontend/src/lib/sails/meme-factory.idl"] {
        let old = parse(&read(path), path);
        let drift = drift(&old, &new);
        assert!(drift.is_empty(), "{path}: items changed or missing:\n{}", drift.join("\n"));
        let expected: BTreeSet<String> = [
            "type FactoryChange",
            "type PendingSpawn",
            "type QueuedChange",
            "type SpawnResolution",
            "MemeFactory.AcceptAdmin",
            "MemeFactory.ApplyChange",
            "MemeFactory.CancelChange",
            "MemeFactory.ClaimPayout",
            "MemeFactory.ClearAdminNomination",
            "MemeFactory.QueueChange",
            "MemeFactory.ResolveSpawn",
            "MemeFactory.query AddressOf",
            "MemeFactory.query GasForReplyDeposit",
            "MemeFactory.query MemeCoinsPage",
            "MemeFactory.query MemeIdOf",
            "MemeFactory.query NameTaken",
            "MemeFactory.query PendingAdmin",
            "MemeFactory.query PendingPayout",
            "MemeFactory.query PendingSpawn",
            "MemeFactory.query QueuedChanges",
            "MemeFactory.query SymbolTaken",
            "MemeFactory event GasForReplyDepositUpdated",
            "MemeFactory event AdminRemoved",
            "MemeFactory event SpawnFailed",
            "MemeFactory event ChangeQueued",
            "MemeFactory event ChangeApplied",
            "MemeFactory event ChangeCancelled",
            "MemeFactory event AdminNominated",
            "MemeFactory event AdminAccepted",
            "MemeFactory event SpawnPending",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        assert_eq!(additions(&old, &new), expected, "{path}: unexpected additions");
    }
}

#[test]
fn the_committed_idl_copy_is_current() {
    assert_eq!(
        read("contracts/launchpad/idl/classic_factory.idl"),
        generated_idl(),
        "copy target/wasm32-gear/release/classic_factory.idl to contracts/launchpad/idl/classic_factory.idl"
    );
}

/// The older source IDL differs from the live one in exactly these items, all of which the new
/// factory takes from the live interface.
#[test]
fn differences_from_the_older_source_idl_are_the_live_interfaces() {
    let old = parse(&read("contracts/meme-factory/wasm/meme-factory.idl"), "meme-factory.idl");
    let new = parse(&generated_idl(), "generated IDL");
    let result = "result (null, MemeError)";
    let mut expected = vec![
        "type InitConfigFactory: struct { meme_code_id: codeid, factory_admin_account: vec actorid, gas_for_program: u64 } \
         -> struct { meme_code_id: codeid, factory_admin_account: vec actorid, gas_for_program: u64, gas_for_reply_deposit: u64 }"
            .to_string(),
        "type MemeError: missing".to_string(),
        format!("MemeFactory.CreateFungibleProgram: (init: Init) -> {result} -> (init: Init) -> actorid"),
        format!("MemeFactory.RemoveMeme: (meme_id: u64) -> {result} -> (meme_id: u64) -> null"),
    ];
    let mut got = drift(&old, &new);
    expected.sort();
    got.sort();
    assert_eq!(got, expected);
}
