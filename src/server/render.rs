use crate::{
    AttestationRequirement, EncryptionAlgorithm, PasteFormat, PasteMetadata, StoredContent,
    WebhookProvider,
};
use ammonia::Builder;
use html_escape::encode_safe;
use pulldown_cmark::{html, Options, Parser};
use std::collections::{HashMap, HashSet};

use super::time::format_timestamp;

pub fn layout(title: &str, body: String) -> String {
    format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow, noarchive, nosnippet" />
    <title>{title}</title>
    <link rel="stylesheet" href="/static/view.css" />
</head>
<body>
    <header>
        <h1><a href="/">copypaste.fyi</a></h1>
    </header>
    <main>
        {body}
    </main>
</body>
</html>
"#,
        title = encode_safe(title),
        body = body,
    )
}

pub fn render_paste_view(
    id: &str,
    paste: &StoredPasteView,
    text: &str,
    bundle_html: Option<String>,
) -> String {
    let rendered_body = if paste.metadata.is_zero_knowledge {
        r#"<p class="burn-note">This paste is end-to-end encrypted in the browser. Open the full link (including its <code>#zk=</code> fragment) in the web app to decrypt it locally.</p>"#.to_string()
    } else {
        match paste.format {
            PasteFormat::PlainText => format_plain(text),
            PasteFormat::Markdown => format_markdown(text),
            PasteFormat::Json => format_json(text),
            PasteFormat::Code
            | PasteFormat::Javascript
            | PasteFormat::Typescript
            | PasteFormat::Python
            | PasteFormat::Rust
            | PasteFormat::Go
            | PasteFormat::Cpp
            | PasteFormat::Kotlin
            | PasteFormat::Java
            | PasteFormat::Csharp
            | PasteFormat::Php
            | PasteFormat::Ruby
            | PasteFormat::Bash
            | PasteFormat::Yaml
            | PasteFormat::Sql
            | PasteFormat::Swift
            | PasteFormat::Html
            | PasteFormat::Css => format_code(text),
        }
    };

    let created = format_timestamp(paste.created_at);
    let retention = paste
        .expires_at
        .map(format_timestamp)
        .unwrap_or_else(|| "No expiry".to_string());

    let encryption = if paste.metadata.is_zero_knowledge {
        "Zero-knowledge (client-side AES-256-GCM)".to_string()
    } else {
        match paste.content {
            StoredContent::Plain { .. } => "None".to_string(),
            StoredContent::Encrypted { ref algorithm, .. }
            | StoredContent::Stego { ref algorithm, .. } => match algorithm {
                EncryptionAlgorithm::None => "None".to_string(),
                EncryptionAlgorithm::Aes256Gcm => "AES-256-GCM".to_string(),
                EncryptionAlgorithm::ChaCha20Poly1305 => "ChaCha20-Poly1305".to_string(),
                EncryptionAlgorithm::XChaCha20Poly1305 => "XChaCha20-Poly1305".to_string(),
                EncryptionAlgorithm::KyberHybridAes256Gcm => "Kyber Hybrid AES-256-GCM".to_string(),
            },
        }
    };

    let burn_status = if paste.burn_after_reading {
        "Yes (link disabled after this view)".to_string()
    } else {
        "No".to_string()
    };

    let burn_note = if paste.burn_after_reading {
        r#"<p class="burn-note">This paste was configured to burn after reading. The link is now invalid for future visits.</p>"#.to_string()
    } else {
        String::new()
    };

    let time_lock = match (paste.metadata.not_before, paste.metadata.not_after) {
        (None, None) => "None".to_string(),
        (Some(start), Some(end)) => {
            format!("{} → {}", format_timestamp(start), format_timestamp(end))
        }
        (Some(start), None) => format!("After {}", format_timestamp(start)),
        (None, Some(end)) => format!("Before {}", format_timestamp(end)),
    };

    let attestation = match paste.metadata.attestation {
        None => "None".to_string(),
        Some(AttestationRequirement::Totp { ref issuer, .. }) => issuer
            .as_ref()
            .map(|iss| format!("TOTP ({iss})"))
            .unwrap_or_else(|| "TOTP".to_string()),
        Some(AttestationRequirement::SharedSecret { .. }) => "Shared secret".to_string(),
    };

    let webhook = paste
        .metadata
        .webhook
        .as_ref()
        .map(|config| match config.provider {
            Some(WebhookProvider::Slack) => "Slack".to_string(),
            Some(WebhookProvider::Teams) => "Teams".to_string(),
            Some(WebhookProvider::Generic) => "Webhook".to_string(),
            None => "Webhook".to_string(),
        })
        .unwrap_or_else(|| "None".to_string());

    let bundle_summary = paste
        .metadata
        .bundle
        .as_ref()
        .map(|bundle| format!("{} link(s)", bundle.children.len()))
        .unwrap_or_else(|| "None".to_string());

    let bundle_section = bundle_html.unwrap_or_default();

    layout(
        "copypaste.fyi | View paste",
        format!(
            r#"<section class="meta">
    <div><strong>ID:</strong> {id}</div>
    <div><strong>Format:</strong> {format}</div>
    <div><strong>Created:</strong> {created}</div>
    <div><strong>Retention:</strong> {retention}</div>
    <div><strong>Encryption:</strong> {encryption}</div>
    <div><strong>Burn after reading:</strong> {burn}</div>
    <div><strong>Time lock:</strong> {time_lock}</div>
    <div><strong>Attestation:</strong> {attestation}</div>
    <div><strong>Webhook:</strong> {webhook}</div>
    <div><strong>Bundle:</strong> {bundle_summary}</div>
</section>
<article class="content">
    {burn_note}
    {bundle_section}
    {rendered_body}
</article>
"#,
            id = encode_safe(id),
            format = encode_safe(&format!("{:?}", paste.format)),
            created = encode_safe(&created),
            retention = encode_safe(&retention),
            encryption = encryption,
            burn = burn_status,
            burn_note = burn_note,
            time_lock = encode_safe(&time_lock),
            attestation = encode_safe(&attestation),
            webhook = encode_safe(&webhook),
            bundle_summary = encode_safe(&bundle_summary),
            bundle_section = bundle_section,
            rendered_body = rendered_body,
        ),
    )
}

pub fn render_time_locked(state: super::time::TimeLockState) -> String {
    let (heading, message) = match state {
        super::time::TimeLockState::TooEarly(ts) => (
            "Time-locked paste",
            format!(
                "This paste unlocks after {}.",
                encode_safe(&format_timestamp(ts))
            ),
        ),
        super::time::TimeLockState::TooLate(ts) => (
            "Time window elapsed",
            format!(
                "Access window closed at {}.",
                encode_safe(&format_timestamp(ts))
            ),
        ),
    };

    layout(
        "copypaste.fyi | Locked",
        format!(
            r#"<section class="notice">
    <h2>{heading}</h2>
    <p>{message}</p>
    <p class="hint">Bookmark this link and try again when the unlock window is active.</p>
</section>
"#,
        ),
    )
}

pub fn render_attestation_prompt(
    id: &str,
    needs_key_field: bool,
    requirement: &AttestationRequirement,
    invalid: bool,
) -> String {
    let (prompt_label, field_name, field_type, helper) = match requirement {
        AttestationRequirement::Totp { issuer, .. } => (
            issuer
                .as_ref()
                .map(|name| format!("One-time code ({name})"))
                .unwrap_or_else(|| "One-time code".to_string()),
            "code",
            "text",
            "Enter the current code from your authenticator.",
        ),
        AttestationRequirement::SharedSecret { .. } => (
            "Shared secret".to_string(),
            "attest",
            "password",
            "Provide the shared secret agreed upon with the sender.",
        ),
    };

    let mut form_inputs = String::new();

    if needs_key_field {
        form_inputs.push_str(
            r#"        <label for="key">Encryption key</label>
        <input type="password" name="key" id="key" required />
"#,
        );
    }

    form_inputs.push_str(&format!(
        "        <label for=\"{field_name}\">{prompt_label}</label>\n",
        field_name = field_name,
        prompt_label = encode_safe(&prompt_label),
    ));

    let mut field_attributes = String::new();
    if matches!(requirement, AttestationRequirement::Totp { .. }) {
        field_attributes.push_str(" pattern=\"[0-9]{6,10}\"");
        field_attributes.push_str(" inputmode=\"numeric\"");
    }

    form_inputs.push_str(&format!(
        "        <input type=\"{field_type}\" name=\"{field_name}\" id=\"{field_name}\" required{field_attributes} />\n",
    ));

    let error = if invalid {
        "<p class=\"error\">Verification failed. Double-check your entry and try again.</p>\n"
            .to_string()
    } else {
        String::new()
    };

    layout(
        "copypaste.fyi | Verification required",
        format!(
            r#"<section class="notice">
    <h2>Additional verification required</h2>
    <p>{helper}</p>
    {error}
    <form method="post" action="/{id}">
{inputs}        <button type="submit">Continue</button>
    </form>
</section>
"#,
            helper = encode_safe(helper),
            error = error,
            inputs = form_inputs,
            id = encode_safe(id),
        ),
    )
}

pub fn render_once(id: &str, encrypted: bool, invalid: bool) -> String {
    let field = if encrypted {
        r#"<label for="key">Encryption key</label>
        <input type="password" id="key" name="key" autocomplete="off" required />"#
    } else {
        ""
    };
    let error = if invalid {
        r#"<p role="alert">That key does not decrypt this paste.</p>"#
    } else {
        ""
    };
    layout(
        "copypaste.fyi | Shared paste",
        format!(
            r#"<section class="notice">
    <h2>One-time paste</h2>
    <p id="warning">After you open this paste, the link stops working. Save what you need before leaving.</p>
    <form method="post" action="/p/{}">
        {field}
        {error}
        <button type="submit" name="read" value="once" aria-describedby="warning">Read once</button>
    </form>
</section>"#,
            encode_safe(id)
        ),
    )
}

pub fn render_key_prompt(id: &str) -> String {
    layout(
        "copypaste.fyi | Encrypted paste",
        format!(
            r#"<section class="notice">
    <h2>This paste is encrypted</h2>
    <p>Provide the encryption key to view the content.</p>
    <form method="post" action="/{id}">
        <label for="key">Encryption key</label>
        <input type="password" name="key" id="key" required />
        <button type="submit">Decrypt</button>
    </form>
</section>
"#,
            id = encode_safe(id),
        ),
    )
}

pub fn render_invalid_key(id: &str) -> String {
    layout(
        "copypaste.fyi | Invalid key",
        format!(
            r#"<section class="notice error">
    <h2>Invalid encryption key</h2>
    <p>The key you entered could not decrypt this paste.</p>
    <form method="post" action="/{id}">
        <label for="key">Try again</label>
        <input type="password" name="key" id="key" required />
        <button type="submit">Decrypt</button>
    </form>
</section>
"#,
            id = encode_safe(id),
        ),
    )
}

pub fn render_expired(_id: &str) -> String {
    layout(
        "copypaste.fyi",
        r#"<section class="notice">
    <h2>Either you're lost, or you're chasing a secret that isn't here.</h2>
    <p>Missing, burned, and expired links look the same on purpose.</p>
</section>
"#
        .to_string(),
    )
}

pub struct StoredPasteView<'a> {
    pub content: &'a StoredContent,
    pub format: PasteFormat,
    pub created_at: i64,
    pub expires_at: Option<i64>,
    pub burn_after_reading: bool,
    pub metadata: &'a PasteMetadata,
}

pub fn format_plain(text: &str) -> String {
    format!("<pre>{}</pre>", encode_safe(text))
}

pub fn format_markdown(text: &str) -> String {
    let mut options = Options::empty();
    options.insert(Options::ENABLE_STRIKETHROUGH);
    options.insert(Options::ENABLE_TABLES);
    options.insert(Options::ENABLE_FOOTNOTES);
    let parser = Parser::new_ext(text, options);
    let mut html_output = String::new();
    html::push_html(&mut html_output, parser);

    // Markdown accepts raw HTML, so rendering is only the first step. Keep a
    // small semantic allowlist and strip all generic attributes: event
    // handlers, inline styles, forms, active embeds, and dangerous URL schemes
    // never reach the response even if the parser preserves them.
    let mut sanitizer = Builder::default();
    sanitizer
        .tags(HashSet::from([
            "a",
            "blockquote",
            "br",
            "code",
            "del",
            "em",
            "h1",
            "h2",
            "h3",
            "h4",
            "h5",
            "h6",
            "hr",
            "li",
            "ol",
            "p",
            "pre",
            "strong",
            "sup",
            "table",
            "tbody",
            "td",
            "th",
            "thead",
            "tr",
            "ul",
        ]))
        .tag_attributes(HashMap::from([("a", HashSet::from(["href", "title"]))]))
        .generic_attributes(HashSet::new())
        .url_schemes(HashSet::from(["http", "https"]))
        .clean_content_tags(HashSet::from([
            "script", "style", "iframe", "object", "embed", "template", "svg", "math",
        ]))
        .link_rel(Some("nofollow noopener noreferrer"));

    sanitizer.clean(&html_output).to_string()
}

pub fn format_code(text: &str) -> String {
    format!("<pre><code>{}</code></pre>", encode_safe(text))
}

pub fn format_json(text: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(text) {
        Ok(value) => {
            format_code(&serde_json::to_string_pretty(&value).unwrap_or_else(|_| text.to_string()))
        }
        Err(_) => format_code(text),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        server::time::TimeLockState, AttestationRequirement, BundleMetadata, BundlePointer,
        EncryptionAlgorithm, PasteMetadata, PersistenceLocator, StoredContent, WebhookConfig,
        WebhookProvider,
    };

    fn sample_metadata() -> PasteMetadata {
        PasteMetadata {
            bundle: Some(BundleMetadata {
                children: vec![BundlePointer {
                    id: "child-1".to_string(),
                    label: Some("Child".to_string()),
                }],
            }),
            bundle_parent: Some("parent".to_string()),
            bundle_label: Some("Parent label".to_string()),
            not_before: Some(1700),
            not_after: Some(1800),
            attestation: Some(AttestationRequirement::Totp {
                secret: "secret".to_string(),
                digits: 6,
                step: 30,
                allowed_drift: 1,
                issuer: Some("Test Issuer".to_string()),
            }),
            persistence: Some(PersistenceLocator::S3 {
                bucket: "bucket".to_string(),
                prefix: Some("prefix".to_string()),
            }),
            webhook: Some(WebhookConfig {
                url: "https://example.com".to_string(),
                provider: Some(WebhookProvider::Slack),
                view_template: None,
                burn_template: None,
            }),
            tor_access_only: true,
            owner_pubkey_hash: Some("owner_hash".to_string()),
            access_count: 3,
            workspace: None,
            ..Default::default()
        }
    }

    #[test]
    fn layout_wraps_title_and_body() {
        let html = layout("Title", "<p>Content</p>".to_string());
        assert!(html.contains("<title>Title</title>"));
        assert!(html.contains("<p>Content</p>"));
    }

    #[test]
    fn render_paste_view_formats_metadata() {
        let content = StoredContent::Encrypted {
            algorithm: EncryptionAlgorithm::ChaCha20Poly1305,
            ciphertext: "cipher".to_string(),
            nonce: "nonce".to_string(),
            salt: "salt".to_string(),
        };
        let metadata = sample_metadata();
        let view = StoredPasteView {
            content: &content,
            format: PasteFormat::Markdown,
            created_at: 1,
            expires_at: Some(2),
            burn_after_reading: true,
            metadata: &metadata,
        };
        let bundle_html = Some("<div class=\"bundle\">bundle</div>".to_string());

        let html = render_paste_view("paste-id", &view, "# Heading", bundle_html);

        assert!(html.contains("ChaCha20-Poly1305"));
        assert!(html.contains("bundle"));
        assert!(html.contains("Test Issuer"));
        assert!(!html.contains("S3 bucket"));
        assert!(!html.contains("Persistence:"));
        assert!(html.contains("Slack"));
    }

    #[test]
    fn render_time_locked_variants() {
        let early = render_time_locked(TimeLockState::TooEarly(1));
        assert!(early.contains("Time-locked paste"));
        let late = render_time_locked(TimeLockState::TooLate(2));
        assert!(late.contains("Time window elapsed"));
    }

    #[test]
    fn render_attestation_prompt_totp_and_secret() {
        let totp_html = render_attestation_prompt(
            "id",
            true,
            &AttestationRequirement::Totp {
                secret: "secret".into(),
                digits: 6,
                step: 30,
                allowed_drift: 1,
                issuer: None,
            },
            true,
        );
        assert!(totp_html.contains("Encryption key"));
        assert!(totp_html.contains("method=\"post\""));
        assert!(!totp_html.contains("method=\"get\""));
        assert!(totp_html.contains("pattern=\"[0-9]{6,10}\""));
        assert!(totp_html.contains("Verification failed"));

        let secret_html = render_attestation_prompt(
            "id",
            false,
            &AttestationRequirement::SharedSecret {
                hash: "hash".into(),
            },
            false,
        );
        assert!(secret_html.contains("type=\"password\""));
        assert!(secret_html.contains("method=\"post\""));
        assert!(!secret_html.contains("name=\"key\""));
        assert!(!secret_html.contains("existing"));
    }

    #[test]
    fn render_key_and_error_prompts() {
        let key_html = render_key_prompt("abc");
        assert!(key_html.contains("Encryption key"));
        assert!(key_html.contains("method=\"post\""));
        assert!(!key_html.contains("method=\"get\""));

        let invalid_html = render_invalid_key("def");
        assert!(invalid_html.contains("Invalid encryption key"));
        assert!(invalid_html.contains("method=\"post\""));
        assert!(!invalid_html.contains("method=\"get\""));
    }

    #[test]
    fn render_expired_does_not_reveal_why() {
        let html = render_expired("expired-id");
        assert!(html.contains("lost"));
        assert!(!html.contains("expired-id"));
        assert!(!html.contains("Paste expired"));
    }

    #[test]
    fn render_paste_view_escapes_timestamps_and_format() {
        let content = StoredContent::Plain {
            text: "hello".to_string(),
        };
        let metadata = PasteMetadata::default();
        let view = StoredPasteView {
            content: &content,
            format: PasteFormat::PlainText,
            created_at: 0,
            expires_at: None,
            burn_after_reading: false,
            metadata: &metadata,
        };

        let html = render_paste_view("id", &view, "hello", None);

        // Format should appear as escaped Debug output, not raw enum Display
        assert!(html.contains("PlainText"));
        // Timestamps should appear (no injection characters present with safe values)
        assert!(html.contains("No expiry"));
    }

    #[test]
    fn format_helpers_escape_and_render() {
        let plain = format_plain("<script>");
        assert!(plain.contains("&lt;script&gt;"));

        let markdown = format_markdown("# Title");
        assert!(markdown.contains("<h1>"));

        let code = format_code("let x = 1;");
        assert!(code.contains("<code>"));

        let pretty_json = format_json("{\"k\":1}");
        assert!(pretty_json.contains("\n"));

        let fallback_json = format_json("not-json");
        assert!(fallback_json.contains("not-json"));
    }

    #[test]
    fn markdown_sanitizer_removes_active_and_embedded_content() {
        let rendered = format_markdown(
            r#"
<script>alert(1)</script>
<style>body { display: none }</style>
<img src=x onerror="alert(1)">
<form action="https://evil.example"><input name="secret"><button>send</button></form>
<iframe src="https://evil.example"></iframe>
<svg onload="alert(1)"><circle /></svg>
<a href="javascript:alert(1)" onclick="alert(2)">raw link</a>
[markdown link](javascript:alert(3))
"#,
        );
        let normalized = rendered.to_ascii_lowercase();

        for forbidden in [
            "<script",
            "<style",
            "<img",
            "onerror",
            "<form",
            "<input",
            "<button",
            "<iframe",
            "<svg",
            "onload",
            "onclick",
            "href=\"javascript:",
            "href='javascript:",
        ] {
            assert!(
                !normalized.contains(forbidden),
                "sanitized markdown retained {forbidden}: {rendered}"
            );
        }
    }

    #[test]
    fn markdown_sanitizer_preserves_safe_semantic_markup() {
        let rendered = format_markdown(
            "# Heading\n\n**strong** and [safe](https://example.com)\n\n| A | B |\n| - | - |\n| 1 | 2 |",
        );

        assert!(rendered.contains("<h1>Heading</h1>"));
        assert!(rendered.contains("<strong>strong</strong>"));
        assert!(rendered.contains("href=\"https://example.com\""));
        assert!(rendered.contains("rel=\"nofollow noopener noreferrer\""));
        assert!(rendered.contains("<table>"));
    }
}
