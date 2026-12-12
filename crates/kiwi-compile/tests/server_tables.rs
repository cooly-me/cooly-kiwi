//! The server's tables of `kiwi.toml` are checked with the server's own rules: every case
//! of `fixtures/kiwi-toml/server-tables.toml` (which the server's tests run too) is valid
//! here exactly when it is valid there.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use kiwi_compile::KiwiToml;

#[test]
fn the_engine_and_the_server_agree_on_every_case() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/kiwi-toml/server-tables.toml"
    );
    let cases: toml::Table = toml::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let cases = cases["case"].as_array().unwrap();
    assert!(cases.len() > 20);
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let valid = case["valid"].as_bool().unwrap();
        let parsed = KiwiToml::parse(case["toml"].as_str().unwrap());
        assert_eq!(parsed.is_ok(), valid, "{name}: {parsed:?}");
    }
}
