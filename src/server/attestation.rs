use crate::AttestationRequirement;
use base64::Engine;
use data_encoding::BASE32;
use hmac::{Hmac, KeyInit, Mac};
use rocket::serde::{Deserialize, Serialize};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use subtle::{Choice, ConstantTimeEq};
use utoipa::ToSchema;

use super::models::PasteViewQuery;

#[derive(Serialize, Deserialize, ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AttestationRequest {
    Totp {
        secret: String,
        #[serde(default)]
        digits: Option<u32>,
        #[serde(default)]
        step: Option<u64>,
        #[serde(default)]
        allowed_drift: Option<u32>,
        #[serde(default)]
        issuer: Option<String>,
    },
    SharedSecret {
        secret: String,
    },
}

#[derive(Copy, Clone)]
pub enum AttestationVerdict {
    Granted,
    Prompt { invalid: bool },
}

type HmacSha1 = Hmac<Sha1>;

pub fn verify_attestation(
    requirement: &AttestationRequirement,
    query: &PasteViewQuery,
    now: i64,
) -> AttestationVerdict {
    match requirement {
        AttestationRequirement::Totp {
            secret,
            digits,
            step,
            allowed_drift,
            ..
        } => {
            let code = match query.code.as_deref() {
                Some(value) if !value.trim().is_empty() => value.trim(),
                _ => return AttestationVerdict::Prompt { invalid: false },
            };
            if verify_totp(secret, code, *digits, *step, *allowed_drift, now) {
                AttestationVerdict::Granted
            } else {
                AttestationVerdict::Prompt { invalid: true }
            }
        }
        AttestationRequirement::SharedSecret { hash } => {
            let provided = match query.attest.as_deref() {
                Some(value) if !value.is_empty() => value,
                _ => return AttestationVerdict::Prompt { invalid: false },
            };
            let digest: [u8; 32] = Sha256::digest(provided.as_bytes()).into();
            if sha256_b64_matches(&digest, hash) {
                AttestationVerdict::Granted
            } else {
                AttestationVerdict::Prompt { invalid: true }
            }
        }
    }
}

/// Compare a SHA-256 digest to a standard-base64 stored hash in constant time.
fn sha256_b64_matches(actual: &[u8], encoded_expected: &str) -> bool {
    let mut expected = [0u8; 32];
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(encoded_expected)
        .ok();
    let valid_len = decoded.as_ref().is_some_and(|bytes| bytes.len() == 32);
    if let Some(bytes) = decoded.as_deref() {
        if bytes.len() == 32 {
            expected.copy_from_slice(bytes);
        }
    }
    valid_len && bool::from(actual.ct_eq(expected.as_slice()))
}

pub fn requirement_from_request(
    request: &AttestationRequest,
) -> Result<AttestationRequirement, String> {
    Ok(match request {
        AttestationRequest::Totp {
            secret,
            digits,
            step,
            allowed_drift,
            issuer,
        } => {
            let secret = secret.trim();
            if secret.is_empty() {
                return Err("TOTP secret cannot be empty".into());
            }
            let digits = digits.unwrap_or(6);
            if !(4..=10).contains(&digits) {
                return Err("TOTP digits must be between 4 and 10".into());
            }
            let step = step.unwrap_or(30);
            if step == 0 {
                return Err("TOTP step must be greater than zero".into());
            }
            let allowed_drift = allowed_drift.unwrap_or(1);
            // Cap to prevent O(N) DoS and multi-hour replay windows (BUG-006).
            const MAX_ALLOWED_DRIFT: u32 = 2;
            if allowed_drift > MAX_ALLOWED_DRIFT {
                return Err(format!(
                    "TOTP allowed_drift must be at most {MAX_ALLOWED_DRIFT}"
                ));
            }
            AttestationRequirement::Totp {
                secret: secret.to_string(),
                digits,
                step,
                allowed_drift,
                issuer: issuer.clone(),
            }
        }
        AttestationRequest::SharedSecret { secret } => {
            let secret = secret.trim();
            if secret.is_empty() {
                return Err("Shared secret cannot be empty".into());
            }
            let digest = Sha256::digest(secret.as_bytes());
            AttestationRequirement::SharedSecret {
                hash: base64::engine::general_purpose::STANDARD.encode(digest),
            }
        }
    })
}

fn verify_totp(
    secret: &str,
    code: &str,
    digits: u32,
    step: u64,
    allowed_drift: u32,
    now: i64,
) -> bool {
    let secret_bytes = match decode_totp_secret(secret) {
        Some(bytes) => bytes,
        None => return false,
    };

    let sanitized_code: String = code.chars().filter(|c| c.is_ascii_digit()).collect();
    if sanitized_code.len() != digits as usize {
        return false;
    }

    if step == 0 {
        return false;
    }

    let now = now.max(0) as u64;
    let counter = now / step;

    // Compare every allowed window before returning so a correct code in a
    // later offset cannot be distinguished by an early match.
    let mut granted = Choice::from(0);
    for offset in -(allowed_drift as i32)..=(allowed_drift as i32) {
        let adjusted_counter = if offset < 0 {
            counter.checked_sub(offset.unsigned_abs() as u64)
        } else {
            counter.checked_add(offset as u64)
        };

        let Some(candidate_counter) = adjusted_counter else {
            continue;
        };
        if let Some(candidate) = totp_code(&secret_bytes, candidate_counter, digits) {
            granted |= candidate.as_bytes().ct_eq(sanitized_code.as_bytes());
        }
    }

    bool::from(granted)
}

fn decode_totp_secret(secret: &str) -> Option<Vec<u8>> {
    let normalized: String = secret
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_uppercase();
    BASE32.decode(normalized.as_bytes()).ok()
}

fn totp_code(secret: &[u8], counter: u64, digits: u32) -> Option<String> {
    let mut mac = <HmacSha1 as KeyInit>::new_from_slice(secret).ok()?;
    mac.update(&counter.to_be_bytes());
    let result = mac.finalize().into_bytes();
    let offset = (result[result.len() - 1] & 0x0f) as usize;
    if offset + 4 > result.len() {
        return None;
    }
    let slice = &result[offset..offset + 4];
    let binary: u32 = ((slice[0] as u32 & 0x7f) << 24)
        | ((slice[1] as u32) << 16)
        | ((slice[2] as u32) << 8)
        | (slice[3] as u32);
    let modulo = 10u64.pow(digits);
    let value = (binary as u64) % modulo;
    Some(format!("{:0width$}", value, width = digits as usize))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "JBSWY3DPEHPK3PXP"; // base32 for "Hello!"

    #[test]
    fn totp_verification_accepts_valid_code() {
        let now = 30 * 1_000; // align with step window
        let bytes = decode_totp_secret(SECRET).expect("base32 secret");
        let counter = (now as u64) / 30;
        let code = totp_code(&bytes, counter, 6).expect("code generation");
        assert!(verify_totp(SECRET, &code, 6, 30, 1, now));
    }

    #[test]
    fn totp_verification_accepts_adjacent_window() {
        let now = 30 * 1_000;
        let bytes = decode_totp_secret(SECRET).expect("base32 secret");
        let previous = totp_code(&bytes, (now as u64) / 30 - 1, 6).expect("previous window");
        assert!(verify_totp(SECRET, &previous, 6, 30, 1, now));
    }

    #[test]
    fn totp_verification_rejects_invalid_code() {
        let now = 30 * 1_234;
        assert!(!verify_totp(SECRET, "000000", 6, 30, 0, now));
    }

    #[test]
    fn requirement_from_request_validates_parameters() {
        let request = AttestationRequest::Totp {
            secret: SECRET.into(),
            digits: Some(6),
            step: Some(30),
            allowed_drift: Some(1),
            issuer: Some("Test Issuer".into()),
        };

        let requirement = requirement_from_request(&request).expect("valid request");
        match requirement {
            AttestationRequirement::Totp {
                digits,
                step,
                allowed_drift,
                issuer,
                ..
            } => {
                assert_eq!(digits, 6);
                assert_eq!(step, 30);
                assert_eq!(allowed_drift, 1);
                assert_eq!(issuer.as_deref(), Some("Test Issuer"));
            }
            _ => panic!("unexpected requirement variant"),
        }
    }

    #[test]
    fn requirement_from_request_rejects_invalid_digits() {
        let request = AttestationRequest::Totp {
            secret: SECRET.into(),
            digits: Some(12),
            step: Some(30),
            allowed_drift: None,
            issuer: None,
        };

        let err = requirement_from_request(&request).expect_err("digits > 10 should fail");
        assert!(err.contains("digits"));
    }

    #[test]
    fn requirement_from_request_rejects_excessive_drift() {
        let request = AttestationRequest::Totp {
            secret: SECRET.into(),
            digits: Some(6),
            step: Some(30),
            allowed_drift: Some(3),
            issuer: None,
        };
        let err = requirement_from_request(&request).expect_err("drift > 2 should fail");
        assert!(err.contains("allowed_drift"));
    }

    #[test]
    fn requirement_from_request_accepts_drift_at_cap() {
        let request = AttestationRequest::Totp {
            secret: SECRET.into(),
            digits: Some(6),
            step: Some(30),
            allowed_drift: Some(2),
            issuer: None,
        };
        let requirement = requirement_from_request(&request).expect("drift == 2 should succeed");
        match requirement {
            AttestationRequirement::Totp { allowed_drift, .. } => {
                assert_eq!(allowed_drift, 2);
            }
            _ => panic!("unexpected variant"),
        }
    }

    #[test]
    fn shared_secret_hashes_to_base64() {
        let request = AttestationRequest::SharedSecret {
            secret: "topsecret".into(),
        };

        let requirement = requirement_from_request(&request).expect("hashable");
        match requirement {
            AttestationRequirement::SharedSecret { hash } => {
                assert_eq!(hash.len() % 4, 0, "base64 padding expected");
            }
            _ => panic!("unexpected requirement variant"),
        }
    }

    #[test]
    fn shared_secret_accepts_matching_attestation() {
        let requirement = requirement_from_request(&AttestationRequest::SharedSecret {
            secret: "topsecret".into(),
        })
        .expect("hashable");
        let query = PasteViewQuery {
            key: None,
            code: None,
            attest: Some("topsecret".into()),
        };
        assert!(matches!(
            verify_attestation(&requirement, &query, 0),
            AttestationVerdict::Granted
        ));
    }

    #[test]
    fn shared_secret_rejects_wrong_attestation() {
        let requirement = requirement_from_request(&AttestationRequest::SharedSecret {
            secret: "topsecret".into(),
        })
        .expect("hashable");
        let query = PasteViewQuery {
            key: None,
            code: None,
            attest: Some("nope".into()),
        };
        assert!(matches!(
            verify_attestation(&requirement, &query, 0),
            AttestationVerdict::Prompt { invalid: true }
        ));
    }
}
