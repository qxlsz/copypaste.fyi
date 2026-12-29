use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

pub const CONTENT_TYPE_PLAIN: &str = "text/plain";
pub const CONTENT_TYPE_DIFF: &str = "text/x-diff";
pub const CONTENT_TYPE_JSON: &str = "application/json";
pub const CONTENT_TYPE_ANSI_LOG: &str = "text/x-ansi-log";
pub const CONTENT_TYPE_MARKDOWN: &str = "text/markdown";
pub const CONTENT_TYPE_BUNDLE: &str = "application/vnd.copypaste.bundle+json";

pub const ALLOWED_CONTENT_TYPES: [&str; 6] = [
    CONTENT_TYPE_PLAIN,
    CONTENT_TYPE_DIFF,
    CONTENT_TYPE_JSON,
    CONTENT_TYPE_ANSI_LOG,
    CONTENT_TYPE_MARKDOWN,
    CONTENT_TYPE_BUNDLE,
];

pub const MAX_BUNDLE_FILES: usize = 64;
pub const MAX_BUNDLE_PATH_BYTES: usize = 256;
pub const MAX_BUNDLE_LANGUAGE_BYTES: usize = 64;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct TypedBundleFile {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct TypedBundle {
    pub files: Vec<TypedBundleFile>,
}

/// Normalize and validate an optional semantic content type.
///
/// Accepts canonical MIME types (`text/plain`, `text/x-diff`, `application/json`,
/// `text/x-ansi-log`, `text/markdown`, `application/vnd.copypaste.bundle+json`).
pub fn validate_content_type(raw: &str) -> Result<&'static str, &'static str> {
    let trimmed = raw.trim();
    ALLOWED_CONTENT_TYPES
        .iter()
        .copied()
        .find(|allowed| allowed.eq_ignore_ascii_case(trimmed))
        .ok_or(
            "Unsupported content_type. Allowed: text/plain, text/x-diff, application/json, text/x-ansi-log, text/markdown, application/vnd.copypaste.bundle+json",
        )
}

/// Validate a relative POSIX path inside a typed bundle.
///
/// Rejects empty paths, absolute paths, drive letters, backslashes, control
/// characters, null bytes, trailing slashes, and `.` / `..` segments.
pub fn validate_bundle_path(path: &str) -> Result<(), &'static str> {
    if path.is_empty() || path.len() > MAX_BUNDLE_PATH_BYTES {
        return Err("Bundle file path must be between 1 and 256 bytes");
    }
    if path.starts_with('/')
        || path.ends_with('/')
        || path.contains('\\')
        || path.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("Bundle file path must be a clean relative POSIX path");
    }
    // Reject Windows drive prefixes like C:foo or C:/foo.
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err("Bundle file path must not contain a drive letter");
    }
    for segment in path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err("Bundle file path must not contain empty, '.' or '..' segments");
        }
    }
    Ok(())
}

fn validate_language(language: &str) -> Result<(), &'static str> {
    if language.is_empty() || language.len() > MAX_BUNDLE_LANGUAGE_BYTES {
        return Err("Bundle file language must be between 1 and 64 bytes");
    }
    if !language
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'+' | b'#' | b'.'))
    {
        return Err("Bundle file language contains unsupported characters");
    }
    Ok(())
}

/// Validate a `TypedBundle` for file count, safe relative paths, uniqueness,
/// optional language tags, and serialized size bounds.
pub fn validate_typed_bundle(
    bundle: &TypedBundle,
    max_total_bytes: usize,
) -> Result<String, &'static str> {
    if bundle.files.is_empty() {
        return Err("Bundle must contain at least one file");
    }
    if bundle.files.len() > MAX_BUNDLE_FILES {
        return Err("Bundle exceeds maximum file count (64)");
    }

    let mut seen_paths = HashSet::with_capacity(bundle.files.len());
    let mut raw_content_bytes: usize = 0;

    for file in &bundle.files {
        validate_bundle_path(&file.path)?;
        if !seen_paths.insert(file.path.as_str()) {
            return Err("Bundle contains duplicate file paths");
        }
        if let Some(ref lang) = file.language {
            validate_language(lang)?;
        }
        raw_content_bytes = raw_content_bytes
            .checked_add(file.content.len())
            .ok_or("Bundle content exceeds maximum size")?;
        if raw_content_bytes > max_total_bytes {
            return Err("Bundle exceeds maximum size");
        }
    }

    let serialized =
        serde_json::to_string(bundle).map_err(|_| "Unable to serialize typed bundle")?;
    if serialized.len() > max_total_bytes {
        return Err("Serialized bundle exceeds maximum size");
    }
    Ok(serialized)
}

/// Parse and validate raw JSON string as a `TypedBundle`.
pub fn parse_and_validate_bundle_json(
    raw: &str,
    max_total_bytes: usize,
) -> Result<(TypedBundle, String), &'static str> {
    if raw.len() > max_total_bytes {
        return Err("Bundle exceeds maximum size");
    }
    let bundle: TypedBundle =
        serde_json::from_str(raw).map_err(|_| "Invalid typed bundle JSON schema")?;
    let canonical = validate_typed_bundle(&bundle, max_total_bytes)?;
    Ok((bundle, canonical))
}

/// Validate content against a canonical semantic `content_type`.
/// Returns canonicalized content string (identical for plain/diff/markdown/log/json,
/// canonical JSON for bundles).
pub fn validate_typed_payload(
    content_type: &str,
    content: &str,
    max_total_bytes: usize,
) -> Result<String, &'static str> {
    let canonical_ct = validate_content_type(content_type)?;
    if content.len() > max_total_bytes {
        return Err("Content exceeds maximum size");
    }
    match canonical_ct {
        CONTENT_TYPE_BUNDLE => {
            let (_, canonical) = parse_and_validate_bundle_json(content, max_total_bytes)?;
            Ok(canonical)
        }
        CONTENT_TYPE_JSON => {
            serde_json::from_str::<serde_json::Value>(content)
                .map_err(|_| "Content must be valid JSON for application/json")?;
            Ok(content.to_owned())
        }
        _ => Ok(content.to_owned()),
    }
}

/// Best-effort structured bundle extraction for read responses.
pub fn extract_typed_bundle(content_type: Option<&str>, plaintext: &str) -> Option<TypedBundle> {
    if content_type != Some(CONTENT_TYPE_BUNDLE) {
        return None;
    }
    serde_json::from_str::<TypedBundle>(plaintext).ok()
}

/// Suggest an MCP resource MIME type for an individual file in a bundle.
pub fn mime_type_for_bundle_file(file: &TypedBundleFile) -> &'static str {
    let ext = file
        .path
        .rsplit_once('.')
        .map(|(_, e)| e)
        .or(file.language.as_deref())
        .unwrap_or("");
    match ext.to_ascii_lowercase().as_str() {
        "json" => CONTENT_TYPE_JSON,
        "md" | "markdown" => CONTENT_TYPE_MARKDOWN,
        "diff" | "patch" => CONTENT_TYPE_DIFF,
        _ => CONTENT_TYPE_PLAIN,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_allowed_content_types() {
        for ct in ALLOWED_CONTENT_TYPES {
            assert_eq!(validate_content_type(ct).unwrap(), ct);
        }
        assert!(validate_content_type("application/javascript").is_err());
        assert!(validate_content_type("text/html").is_err());
        assert!(validate_content_type("").is_err());
    }

    #[test]
    fn rejects_path_traversal_and_unsafe_paths() {
        for bad in [
            "",
            "/etc/passwd",
            "../secret.txt",
            "src/../../etc/passwd",
            "./main.rs",
            "src/./main.rs",
            "src//main.rs",
            "src/main.rs/",
            "src\\main.rs",
            "C:foo.txt",
            "C:/foo.txt",
            "bad\0file.txt",
            "bad\nfile.txt",
            &"a".repeat(MAX_BUNDLE_PATH_BYTES + 1),
        ] {
            assert!(
                validate_bundle_path(bad).is_err(),
                "expected path to be rejected: {bad:?}"
            );
        }
        for good in [
            "README.md",
            "src/server/mcp.rs",
            "packages/app/index.test.ts",
            ".gitignore",
            "dir/.env.example",
        ] {
            assert!(
                validate_bundle_path(good).is_ok(),
                "expected path to be accepted: {good:?}"
            );
        }
    }

    #[test]
    fn enforces_bundle_limits_duplicates_and_schema() {
        let valid = TypedBundle {
            files: vec![
                TypedBundleFile {
                    path: "src/lib.rs".into(),
                    language: Some("rust".into()),
                    content: "pub fn hi() {}".into(),
                },
                TypedBundleFile {
                    path: "README.md".into(),
                    language: Some("markdown".into()),
                    content: "# Hi".into(),
                },
            ],
        };
        let encoded = validate_typed_bundle(&valid, 65_536).unwrap();
        let decoded = extract_typed_bundle(Some(CONTENT_TYPE_BUNDLE), &encoded).unwrap();
        assert_eq!(decoded, valid);

        // Empty bundle rejected
        assert!(validate_typed_bundle(&TypedBundle { files: vec![] }, 65_536).is_err());

        // Duplicate paths rejected
        let dup = TypedBundle {
            files: vec![
                TypedBundleFile {
                    path: "a.txt".into(),
                    language: None,
                    content: "1".into(),
                },
                TypedBundleFile {
                    path: "a.txt".into(),
                    language: None,
                    content: "2".into(),
                },
            ],
        };
        assert!(validate_typed_bundle(&dup, 65_536).is_err());

        // Too many files rejected
        let too_many = TypedBundle {
            files: (0..=MAX_BUNDLE_FILES)
                .map(|i| TypedBundleFile {
                    path: format!("f{i}.txt"),
                    language: None,
                    content: "x".into(),
                })
                .collect(),
        };
        assert!(validate_typed_bundle(&too_many, 1024 * 1024).is_err());

        // Exceeds size cap rejected
        assert!(validate_typed_bundle(&valid, 10).is_err());

        // Unknown fields rejected
        assert!(parse_and_validate_bundle_json(
            r#"{"files":[{"path":"a.txt","content":"x","evil":true}]}"#,
            65_536
        )
        .is_err());
    }

    #[test]
    fn validates_json_content_type() {
        assert!(validate_typed_payload(CONTENT_TYPE_JSON, r#"{"ok":true}"#, 1024).is_ok());
        assert!(validate_typed_payload(CONTENT_TYPE_JSON, "not json", 1024).is_err());
    }
}
