//! Single-binary embedded frontend assets (compiled in with `--features embedded-frontend`).
//!
//! When `embedded-frontend` is disabled, the server preserves its existing
//! static-directory / Vercel behavior. When `COPYPASTE_STATIC_DIR` is explicitly
//! configured, files from that directory take precedence over embedded assets.

use std::io::Cursor;
use std::path::{Component, Path, PathBuf};

use rocket::http::{ContentType, Header, Status};
use rocket::request::FromParam;
use rocket::response::{self, Responder};
use rocket::{Request, Response};

#[cfg(feature = "embedded-frontend")]
mod generated {
    include!(concat!(env!("OUT_DIR"), "/embedded_frontend.rs"));
}

#[cfg(not(feature = "embedded-frontend"))]
mod generated {
    pub static EMBEDDED_ASSETS: &[(&str, &[u8])] = &[];
}

const LEGACY_INDEX_HTML: &str = include_str!("../../static/index.html");
const EMBEDDED_VIEW_CSS: &str = include_str!("../../static/view.css");

/// Returns `true` when this binary was compiled with `--features embedded-frontend`.
pub const fn is_embedded_enabled() -> bool {
    cfg!(feature = "embedded-frontend")
}

/// Optional explicit static directory override (`COPYPASTE_STATIC_DIR`).
pub fn static_dir_override() -> Option<PathBuf> {
    std::env::var("COPYPASTE_STATIC_DIR")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// Validate and normalize a relative asset path, rejecting path traversal.
pub fn normalize_asset_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim_start_matches('/');
    if trimmed.is_empty() || trimmed.contains('\\') || trimmed.contains('\0') {
        return None;
    }
    let mut parts = Vec::new();
    for component in Path::new(trimmed).components() {
        match component {
            Component::Normal(seg) => {
                let s = seg.to_str()?;
                if s.is_empty() {
                    return None;
                }
                parts.push(s);
            }
            _ => return None,
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

/// Look up an asset in the compile-time embedded table (binary search on sorted keys).
pub fn lookup_embedded(rel_path: &str) -> Option<&'static [u8]> {
    let normalized = normalize_asset_path(rel_path)?;
    generated::EMBEDDED_ASSETS
        .binary_search_by_key(&normalized.as_str(), |(key, _)| *key)
        .ok()
        .map(|index| generated::EMBEDDED_ASSETS[index].1)
}

/// Returns `true` when an explicit disk SPA (`COPYPASTE_STATIC_DIR/index.html`)
/// or compile-time embedded SPA (`--features embedded-frontend`) is active.
pub fn has_spa_frontend() -> bool {
    if let Some(dir) = static_dir_override() {
        if dir.join("index.html").is_file() {
            return true;
        }
    }
    lookup_embedded("index.html").is_some()
}

/// Resolve the HTML shell for `/`, `/stats`, `/about`, and SPA fallback routes.
///
/// Precedence:
/// 1. Explicit `COPYPASTE_STATIC_DIR/index.html` if configured and readable
/// 2. Embedded `frontend/dist/index.html` when built with `--features embedded-frontend`
/// 3. Built-in legacy `static/index.html`
pub fn resolve_index_html() -> String {
    if let Some(dir) = static_dir_override() {
        if let Ok(html) = std::fs::read_to_string(dir.join("index.html")) {
            return html;
        }
    }
    if let Some(bytes) = lookup_embedded("index.html") {
        if let Ok(html) = std::str::from_utf8(bytes) {
            return html.to_string();
        }
    }
    LEGACY_INDEX_HTML.to_string()
}

/// Return the embedded stylesheet used by server-rendered paste views (`/static/view.css`).
pub fn embedded_view_css() -> EmbeddedAsset {
    EmbeddedAsset {
        bytes: EMBEDDED_VIEW_CSS.as_bytes().to_vec(),
        content_type: ContentType::CSS,
        cache_control: "public, max-age=3600",
    }
}

/// Map a file extension to an explicit MIME type.
pub fn content_type_for_path(path: &str) -> ContentType {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());
    match ext.as_deref() {
        Some("html") | Some("htm") => ContentType::HTML,
        Some("js") | Some("mjs") => ContentType::JavaScript,
        Some("css") => ContentType::CSS,
        Some("svg") => ContentType::SVG,
        Some("json") => ContentType::JSON,
        Some("webmanifest") => ContentType::new("application", "manifest+json"),
        Some("png") => ContentType::PNG,
        Some("jpg") | Some("jpeg") => ContentType::JPEG,
        Some("webp") => ContentType::WEBP,
        Some("ico") => ContentType::Icon,
        Some("woff") => ContentType::WOFF,
        Some("woff2") => ContentType::WOFF2,
        Some("txt") | Some("md") => ContentType::Plain,
        Some("xml") => ContentType::XML,
        Some("wasm") => ContentType::WASM,
        _ => ContentType::Binary,
    }
}

/// Vite content-hashed bundles live under `assets/` and can be cached immutably.
pub fn is_immutable_hashed_asset(rel_path: &str) -> bool {
    if !rel_path.starts_with("assets/") {
        return false;
    }
    let Some(filename) = rel_path.rsplit('/').next() else {
        return false;
    };
    let Some((stem, _ext)) = filename.rsplit_once('.') else {
        return false;
    };
    let Some((_, hash)) = stem.rsplit_once('-') else {
        return false;
    };
    hash.len() >= 6
        && hash
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

/// Rocket responder for embedded or static-override frontend assets.
pub struct EmbeddedAsset {
    bytes: Vec<u8>,
    content_type: ContentType,
    cache_control: &'static str,
}

impl EmbeddedAsset {
    pub fn from_bytes(rel_path: &str, bytes: Vec<u8>) -> Self {
        let content_type = content_type_for_path(rel_path);
        let cache_control = if is_immutable_hashed_asset(rel_path) {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        Self {
            bytes,
            content_type,
            cache_control,
        }
    }
}

impl<'r> Responder<'r, 'static> for EmbeddedAsset {
    fn respond_to(self, _: &'r Request<'_>) -> response::Result<'static> {
        let len = self.bytes.len();
        Response::build()
            .status(Status::Ok)
            .header(self.content_type)
            .header(Header::new("Cache-Control", self.cache_control))
            .sized_body(len, Cursor::new(self.bytes))
            .ok()
    }
}

/// Resolve an asset from `COPYPASTE_STATIC_DIR` (if configured) or the embedded bundle.
pub fn resolve_asset(rel_path: &str) -> Option<EmbeddedAsset> {
    let normalized = normalize_asset_path(rel_path)?;

    if let Some(override_dir) = static_dir_override() {
        let root = std::fs::canonicalize(&override_dir).ok()?;
        let candidate = std::fs::canonicalize(root.join(&normalized)).ok()?;
        if !candidate.starts_with(&root) || !candidate.is_file() {
            return None;
        }
        let bytes = std::fs::read(candidate).ok()?;
        return Some(EmbeddedAsset::from_bytes(&normalized, bytes));
    }

    let bytes = lookup_embedded(&normalized)?;
    Some(EmbeddedAsset::from_bytes(&normalized, bytes.to_vec()))
}

/// Single-segment root asset parameter guard (`/theme-boot.js`, `/copypaste.svg`, etc.).
///
/// Only matches filenames containing a `.` that exist in the embedded bundle or
/// explicit static directory override, so it never intercepts paste IDs or API paths.
pub struct EmbeddedRootAsset(pub EmbeddedAsset);

impl<'r> FromParam<'r> for EmbeddedRootAsset {
    type Error = ();

    fn from_param(param: &'r str) -> Result<Self, Self::Error> {
        if !param.contains('.') || param.contains('/') {
            return Err(());
        }
        resolve_asset(param).map(Self).ok_or(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_rejects_traversal_and_backslashes() {
        assert_eq!(
            normalize_asset_path("/assets/app-Ab12Cd34.js"),
            Some("assets/app-Ab12Cd34.js".to_string())
        );
        assert_eq!(normalize_asset_path("../secret"), None);
        assert_eq!(normalize_asset_path("assets/../../etc/passwd"), None);
        assert_eq!(normalize_asset_path("assets\\app.js"), None);
        assert_eq!(normalize_asset_path(""), None);
        assert_eq!(normalize_asset_path("/"), None);
    }

    #[test]
    fn mime_types_and_cache_control_classification() {
        assert_eq!(content_type_for_path("index.html"), ContentType::HTML);
        assert_eq!(
            content_type_for_path("assets/index-Ab12Cd34.js"),
            ContentType::JavaScript
        );
        assert_eq!(
            content_type_for_path("assets/index-Ab12Cd34.css"),
            ContentType::CSS
        );
        assert_eq!(content_type_for_path("copypaste.svg"), ContentType::SVG);
        assert_eq!(
            content_type_for_path("site.webmanifest"),
            ContentType::new("application", "manifest+json")
        );
        assert_eq!(content_type_for_path("unknown.bin"), ContentType::Binary);

        assert!(is_immutable_hashed_asset("assets/index-Ab12Cd34.js"));
        assert!(is_immutable_hashed_asset("assets/style-9f8e7d6c.css"));
        assert!(!is_immutable_hashed_asset("index.html"));
        assert!(!is_immutable_hashed_asset("theme-boot.js"));
        assert!(!is_immutable_hashed_asset("assets/plain.js"));
    }

    #[test]
    fn static_dir_override_serves_local_assets_and_blocks_escape() {
        let dir = std::env::temp_dir().join(format!(
            "copypaste-embedded-override-{}",
            std::process::id()
        ));
        let assets = dir.join("assets");
        std::fs::create_dir_all(&assets).expect("create temp dir");
        std::fs::write(dir.join("index.html"), "<html>override-spa</html>").expect("write index");
        std::fs::write(assets.join("main-Ab12Cd34.js"), "console.log('ok');").expect("write js");

        std::env::set_var("COPYPASTE_STATIC_DIR", &dir);
        let html = resolve_index_html();
        let js = resolve_asset("assets/main-Ab12Cd34.js");
        let escape = resolve_asset("../etc/passwd");
        std::env::remove_var("COPYPASTE_STATIC_DIR");

        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(html, "<html>override-spa</html>");
        let js = js.expect("override js asset");
        assert_eq!(js.content_type, ContentType::JavaScript);
        assert_eq!(js.cache_control, "public, max-age=31536000, immutable");
        assert!(escape.is_none());
    }
}
