use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::protocol::{unix_timestamp_ms, PeerOs};
use crate::CoreError;

/// Fixed 12-byte X.509 Ed25519 SubjectPublicKeyInfo (SPKI) DER prefix matching WebCrypto `exportKey("spki")`.
pub const ED25519_SPKI_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

const IDENTITY_KEY_FILE: &str = "identity.key";
const TRUSTED_DEVICES_FILE: &str = "trusted_devices.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HelloAuth {
    Ed25519,
    HttpLanFallback,
}

#[derive(Debug, Clone)]
pub struct LocalIdentity {
    pub device_id: String,
    pub device_name: String,
    pub os: PeerOs,
    pub public_key_b64url: String,
    signing_key: SigningKey,
}

impl LocalIdentity {
    pub fn load_or_create(
        data_dir: &Path,
        device_name: String,
        os: PeerOs,
    ) -> Result<Self, CoreError> {
        fs::create_dir_all(data_dir)?;
        let key_path = data_dir.join(IDENTITY_KEY_FILE);

        let signing_key = if key_path.exists() {
            let bytes = fs::read(&key_path)?;
            if bytes.len() != 32 {
                return Err(CoreError::Identity(format!(
                    "invalid identity key length: expected 32 bytes, got {}",
                    bytes.len()
                )));
            }
            let mut seed = [0u8; 32];
            seed.copy_from_slice(&bytes);
            SigningKey::from_bytes(&seed)
        } else {
            let mut seed = [0u8; 32];
            OsRng.fill_bytes(&mut seed);
            write_secret_key_file(&key_path, &seed)?;
            SigningKey::from_bytes(&seed)
        };

        Ok(Self::from_signing_key(signing_key, device_name, os))
    }

    pub fn from_signing_key(signing_key: SigningKey, device_name: String, os: PeerOs) -> Self {
        let verifying_key = signing_key.verifying_key();
        let mut spki_bytes = [0u8; 44];
        spki_bytes[..12].copy_from_slice(&ED25519_SPKI_PREFIX);
        spki_bytes[12..].copy_from_slice(verifying_key.as_bytes());

        let public_key_b64url = URL_SAFE_NO_PAD.encode(spki_bytes);
        let hash_hex = hex::encode_upper(Sha256::digest(spki_bytes));
        let device_id = format!(
            "KD-{}-{}-{}",
            &hash_hex[0..4],
            &hash_hex[4..8],
            &hash_hex[8..12]
        );

        Self {
            device_id,
            device_name,
            os,
            public_key_b64url,
            signing_key,
        }
    }

    pub fn sign_hello(&self, local_dtls_fp: &str, remote_dtls_fp: &str, nonce: &str) -> String {
        let message = format!("klipdrop-v1:{local_dtls_fp}:{remote_dtls_fp}:{nonce}");
        let sig = self.signing_key.sign(message.as_bytes());
        URL_SAFE_NO_PAD.encode(sig.to_bytes())
    }
}

pub fn generate_nonce() -> String {
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn verify_hello(
    public_key_b64url: &str,
    sig_b64url: &str,
    remote_dtls_fp: &str,
    local_dtls_fp: &str,
    nonce: &str,
    allow_http_lan_fallback: bool,
) -> Option<HelloAuth> {
    let message = format!("klipdrop-v1:{remote_dtls_fp}:{local_dtls_fp}:{nonce}");
    let key_bytes = URL_SAFE_NO_PAD
        .decode(public_key_b64url.trim_end_matches('='))
        .ok()?;

    if key_bytes.len() == 44 {
        if key_bytes[..12] != ED25519_SPKI_PREFIX {
            return None;
        }
        let mut raw_pub = [0u8; 32];
        raw_pub.copy_from_slice(&key_bytes[12..44]);
        let verifying_key = VerifyingKey::from_bytes(&raw_pub).ok()?;

        let sig_bytes = URL_SAFE_NO_PAD
            .decode(sig_b64url.trim_end_matches('='))
            .ok()?;
        let sig_arr: [u8; 64] = sig_bytes.try_into().ok()?;
        let sig = Signature::from_bytes(&sig_arr);

        if verifying_key.verify_strict(message.as_bytes(), &sig).is_ok() {
            return Some(HelloAuth::Ed25519);
        }
        return None;
    }

    if key_bytes.len() == 32 && allow_http_lan_fallback {
        let mut hasher = Sha256::new();
        hasher.update(&key_bytes);
        hasher.update(message.as_bytes());
        let expected = hasher.finalize();

        let provided = hex::decode(sig_b64url.trim()).ok()?;
        if provided.len() != expected.len() {
            return None;
        }
        let mut diff = 0u8;
        for (a, b) in expected.iter().zip(provided.iter()) {
            diff |= a ^ b;
        }
        if diff == 0 {
            return Some(HelloAuth::HttpLanFallback);
        }
    }

    None
}

pub fn compute_sas_6digit(pubkey_a: &str, pubkey_b: &str, fp_a: &str, fp_b: &str) -> String {
    let (pk_lo, pk_hi) = if pubkey_a <= pubkey_b {
        (pubkey_a, pubkey_b)
    } else {
        (pubkey_b, pubkey_a)
    };
    let (fp_lo, fp_hi) = if fp_a <= fp_b {
        (fp_a, fp_b)
    } else {
        (fp_b, fp_a)
    };
    let input = format!("{pk_lo}|{pk_hi}|{fp_lo}|{fp_hi}");
    let digest = Sha256::digest(input.as_bytes());
    let num = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]) % 1_000_000;
    format!("{num:06}")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedPeerRecord {
    pub device_id: String,
    pub device_name: String,
    pub public_key: String,
    pub trusted_at: u64,
}

#[derive(Debug, Clone)]
pub struct TrustedDeviceStore {
    path: PathBuf,
    peers: HashMap<String, TrustedPeerRecord>,
}

impl TrustedDeviceStore {
    pub fn load(data_dir: &Path) -> Result<Self, CoreError> {
        fs::create_dir_all(data_dir)?;
        let path = data_dir.join(TRUSTED_DEVICES_FILE);
        let peers = if path.exists() {
            let raw = fs::read_to_string(&path)?;
            if raw.trim().is_empty() {
                HashMap::new()
            } else {
                serde_json::from_str(&raw).map_err(|e| {
                    CoreError::Identity(format!("failed to parse {}: {e}", path.display()))
                })?
            }
        } else {
            HashMap::new()
        };
        Ok(Self { path, peers })
    }

    pub fn is_trusted(&self, public_key: &str) -> bool {
        self.peers.contains_key(public_key)
    }

    pub fn set_trusted(
        &mut self,
        public_key: String,
        device_id: String,
        device_name: String,
        trusted: bool,
    ) -> Result<(), CoreError> {
        if trusted {
            self.peers.insert(
                public_key.clone(),
                TrustedPeerRecord {
                    device_id,
                    device_name,
                    public_key,
                    trusted_at: unix_timestamp_ms(),
                },
            );
        } else {
            self.peers.remove(&public_key);
        }
        self.persist_atomic()
    }

    pub fn list_trusted(&self) -> Vec<TrustedPeerRecord> {
        let mut out: Vec<TrustedPeerRecord> = self.peers.values().cloned().collect();
        out.sort_by(|a, b| a.device_id.cmp(&b.device_id));
        out
    }

    fn persist_atomic(&self) -> Result<(), CoreError> {
        let parent = self
            .path
            .parent()
            .ok_or_else(|| CoreError::Identity("invalid trusted store path".to_owned()))?;
        fs::create_dir_all(parent)?;
        let tmp_path = parent.join(format!("{TRUSTED_DEVICES_FILE}.{}.tmp", uuid::Uuid::new_v4()));
        let json = serde_json::to_string_pretty(&self.peers)
            .map_err(|e| CoreError::Identity(format!("failed to serialize trusted store: {e}")))?;
        {
            let mut f = OpenOptions::new()
                .create(true)
                .truncate(true)
                .write(true)
                .open(&tmp_path)?;
            f.write_all(json.as_bytes())?;
            f.sync_all()?;
        }
        fs::rename(&tmp_path, &self.path)?;
        Ok(())
    }
}

fn write_secret_key_file(path: &Path, seed: &[u8; 32]) -> Result<(), CoreError> {
    let parent = path
        .parent()
        .ok_or_else(|| CoreError::Identity("invalid identity key path".to_owned()))?;
    let tmp_path = parent.join(format!("{IDENTITY_KEY_FILE}.{}.tmp", uuid::Uuid::new_v4()));

    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut f = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&tmp_path)?;
        f.write_all(seed)?;
        f.sync_all()?;
        fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))?;
    }

    #[cfg(not(unix))]
    {
        let mut f = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&tmp_path)?;
        f.write_all(seed)?;
        f.sync_all()?;
    }

    fs::rename(&tmp_path, path)?;
    Ok(())
}
