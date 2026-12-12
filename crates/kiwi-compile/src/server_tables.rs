//! The server's tables of `.kiwi/kiwi.toml` (`[retrieval]`, `[signin]`, `[telemetry]`,
//! `[tokens]`, `[records]`), checked by the engine with the server's own rules, so `kiwi
//! check` and a pull request's check refuse what the server would refuse once it is served.
//!
//! The rules are the server's (`host/packages/server/src/settings.ts`), key for key; the
//! cases of `fixtures/kiwi-toml/server-tables.toml` are run by both sides' tests, so the
//! two never disagree on a file.

use toml::{Table, Value};

use crate::error::{CompileError, Result};

/// The longest secret name, in characters (every platform and adapter keeps it).
pub const SECRET_NAME_MAX: usize = 64;

/// The prefix of every secret governance names.
pub const GOVERNANCE_SECRET_PREFIX: &str = "KIWI_USER_";

/// The most days a sign-in or an agent's token may be set to last.
pub const MAX_DAYS: i64 = 365;

/// Checks the server's tables of a parsed `kiwi.toml`.
pub(crate) fn check(file: &Table) -> Result<()> {
    if let Some(value) = file.get("retrieval") {
        retrieval(table(value, "retrieval")?)?;
    }
    if let Some(value) = file.get("signin") {
        signin(table(value, "signin")?)?;
    }
    if let Some(value) = file.get("telemetry") {
        telemetry(table(value, "telemetry")?)?;
    }
    if let Some(value) = file.get("tokens") {
        let tokens = table(value, "tokens")?;
        only(tokens, "tokens", &["agent_max_days"])?;
        if let Some(v) = tokens.get("agent_max_days") {
            int(v, "tokens.agent_max_days", 1, MAX_DAYS)?;
        }
    }
    if let Some(value) = file.get("records") {
        records(table(value, "records")?)?;
    }
    Ok(())
}

fn invalid(message: String) -> CompileError {
    CompileError::Config(format!("{}: {message}", crate::CONFIG_PATH))
}

fn table<'a>(value: &'a Value, key: &str) -> Result<&'a Table> {
    value
        .as_table()
        .ok_or_else(|| invalid(format!("`{key}` must be a table")))
}

fn only(table: &Table, key: &str, allowed: &[&str]) -> Result<()> {
    match table.keys().find(|k| !allowed.contains(&k.as_str())) {
        Some(unknown) => Err(invalid(format!("`{key}.{unknown}` is not a setting"))),
        None => Ok(()),
    }
}

/// A whole number within `min..=max` (a float with no fraction counts, as in the server).
fn int(value: &Value, key: &str, min: i64, max: i64) -> Result<i64> {
    let number = match value {
        Value::Integer(i) => Some(*i),
        #[allow(clippy::cast_possible_truncation)]
        Value::Float(f) if f.fract() == 0.0 && f.is_finite() && f.abs() < 9.0e15 => Some(*f as i64),
        _ => None,
    };
    match number {
        Some(n) if (min..=max).contains(&n) => Ok(n),
        _ => Err(invalid(format!(
            "`{key}` must be a whole number from {min} to {max}"
        ))),
    }
}

fn number(value: &Value, key: &str, min: f64, max: f64) -> Result<f64> {
    #[allow(clippy::cast_precision_loss)]
    let number = match value {
        Value::Integer(i) => Some(*i as f64),
        Value::Float(f) if f.is_finite() => Some(*f),
        _ => None,
    };
    match number {
        Some(n) if (min..=max).contains(&n) => Ok(n),
        _ => Err(invalid(format!("`{key}` must be a number from {min} to {max}"))),
    }
}

fn boolean(value: &Value, key: &str) -> Result<bool> {
    value
        .as_bool()
        .ok_or_else(|| invalid(format!("`{key}` must be true or false")))
}

fn string<'a>(value: &'a Value, key: &str, min: usize, max: usize) -> Result<&'a str> {
    match value.as_str() {
        Some(s) if (min..=max).contains(&s.encode_utf16().count()) => Ok(s),
        _ => Err(invalid(format!(
            "`{key}` must be text of {min} to {max} characters"
        ))),
    }
}

fn one_of<'a>(value: &'a Value, key: &str, allowed: &[&str]) -> Result<&'a str> {
    match value.as_str() {
        Some(s) if allowed.contains(&s) => Ok(s),
        _ => Err(invalid(format!("`{key}` must be one of {}", allowed.join(", ")))),
    }
}

fn array<'a>(value: &'a Value, key: &str, min: usize, max: usize) -> Result<&'a [Value]> {
    match value.as_array() {
        Some(items) if (min..=max).contains(&items.len()) => Ok(items),
        _ => Err(invalid(format!("`{key}` must list {min} to {max} entries"))),
    }
}

/// An https URL with a host, at most 2,048 characters.
fn https_url(value: &Value, key: &str) -> Result<()> {
    let url = string(value, key, 1, 2_048)?;
    let host = url
        .strip_prefix("https://")
        .map(|rest| rest.split(['/', '?', '#']).next().unwrap_or(""))
        .map(|authority| authority.rsplit('@').next().unwrap_or(""))
        .unwrap_or("");
    let host = host.split(':').next().unwrap_or("");
    let valid = !host.is_empty()
        && !url.chars().any(char::is_whitespace)
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '[' || c == ']');
    if valid {
        Ok(())
    } else {
        Err(invalid(format!("`{key}` must be an https URL")))
    }
}

/// A secret governance may name: the prefix, then `A-Z 0-9 _`, within the length limit.
fn secret_name(value: &Value, key: &str) -> Result<()> {
    let valid = value.as_str().is_some_and(|name| {
        name.len() <= SECRET_NAME_MAX
            && name.strip_prefix(GOVERNANCE_SECRET_PREFIX).is_some_and(|rest| {
                !rest.is_empty()
                    && rest
                        .chars()
                        .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
            })
    });
    if valid {
        Ok(())
    } else {
        Err(invalid(format!(
            "`{key}` must name a secret: {GOVERNANCE_SECRET_PREFIX} then A-Z, 0-9 or _, at most {SECRET_NAME_MAX} characters"
        )))
    }
}

fn retrieval(table: &Table) -> Result<()> {
    for (key, value) in table {
        let name = format!("retrieval.{key}");
        match key.as_str() {
            "map_budget" | "search_budget" | "read_budget" => {
                int(value, &name, 50, 32_000)?;
            }
            "search_limit" => {
                int(value, &name, 1, 50)?;
            }
            "rrf_k" => {
                number(value, &name, 0.0, 10_000.0)?;
            }
            "approved_boost" | "rerank_margin" | "exact_weight" | "bigram_weight" => {
                number(value, &name, 0.0, 1_000.0)?;
            }
            "hidden" => {
                one_of(value, &name, &["invisible", "stub"])?;
            }
            "lexical_weight" => {
                number(value, &name, 0.0, 1.0)?;
            }
            "rerank_top_k" => {
                int(value, &name, 0, 200)?;
            }
            _ => return Err(invalid(format!("`{name}` is not a setting"))),
        }
    }
    Ok(())
}

fn signin(table: &Table) -> Result<()> {
    only(table, "signin", &["provider", "grant_days", "oidc"])?;
    let provider = match table.get("provider") {
        Some(v) => Some(one_of(v, "signin.provider", &["github", "oidc"])?),
        None => None,
    };
    if let Some(v) = table.get("grant_days") {
        int(v, "signin.grant_days", 1, MAX_DAYS)?;
    }
    match table.get("oidc") {
        Some(value) => {
            let oidc = self::table(value, "signin.oidc")?;
            only(
                oidc,
                "signin.oidc",
                &["issuer", "client_id", "client_secret", "scopes"],
            )?;
            https_url(
                oidc.get("issuer")
                    .ok_or_else(|| invalid("`signin.oidc.issuer` is required".into()))?,
                "signin.oidc.issuer",
            )?;
            string(
                oidc.get("client_id")
                    .ok_or_else(|| invalid("`signin.oidc.client_id` is required".into()))?,
                "signin.oidc.client_id",
                1,
                512,
            )?;
            if let Some(v) = oidc.get("client_secret") {
                secret_name(v, "signin.oidc.client_secret")?;
            }
            if let Some(v) = oidc.get("scopes") {
                for scope in array(v, "signin.oidc.scopes", 0, 16)? {
                    string(scope, "signin.oidc.scopes", 1, 64)?;
                }
            }
        }
        None if provider == Some("oidc") => {
            return Err(invalid("provider = \"oidc\" needs [signin.oidc]".into()));
        }
        None => {}
    }
    Ok(())
}

/// A destination's name: a lowercase letter, then lowercase letters, digits, `_` or `-`.
fn destination_name(name: &str) -> bool {
    name.len() <= 64
        && name.starts_with(|c: char| c.is_ascii_lowercase())
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

/// An event type (`kiwi.build.published`) or a prefix of them (`kiwi.build.*`, `kiwi.*`).
fn event_pattern(pattern: &str) -> bool {
    let exact = pattern.strip_suffix(".*").unwrap_or(pattern);
    let Some(rest) = exact.strip_prefix("kiwi") else {
        return false;
    };
    rest.is_empty()
        || rest.strip_prefix('.').is_some_and(|parts| {
            parts
                .split('.')
                .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_lowercase() || c == '_'))
        })
}

fn telemetry(table: &Table) -> Result<()> {
    only(
        table,
        "telemetry",
        &["record_requests", "archive", "otlp", "webhooks"],
    )?;
    if let Some(v) = table.get("record_requests") {
        boolean(v, "telemetry.record_requests")?;
    }
    if let Some(v) = table.get("archive") {
        boolean(v, "telemetry.archive")?;
    }
    if let Some(value) = table.get("otlp") {
        let otlp = self::table(value, "telemetry.otlp")?;
        only(otlp, "telemetry.otlp", &["endpoint", "headers_secret"])?;
        https_url(
            otlp.get("endpoint")
                .ok_or_else(|| invalid("`telemetry.otlp.endpoint` is required".into()))?,
            "telemetry.otlp.endpoint",
        )?;
        if let Some(v) = otlp.get("headers_secret") {
            secret_name(v, "telemetry.otlp.headers_secret")?;
        }
    }
    if let Some(value) = table.get("webhooks") {
        for (name, hook) in self::table(value, "telemetry.webhooks")? {
            if !destination_name(name) {
                return Err(invalid(format!(
                    "`telemetry.webhooks.{name}`: a destination's name is a lowercase letter, then up to 63 lowercase letters, digits, _ or -"
                )));
            }
            let key = format!("telemetry.webhooks.{name}");
            let hook = self::table(hook, &key)?;
            only(hook, &key, &["url", "secret", "events", "batch"])?;
            https_url(
                hook.get("url")
                    .ok_or_else(|| invalid(format!("`{key}.url` is required")))?,
                &format!("{key}.url"),
            )?;
            secret_name(
                hook.get("secret")
                    .ok_or_else(|| invalid(format!("`{key}.secret` is required")))?,
                &format!("{key}.secret"),
            )?;
            if let Some(v) = hook.get("events") {
                for event in array(v, &format!("{key}.events"), 1, 32)? {
                    if !event.as_str().is_some_and(event_pattern) {
                        return Err(invalid(format!(
                            "`{key}.events` lists event types (`kiwi.audit`) or prefixes (`kiwi.build.*`)"
                        )));
                    }
                }
            }
            if let Some(v) = hook.get("batch") {
                int(v, &format!("{key}.batch"), 1, 100)?;
            }
        }
    }
    Ok(())
}

/// A corpus's name: 1 to 128 of `A-Z a-z 0-9 . _ -`, not starting with `.`.
fn corpus_name(name: &str) -> bool {
    (1..=128).contains(&name.len())
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
}

/// A record path prefix: relative, at most 201 characters, ending in `/`.
fn record_prefix(prefix: &str) -> bool {
    (2..=201).contains(&prefix.len())
        && prefix.ends_with('/')
        && !prefix.starts_with('/')
        && prefix
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/'))
}

fn records(table: &Table) -> Result<()> {
    for (name, corpus) in table {
        if !corpus_name(name) {
            return Err(invalid(format!(
                "`records.{name}`: a record corpus's name is 1 to 128 of A-Z, a-z, 0-9, ., _ or -, not starting with ."
            )));
        }
        let key = format!("records.{name}");
        let corpus = self::table(corpus, &key)?;
        only(corpus, &key, &["prefixes", "max_rows"])?;
        let prefixes = corpus
            .get("prefixes")
            .ok_or_else(|| invalid(format!("`{key}.prefixes` is required")))?;
        for prefix in array(prefixes, &format!("{key}.prefixes"), 1, 64)? {
            if !prefix.as_str().is_some_and(record_prefix) {
                return Err(invalid(format!(
                    "`{key}.prefixes` lists relative path prefixes, each ending in /"
                )));
            }
        }
        if let Some(v) = corpus.get("max_rows") {
            int(v, &format!("{key}.max_rows"), 1, 10_000_000)?;
        }
    }
    Ok(())
}
