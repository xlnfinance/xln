//! A managed H1 receives all three secrets once. File-based launches keep their
//! optional adapter-only pipe, including the runtime seed consistency check.

use super::{argument, parse_hex32};
use std::io::Read;
use xln_rscore_process::runtime_adapter::{auth::AdapterAuthConfig, config};

const SEED_FILE: &str = "--runtime-seed-file";
const KEY_FILE: &str = "--entity-encryption-private-key-file";

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ManagedPayload {
    runtime_seed: String,
    entity_encryption_private_key: String,
    radapter_auth_seed: String,
}

pub(super) struct LiveSecrets {
    pub(super) runtime_seed: String,
    pub(super) entity_encryption_private_key: [u8; 32],
    adapter_seed: Option<String>,
}

impl LiveSecrets {
    pub(super) fn managed(&self) -> bool {
        self.adapter_seed.is_some()
    }

    pub(super) fn adapter_auth(
        self,
        runtime_id: &str,
    ) -> Result<Option<AdapterAuthConfig>, String> {
        let seed = self.runtime_seed.trim();
        match &self.adapter_seed {
            Some(auth) => config::auth_from_seed(auth, seed, runtime_id).map(Some),
            None => config::inherited_auth(seed, runtime_id),
        }
    }
}

fn managed_mode(args: &[String]) -> Result<bool, String> {
    let mut managed = false;
    let mut file = false;
    for arg in args {
        let name = arg.split_once('=').map_or(arg.as_str(), |(key, _)| key);
        match name {
            "--managed-stdin" if managed || name != arg.as_str() => {
                return Err("RRS_RUNTIME_MANAGED_STDIN_INVALID".into());
            }
            "--managed-stdin" => managed = true,
            SEED_FILE | KEY_FILE => file = true,
            _ => {}
        }
    }
    if managed && file {
        return Err("RRS_RUNTIME_SECRET_SOURCE_CONFLICT".into());
    }
    Ok(managed)
}

fn managed_secrets(fd: Option<&str>, reader: impl Read) -> Result<LiveSecrets, String> {
    if fd != Some("0") {
        return Err("CHILD_SECRET_FD_INVALID".into());
    }
    let payload: ManagedPayload = config::read_child_secret_object(reader)?;
    if payload.radapter_auth_seed.trim().is_empty() {
        return Err("RADAPTER_AUTH_SEED_REQUIRED".into());
    }
    Ok(LiveSecrets {
        runtime_seed: payload.runtime_seed,
        entity_encryption_private_key: parse_hex32(
            &payload.entity_encryption_private_key,
            "HTLC_SECRET",
        )?,
        adapter_seed: Some(payload.radapter_auth_seed),
    })
}

pub(super) fn load(args: &[String]) -> Result<LiveSecrets, String> {
    let fd = std::env::var("XLN_CHILD_SECRET_FD").ok();
    load_from(args, fd.as_deref(), std::io::stdin().lock())
}

fn load_from(args: &[String], fd: Option<&str>, reader: impl Read) -> Result<LiveSecrets, String> {
    let secrets = if managed_mode(args)? {
        managed_secrets(fd, reader)?
    } else {
        let seed_path = argument(args, SEED_FILE)?;
        let key = std::fs::read_to_string(argument(args, KEY_FILE)?)
            .map_err(|error| format!("RRS_RUNTIME_HTLC_SECRET_READ:{error}"))?;
        LiveSecrets {
            runtime_seed: std::fs::read_to_string(seed_path)
                .map_err(|error| format!("RRS_RUNTIME_SEED_READ:{error}"))?,
            entity_encryption_private_key: parse_hex32(key.trim(), "HTLC_SECRET")?,
            adapter_seed: None,
        }
    };
    if secrets.runtime_seed.trim().is_empty() {
        return Err("RRS_RUNTIME_SEED_EMPTY".into());
    }
    Ok(secrets)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload() -> String {
        serde_json::json!({
            "runtimeSeed": "managed test",
            "entityEncryptionPrivateKey": format!("0x{}", "ab".repeat(32)),
            "radapterAuthSeed": "test".repeat(16),
        })
        .to_string()
    }

    fn decode(bytes: &[u8]) -> Result<LiveSecrets, String> {
        load_from(&["--managed-stdin".into()], Some("0"), bytes)
    }

    #[test]
    fn managed_pipe_binds_adapter_identity_and_enforces_the_byte_limit() {
        let mut bytes = payload().into_bytes();
        bytes.resize(64 * 1024, b' ');
        let secrets = decode(&bytes).unwrap();
        assert!(secrets.runtime_seed == "managed test");
        assert!(secrets.entity_encryption_private_key == [0xab; 32]);
        let address = xln_rscore_crypto::derive_signer_address("managed test", "1").unwrap();
        let runtime_id = format!("0x{}", hex::encode(address));
        assert!(secrets.adapter_auth(&runtime_id).unwrap().is_some());
        assert!(
            decode(&bytes)
                .unwrap()
                .adapter_auth(&format!("0x{}", "00".repeat(20)))
                .is_err()
        );
        bytes.push(b' ');
        assert!(matches!(decode(&bytes), Err(err) if err == "CHILD_SECRET_PAYLOAD_SIZE_INVALID"));
        assert!(decode(&[]).is_err());
    }

    #[test]
    fn managed_pipe_requires_exact_fields_and_redacts_decode_errors() {
        let valid = payload();
        for invalid in [
            valid.replace("runtimeSeed", "runtime_seed"),
            valid.replace("radapterAuthSeed", "auth"),
            valid.replace("managed test", "   "),
            valid.replace("0xab", "0xAB"),
            valid.replacen('{', r#"{"unknown":"private","#, 1),
            valid.replacen('{', r#"{"runtimeSeed":"private","#, 1),
            valid.replace(r#""managed test""#, "7"),
            format!("{valid}{valid}"),
            format!(r#"["private","0x{}","auth"]"#, "ab".repeat(32)),
        ] {
            assert!(
                matches!(decode(invalid.as_bytes()), Err(err) if matches!(err.as_str(),
                    "CHILD_SECRET_PAYLOAD_INVALID" | "RRS_RUNTIME_SEED_EMPTY" | "RRS_RUNTIME_HTLC_SECRET_FORMAT"
                ))
            );
        }
        let empty_auth = valid.replace(&"test".repeat(16), " ");
        assert!(
            matches!(decode(empty_auth.as_bytes()), Err(err) if err == "RADAPTER_AUTH_SEED_REQUIRED")
        );
        assert!(decode(br#"{"runtimeSeed":"private","radapterAuthSeed":"private"}"#).is_err());
    }

    #[test]
    fn managed_pipe_is_explicit_and_cannot_mix_with_files() {
        let args = ["--managed-stdin".to_string()];
        for fd in [None, Some(""), Some("1"), Some(" 0")] {
            assert!(
                matches!(load_from(&args, fd, payload().as_bytes()), Err(err) if err == "CHILD_SECRET_FD_INVALID")
            );
        }
        for arg in [
            SEED_FILE,
            KEY_FILE,
            "--managed-stdin",
            "--runtime-seed-file=x",
        ] {
            assert!(managed_mode(&[args[0].clone(), arg.into()]).is_err());
        }
        assert!(managed_mode(&["--managed-stdin=true".into()]).is_err());
    }

    #[test]
    fn file_launch_keeps_the_optional_adapter_pipe_unread() {
        let dir = std::env::temp_dir().join(format!("xlnrs-live-files-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let seed = dir.join("seed");
        let key = dir.join("key");
        std::fs::write(&seed, "file fixture\n").unwrap();
        std::fs::write(&key, format!("0x{}\n", "ab".repeat(32))).unwrap();
        let mut pipe = std::io::Cursor::new(b"adapter payload");
        let args = [
            SEED_FILE.into(),
            seed.to_str().unwrap().into(),
            KEY_FILE.into(),
            key.to_str().unwrap().into(),
        ];
        let result = load_from(&args, Some("0"), &mut pipe);
        std::fs::remove_dir_all(dir).unwrap();
        let secrets = result.unwrap();
        assert!(secrets.runtime_seed.trim() == "file fixture");
        assert!(secrets.entity_encryption_private_key == [0xab; 32]);
        assert!(secrets.adapter_seed.is_none());
        assert_eq!(pipe.position(), 0);
    }
}
