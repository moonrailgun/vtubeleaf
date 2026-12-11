use crate::{
    locale,
    models::{validate_leaf2d_resource_path, ModelInfo},
    require_main, AppState,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    fs,
    io::{Read as _, Write as _},
    net::{IpAddr, Ipv4Addr, ToSocketAddrs as _},
    time::{Duration, Instant},
};
use tauri::{Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

const MAX_IMAGE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_RESPONSE_BYTES: u64 = 96 * 1024 * 1024;
const MAX_REFERENCE_IMAGES: usize = 4;
const MAX_PICKED_FILES: usize = 16;
const MAX_EXTRACTED_IMAGES: usize = 6;
const MAX_EXPORT_FILES: usize = 256;
const MAX_EXPORT_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_EXPORT_TOTAL_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
struct OriginKey {
    scheme: String,
    host: String,
    port: u16,
}

fn origin_of(url: &reqwest::Url) -> Option<OriginKey> {
    let host = url.host_str()?.to_ascii_lowercase();
    let port = url.port_or_known_default()?;
    Some(OriginKey {
        scheme: url.scheme().to_ascii_lowercase(),
        host,
        port,
    })
}

fn is_loopback_url(url: &reqwest::Url) -> bool {
    match url.host_str() {
        Some(h) if h.eq_ignore_ascii_case("localhost") => true,
        Some(h) => h
            .trim_matches(|c| c == '[' || c == ']')
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.is_loopback()),
        None => false,
    }
}

fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    let is_cgnat = o[0] == 100 && (o[1] & 0b1100_0000) == 64;
    let is_benchmark = o[0] == 198 && (o[1] == 18 || o[1] == 19);
    let is_reserved = o[0] >= 240;
    !ip.is_private()
        && !ip.is_loopback()
        && !ip.is_link_local()
        && !ip.is_broadcast()
        && !ip.is_documentation()
        && !ip.is_unspecified()
        && !ip.is_multicast()
        && !is_cgnat
        && !is_benchmark
        && !is_reserved
}

fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_public_ipv4(mapped);
            }
            let seg = v6.segments();
            let is_ula = (seg[0] & 0xfe00) == 0xfc00;
            let is_link_local = (seg[0] & 0xffc0) == 0xfe80;
            let is_doc = seg[0] == 0x2001 && seg[1] == 0x0db8;
            !v6.is_loopback()
                && !v6.is_unspecified()
                && !v6.is_multicast()
                && !is_ula
                && !is_link_local
                && !is_doc
        }
    }
}

fn validate_asset_url(
    url: &reqwest::Url,
    allowed_local_origin: Option<&OriginKey>,
    resolve_dns: bool,
) -> Result<(), String> {
    if !url.username().is_empty() || url.password().is_some() {
        return Err(locale::text([
            "Unsupported image URL",
            "不支持的图片地址",
            "サポートされていない画像 URL です",
            "URL de imagen no compatible",
            "URL d’image non prise en charge",
        ])
        .into());
    }
    if let Some(allowed) = allowed_local_origin {
        if origin_of(url).as_ref() == Some(allowed) {
            return Ok(());
        }
    }
    if url.scheme() != "https" {
        return Err(locale::text([
            "Remote image URL must use https://",
            "远程图片地址必须使用 https://",
            "リモート画像 URL は https:// である必要があります",
            "La URL de la imagen remota debe usar https://",
            "L’URL de l’image distante doit utiliser https://",
        ])
        .into());
    }
    let Some(host) = url.host_str() else {
        return Err(locale::text([
            "Unsupported image URL",
            "不支持的图片地址",
            "サポートされていない画像 URL です",
            "URL de imagen no compatible",
            "URL d’image non prise en charge",
        ])
        .into());
    };
    let lower_host = host.to_ascii_lowercase();
    if lower_host == "localhost"
        || lower_host.ends_with(".localhost")
        || lower_host.ends_with(".local")
        || lower_host.ends_with(".internal")
    {
        return Err(locale::text([
            "Remote image URL cannot target a local network address",
            "远程图片地址不能指向本机或内网地址",
            "リモート画像 URL にローカルアドレスは指定できません",
            "La URL de imagen remota no puede apuntar a una dirección local",
            "L’URL d’image distante ne peut pas cibler une adresse locale",
        ])
        .into());
    }
    let trimmed_host = host.trim_matches(|c| c == '[' || c == ']');
    if let Ok(ip) = trimmed_host.parse::<IpAddr>() {
        if !is_public_ip(ip) {
            return Err(locale::text([
                "Remote image URL cannot target a private network address",
                "远程图片地址不能指向内网地址",
                "リモート画像 URL にプライベートアドレスは指定できません",
                "La URL de imagen remota no puede apuntar a una red privada",
                "L’URL d’image distante ne peut pas cibler un réseau privé",
            ])
            .into());
        }
        return Ok(());
    }
    if resolve_dns {
        let port = url.port_or_known_default().unwrap_or(443);
        let addrs = (trimmed_host, port).to_socket_addrs().map_err(|_| {
            locale::text([
                "Could not resolve remote image host",
                "无法解析远程图片域名",
                "リモート画像のホストを解決できません",
                "No se pudo resolver el host de la imagen remota",
                "Impossible de résoudre l’hôte de l’image distante",
            ])
        })?;
        let mut any = false;
        for addr in addrs {
            any = true;
            if !is_public_ip(addr.ip()) {
                return Err(locale::text([
                    "Remote image URL cannot target a private network address",
                    "远程图片地址不能指向内网地址",
                    "リモート画像 URL にプライベートアドレスは指定できません",
                    "La URL de imagen remota no puede apuntar a una red privada",
                    "L’URL d’image distante ne peut pas cibler un réseau privé",
                ])
                .into());
            }
        }
        if !any {
            return Err(locale::text([
                "Could not resolve remote image host",
                "无法解析远程图片域名",
                "リモート画像のホストを解決できません",
                "No se pudo resolver el host de la imagen remota",
                "Impossible de résoudre l’hôte de l’image distante",
            ])
            .into());
        }
    }
    Ok(())
}

fn redact_secret(text: &str, api_key: &str, max_chars: usize) -> String {
    let mut s = text.to_owned();
    let trimmed_key = api_key.trim();
    if trimmed_key.len() >= 4 {
        s = s.replace(trimmed_key, "[REDACTED]");
    }
    // Redact common query-param secret patterns if echoed in upstream URLs.
    for marker in ["key=", "api_key=", "token=", "authorization="] {
        let mut out = String::with_capacity(s.len());
        let mut rest = s.as_str();
        while let Some(pos) = rest.to_ascii_lowercase().find(marker) {
            out.push_str(&rest[..pos + marker.len()]);
            let after = &rest[pos + marker.len()..];
            let end = after
                .find(['&', ' ', '"', '\'', ')', ']'])
                .unwrap_or(after.len());
            out.push_str("[REDACTED]");
            rest = &after[end..];
        }
        out.push_str(rest);
        s = out;
    }
    s.chars()
        .filter(|c| !c.is_control() || *c == ' ')
        .take(max_chars)
        .collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceImageInput {
    pub mime_type: String,
    pub data_base64: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedImagePart {
    pub mime_type: String,
    pub data_base64: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiImageResponse {
    pub images: Vec<GeneratedImagePart>,
    pub text: String,
    pub used_native_layers: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedFileInput {
    pub path: String,
    pub data_base64: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedImageFile {
    pub name: String,
    pub mime_type: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ApiProtocol {
    Gemini,
    OpenAiChat,
    OpenAiImages,
}

#[derive(Debug, PartialEq, Eq)]
struct ResolvedEndpoint {
    url: String,
    model: String,
    protocol: ApiProtocol,
    is_local: bool,
    origin: Option<OriginKey>,
}

#[derive(Default)]
struct ExtractedParts {
    images: Vec<GeneratedImagePart>,
    remote_urls: Vec<String>,
    texts: Vec<String>,
}

fn validate_model_id(raw: &str, allow_empty: bool) -> Result<String, String> {
    let model = raw.trim();
    if model.is_empty() && allow_empty {
        return Ok(String::new());
    }
    let valid_chars = model
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ':'));
    let bad_path = model.is_empty()
        || model.len() > 160
        || !valid_chars
        || model.starts_with('/')
        || model.ends_with('/')
        || model.starts_with(':')
        || model.ends_with(':')
        || model.contains("//")
        || model.contains("..");
    if bad_path {
        return Err(locale::text([
            "Invalid AI model name (e.g. gemini-nano-banana-3 or google/gemini-nano-banana-3)",
            "AI 模型名称无效（示例：gemini-nano-banana-3 或 google/gemini-nano-banana-3，不能包含空格或 ..）",
            "AI モデル名が無効です（例：gemini-nano-banana-3）",
            "Nombre de modelo de IA no válido (p. ej. gemini-nano-banana-3)",
            "Nom de modèle IA invalide (ex. gemini-nano-banana-3)",
        ])
        .into());
    }
    Ok(model.to_owned())
}

fn is_allowed_http_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    parsed.scheme() == "https" || (parsed.scheme() == "http" && is_loopback_url(&parsed))
}

fn validate_endpoint(
    base_url: &str,
    model: &str,
    protocol_hint: Option<&str>,
    has_references: bool,
) -> Result<ResolvedEndpoint, String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    let parsed = reqwest::Url::parse(trimmed).ok();
    let valid_url = parsed.as_ref().is_some_and(|u| {
        u.username().is_empty()
            && u.password().is_none()
            && u.query().is_none()
            && u.fragment().is_none()
            && (u.scheme() == "https" || (u.scheme() == "http" && is_loopback_url(u)))
    });
    if !valid_url || trimmed.len() > 512 || trimmed.chars().any(char::is_control) {
        return Err(locale::text([
            "API base URL must use https:// (or local http://localhost)",
            "API 地址必须使用 https://（或本机 http://localhost）",
            "API のベース URL は https://（またはローカルの http://localhost）である必要があります",
            "La URL base de la API debe usar https:// (o http://localhost local)",
            "L’URL de base de l’API doit utiliser https:// (ou http://localhost local)",
        ])
        .into());
    }
    let parsed = parsed.unwrap();
    let is_local = is_loopback_url(&parsed);
    let origin = origin_of(&parsed);
    let host_lower = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let path_clean = parsed.path().trim_end_matches('/');
    let path_lower = path_clean.to_ascii_lowercase();
    let is_openrouter = host_lower == "openrouter.ai" || host_lower.ends_with(".openrouter.ai");
    let is_google_api = host_lower == "googleapis.com" || host_lower.ends_with(".googleapis.com");
    let hint = protocol_hint.unwrap_or("auto").trim().to_ascii_lowercase();

    let protocol = match hint.as_str() {
        "openai-images" | "images" => ApiProtocol::OpenAiImages,
        "openai-chat" | "openai" | "chat" => ApiProtocol::OpenAiChat,
        "gemini" => ApiProtocol::Gemini,
        _ => {
            if path_lower.ends_with("/chat/completions") || is_openrouter {
                ApiProtocol::OpenAiChat
            } else if path_lower.ends_with("/images")
                || path_lower.ends_with("/images/generations")
                || path_lower.ends_with("/images/edits")
                || (path_lower.ends_with("/v1") && !is_google_api)
            {
                ApiProtocol::OpenAiImages
            } else {
                ApiProtocol::Gemini
            }
        }
    };

    let build_url = |new_path: String| -> String {
        let mut u = parsed.clone();
        u.set_path(&new_path);
        u.to_string()
    };

    match protocol {
        ApiProtocol::OpenAiImages => {
            let clean_model = validate_model_id(model, true)?;
            let stripped = if path_lower.ends_with("/images/generations") {
                &path_clean[..path_clean.len() - "/generations".len()]
            } else if path_lower.ends_with("/images/edits") {
                &path_clean[..path_clean.len() - "/edits".len()]
            } else {
                path_clean
            };
            let images_root = if stripped.to_ascii_lowercase().ends_with("/images") {
                stripped.to_owned()
            } else {
                format!("{stripped}/images")
            };
            let new_path = if has_references {
                format!("{images_root}/edits")
            } else {
                format!("{images_root}/generations")
            };
            Ok(ResolvedEndpoint {
                url: build_url(new_path),
                model: clean_model,
                protocol,
                is_local,
                origin,
            })
        }
        ApiProtocol::OpenAiChat => {
            let clean_model = validate_model_id(model, is_local)?;
            let new_path = if path_lower.ends_with("/chat/completions") {
                path_clean.to_owned()
            } else {
                format!("{path_clean}/chat/completions")
            };
            Ok(ResolvedEndpoint {
                url: build_url(new_path),
                model: clean_model,
                protocol,
                is_local,
                origin,
            })
        }
        ApiProtocol::Gemini => {
            let clean_model = validate_model_id(model, false)?;
            let gemini_model = clean_model
                .strip_prefix("models/")
                .unwrap_or(&clean_model)
                .to_owned();
            let new_path = if path_lower.ends_with(":generatecontent") {
                path_clean.to_owned()
            } else if path_lower.ends_with("/models") {
                format!("{path_clean}/{gemini_model}:generateContent")
            } else {
                format!("{path_clean}/models/{gemini_model}:generateContent")
            };
            Ok(ResolvedEndpoint {
                url: build_url(new_path),
                model: gemini_model,
                protocol,
                is_local,
                origin,
            })
        }
    }
}

fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("image/jpeg");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.len() >= 6 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return Some("image/gif");
    }
    None
}

fn sniff_base64_mime(b64: &str) -> &'static str {
    let cleaned: String = b64
        .chars()
        .filter(|c| !c.is_whitespace())
        .take(24)
        .collect();
    if let Ok(head) = BASE64.decode(cleaned.as_bytes()) {
        if let Some(mime) = sniff_image_mime(&head) {
            return mime;
        }
    }
    "image/png"
}

fn parse_data_uri(uri: &str) -> Option<GeneratedImagePart> {
    let rest = uri.trim().strip_prefix("data:")?;
    let (meta, data) = rest.split_once(";base64,")?;
    let mime = meta.split(';').next().unwrap_or(meta).trim();
    let cleaned_data: String = data.chars().filter(|c| !c.is_whitespace()).collect();
    if !mime.starts_with("image/") || cleaned_data.is_empty() {
        return None;
    }
    Some(GeneratedImagePart {
        mime_type: mime.to_owned(),
        data_base64: cleaned_data,
    })
}

fn extract_inline_data(val: &Value) -> Option<GeneratedImagePart> {
    let inline = val
        .get("inlineData")
        .or_else(|| val.get("inline_data"))
        .unwrap_or(val)
        .as_object()?;
    let data = inline.get("data").and_then(Value::as_str)?;
    let cleaned_data: String = data.chars().filter(|c| !c.is_whitespace()).collect();
    if cleaned_data.is_empty() {
        return None;
    }
    let mime = inline
        .get("mimeType")
        .or_else(|| inline.get("mime_type"))
        .and_then(Value::as_str)
        .filter(|m| m.starts_with("image/"))
        .unwrap_or_else(|| sniff_base64_mime(&cleaned_data));
    Some(GeneratedImagePart {
        mime_type: mime.to_owned(),
        data_base64: cleaned_data,
    })
}

fn push_inline_image(part: GeneratedImagePart, out: &mut ExtractedParts) {
    if out.images.len() >= MAX_EXTRACTED_IMAGES {
        return;
    }
    let max_b64 = ((MAX_IMAGE_BYTES * 4) / 3) + 64;
    if part.data_base64.is_empty() || part.data_base64.len() as u64 > max_b64 {
        return;
    }
    if out
        .images
        .iter()
        .any(|existing| existing.data_base64 == part.data_base64)
    {
        return;
    }
    out.images.push(part);
}

fn push_uri_or_url(uri: &str, out: &mut ExtractedParts) {
    let trimmed = uri
        .trim()
        .trim_matches(|c| matches!(c, '<' | '>' | '"' | '\'' | '`'));
    if let Some(part) = parse_data_uri(trimmed) {
        push_inline_image(part, out);
        return;
    }
    if is_allowed_http_url(trimmed)
        && trimmed.len() <= 8192
        && !trimmed.chars().any(char::is_control)
        && out.remote_urls.len() < 8
        && !out.remote_urls.iter().any(|existing| existing == trimmed)
    {
        out.remote_urls.push(trimmed.to_owned());
    }
}

fn push_part_object(part: &Value, out: &mut ExtractedParts) {
    if let Some(text) = part.get("text").and_then(Value::as_str) {
        if !text.trim().is_empty() {
            scan_text_for_images(text, out);
        }
    }
    if let Some(inline) = part
        .get("inlineData")
        .or_else(|| part.get("inline_data"))
        .and_then(extract_inline_data)
    {
        push_inline_image(inline, out);
        return;
    }
    if let Some(b64) = part.get("b64_json").and_then(Value::as_str) {
        let cleaned: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
        if !cleaned.is_empty() {
            let mime = part
                .get("mime_type")
                .or_else(|| part.get("mimeType"))
                .and_then(Value::as_str)
                .filter(|m| m.starts_with("image/"))
                .unwrap_or_else(|| sniff_base64_mime(&cleaned));
            push_inline_image(
                GeneratedImagePart {
                    mime_type: mime.to_owned(),
                    data_base64: cleaned,
                },
                out,
            );
            return;
        }
    }
    let uri = part
        .pointer("/image_url/url")
        .or_else(|| part.pointer("/imageUrl/url"))
        .or_else(|| {
            part.get("image_url")
                .and_then(|v| v.as_str())
                .map(|_| part.get("image_url").unwrap())
        })
        .or_else(|| part.pointer("/fileData/fileUri"))
        .or_else(|| part.pointer("/file_data/file_uri"))
        .or_else(|| part.get("url"))
        .and_then(Value::as_str);
    if let Some(uri) = uri {
        push_uri_or_url(uri, out);
        return;
    }
    if matches!(
        part.get("type").and_then(Value::as_str),
        Some("image" | "output_image" | "image_generation_call")
    ) {
        if let Some(data) = part
            .get("data")
            .or_else(|| part.get("result"))
            .and_then(Value::as_str)
        {
            if let Some(img) = parse_data_uri(data) {
                push_inline_image(img, out);
            } else if !data.trim().is_empty() {
                let cleaned: String = data.chars().filter(|c| !c.is_whitespace()).collect();
                let mime = part
                    .get("mime_type")
                    .or_else(|| part.get("mimeType"))
                    .and_then(Value::as_str)
                    .filter(|m| m.starts_with("image/"))
                    .unwrap_or_else(|| sniff_base64_mime(&cleaned));
                push_inline_image(
                    GeneratedImagePart {
                        mime_type: mime.to_owned(),
                        data_base64: cleaned,
                    },
                    out,
                );
            }
        }
    }
}

fn scan_text_for_images(s: &str, out: &mut ExtractedParts) {
    let mut found_any = false;
    // 1. Inline base64 data URIs anywhere in text/markdown.
    let mut rest = s;
    while let Some(idx) = rest.find("data:image/") {
        let tail = &rest[idx..];
        let end = tail
            .find(|c: char| c.is_whitespace() || matches!(c, ')' | '"' | '\'' | '>' | ']'))
            .unwrap_or(tail.len());
        if let Some(img) = parse_data_uri(&tail[..end]) {
            push_inline_image(img, out);
            found_any = true;
        }
        rest = &tail[end..];
    }
    // 2. Markdown image links: ![alt](https://...) or ![alt](http://127.0.0.1...)
    // Skip `data:` URIs here because step 1 already extracted them once.
    let mut md = s;
    while let Some(start) = md.find("![") {
        let after_bang = &md[start + 2..];
        let Some(close_bracket) = after_bang.find("](") else {
            break;
        };
        let url_tail = &after_bang[close_bracket + 2..];
        let Some(close_paren) = url_tail.find(')') else {
            break;
        };
        let candidate = url_tail[..close_paren].trim();
        if !candidate.starts_with("data:") {
            let before_count = out.images.len() + out.remote_urls.len();
            push_uri_or_url(candidate, out);
            if out.images.len() + out.remote_urls.len() > before_count {
                found_any = true;
            }
        }
        md = &url_tail[close_paren + 1..];
    }
    // 3. Direct or inline https:// image URLs (e.g. prose or `[link](https://.../img.png)`).
    let trimmed = s.trim();
    if !found_any && is_allowed_http_url(trimmed) && !trimmed.contains(char::is_whitespace) {
        let before_count = out.remote_urls.len();
        push_uri_or_url(trimmed, out);
        if out.remote_urls.len() > before_count {
            found_any = true;
        }
    }
    if !found_any {
        let mut cursor = s;
        while let Some(idx) = cursor.find("https://") {
            let tail = &cursor[idx..];
            let end = tail
                .find(|c: char| c.is_whitespace() || matches!(c, ')' | '"' | '\'' | '>' | ']'))
                .unwrap_or(tail.len());
            let candidate = &tail[..end];
            let lower_cand = candidate.to_ascii_lowercase();
            let looks_like_image = [".png", ".jpg", ".jpeg", ".webp", ".gif", "/image", "/img"]
                .iter()
                .any(|marker| lower_cand.contains(marker));
            if looks_like_image {
                let before_count = out.remote_urls.len();
                push_uri_or_url(candidate, out);
                if out.remote_urls.len() > before_count {
                    found_any = true;
                }
            }
            cursor = &tail[end..];
        }
    }
    if !trimmed.is_empty() && !found_any {
        out.texts.push(trimmed.to_owned());
    }
}

fn extract_openai_images_only(body: &Value) -> ExtractedParts {
    let mut out = ExtractedParts::default();
    if let Some(arr) = body.get("data").and_then(Value::as_array) {
        for item in arr {
            if let Some(revised) = item.get("revised_prompt").and_then(Value::as_str) {
                if !revised.trim().is_empty() {
                    out.texts.push(revised.trim().to_owned());
                }
            }
            push_part_object(item, &mut out);
        }
    }
    out
}

fn extract_openai_chat_only(body: &Value) -> ExtractedParts {
    let mut out = ExtractedParts::default();
    if let Some(choices) = body.get("choices").and_then(Value::as_array) {
        for choice in choices {
            let Some(message) = choice.get("message") else {
                continue;
            };
            // OpenRouter & OpenAI multimodal `message.images` array.
            if let Some(arr) = message.get("images").and_then(Value::as_array) {
                for item in arr {
                    push_part_object(item, &mut out);
                }
            }
            // Gemini / OpenAI-compatible gateway `message.multi_mod_content` / `multiModContent` / `parts`.
            for key in ["multi_mod_content", "multiModContent", "parts"] {
                if let Some(arr) = message.get(key).and_then(Value::as_array) {
                    for item in arr {
                        push_part_object(item, &mut out);
                    }
                }
            }
            // Standard `message.content` array or string.
            if let Some(content) = message.get("content") {
                if let Some(arr) = content.as_array() {
                    for part in arr {
                        push_part_object(part, &mut out);
                    }
                } else if let Some(s) = content.as_str() {
                    scan_text_for_images(s, &mut out);
                }
            }
        }
    }
    out
}

fn extract_parts_for_protocol(protocol: ApiProtocol, body: &Value) -> ExtractedParts {
    let order = match protocol {
        ApiProtocol::Gemini => [
            ApiProtocol::Gemini,
            ApiProtocol::OpenAiImages,
            ApiProtocol::OpenAiChat,
        ],
        ApiProtocol::OpenAiChat => [
            ApiProtocol::OpenAiChat,
            ApiProtocol::OpenAiImages,
            ApiProtocol::Gemini,
        ],
        ApiProtocol::OpenAiImages => [
            ApiProtocol::OpenAiImages,
            ApiProtocol::OpenAiChat,
            ApiProtocol::Gemini,
        ],
    };
    let mut fallback = ExtractedParts::default();
    for (idx, kind) in order.into_iter().enumerate() {
        let part = match kind {
            ApiProtocol::Gemini => extract_gemini_parts(body),
            ApiProtocol::OpenAiChat => extract_openai_chat_only(body),
            ApiProtocol::OpenAiImages => extract_openai_images_only(body),
        };
        if !part.images.is_empty() || !part.remote_urls.is_empty() {
            return part;
        }
        if idx == 0 || (fallback.texts.is_empty() && !part.texts.is_empty()) {
            fallback = part;
        }
    }
    fallback
}

#[cfg(test)]
fn extract_openai_images_parts(body: &Value) -> ExtractedParts {
    extract_parts_for_protocol(ApiProtocol::OpenAiImages, body)
}

#[cfg(test)]
fn extract_openai_parts(body: &Value) -> ExtractedParts {
    extract_parts_for_protocol(ApiProtocol::OpenAiChat, body)
}

fn build_openai_payload(model: &str, prompt: &str, references: &[ReferenceImageInput]) -> Value {
    let mut content: Vec<Value> = Vec::with_capacity(references.len() + 1);
    for img in references {
        content.push(json!({
            "type": "image_url",
            "image_url": {
                "url": format!("data:{};base64,{}", img.mime_type, img.data_base64)
            }
        }));
    }
    content.push(json!({ "type": "text", "text": prompt }));
    let mut obj = serde_json::Map::new();
    if !model.is_empty() {
        obj.insert("model".into(), Value::String(model.to_owned()));
    }
    obj.insert("modalities".into(), json!(["image", "text"]));
    obj.insert(
        "messages".into(),
        json!([{ "role": "user", "content": content }]),
    );
    Value::Object(obj)
}

fn aspect_to_openai_size(aspect_ratio: &str) -> &'static str {
    match aspect_ratio.trim() {
        "1:1" => "1024x1024",
        "4:3" | "16:9" => "1536x1024",
        _ => "1024x1536",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ImagesFieldFormat {
    /// Standard OpenAI GPT-Image / compatible JSON schema: `images: [{ "image_url": "data:..." }]`.
    ObjectImageUrl,
    /// Legacy JSON string array schema: `images: ["data:..."]`.
    StringArray,
    /// Classic OpenAI multipart upload (`image` / `image[]`).
    Multipart,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct OpenAiImagesOptions {
    response_format: Option<&'static str>,
    include_size: bool,
    images_format: ImagesFieldFormat,
}

impl Default for OpenAiImagesOptions {
    fn default() -> Self {
        Self {
            // Omit `response_format` by default so OpenAI gpt-image-* and compatible gateways
            // work without tripping strict `response_format` validation; auto-retry adapts if needed.
            response_format: None,
            include_size: true,
            images_format: ImagesFieldFormat::ObjectImageUrl,
        }
    }
}

fn build_openai_images_payload(
    model: &str,
    prompt: &str,
    references: &[ReferenceImageInput],
    aspect_ratio: &str,
    opts: OpenAiImagesOptions,
) -> Value {
    let mut obj = serde_json::Map::new();
    if !model.is_empty() {
        obj.insert("model".into(), Value::String(model.to_owned()));
    }
    obj.insert("prompt".into(), Value::String(prompt.to_owned()));
    if let Some(fmt) = opts.response_format {
        obj.insert("response_format".into(), Value::String(fmt.into()));
    }
    if opts.include_size {
        obj.insert(
            "size".into(),
            Value::String(aspect_to_openai_size(aspect_ratio).into()),
        );
    }
    if !references.is_empty() {
        let imgs: Vec<Value> = references
            .iter()
            .map(|img| {
                let mime = sanitize_image_mime(&img.mime_type);
                let uri = format!("data:{mime};base64,{}", img.data_base64);
                match opts.images_format {
                    ImagesFieldFormat::ObjectImageUrl => json!({ "image_url": uri }),
                    ImagesFieldFormat::StringArray | ImagesFieldFormat::Multipart => {
                        Value::String(uri)
                    }
                }
            })
            .collect();
        obj.insert("images".into(), Value::Array(imgs));
    }
    Value::Object(obj)
}

fn next_openai_images_retry(
    current: OpenAiImagesOptions,
    status: u16,
    err_msg: &str,
    has_references: bool,
) -> Option<OpenAiImagesOptions> {
    if !matches!(status, 400 | 415 | 422) {
        return None;
    }
    let lower = err_msg.to_ascii_lowercase();
    let mut next = current;
    let json_only_proxy = lower.contains("json body only") || lower.contains("send json");

    if has_references
        && !json_only_proxy
        && current.images_format != ImagesFieldFormat::Multipart
        && (status == 415
            || lower.contains("multipart")
            || lower.contains("form-data")
            || lower.contains("missing required parameter: 'image'"))
    {
        next.images_format = ImagesFieldFormat::Multipart;
        return Some(next);
    }
    if matches!(status, 400 | 422) {
        if lower.contains("response_format") {
            if lower.contains("url") && current.response_format != Some("url") {
                next.response_format = Some("url");
                return Some(next);
            }
            if lower.contains("b64_json") && current.response_format != Some("b64_json") {
                next.response_format = Some("b64_json");
                return Some(next);
            }
            if current.response_format.is_some() {
                next.response_format = None;
                return Some(next);
            }
        }
        if lower.contains("size") && current.include_size {
            next.include_size = false;
            return Some(next);
        }
        let schema_hint = lower.contains("image")
            || lower.contains("multipart")
            || lower.contains("form")
            || lower.contains("schema")
            || lower.contains("parameter")
            || lower.contains("field")
            || lower.contains("invalid")
            || lower.contains("expected")
            || lower.contains("unsupported");
        if has_references && schema_hint {
            match current.images_format {
                ImagesFieldFormat::ObjectImageUrl => {
                    next.images_format = ImagesFieldFormat::StringArray;
                    return Some(next);
                }
                ImagesFieldFormat::StringArray if !json_only_proxy => {
                    next.images_format = ImagesFieldFormat::Multipart;
                    return Some(next);
                }
                _ => {}
            }
        }
    }
    None
}

fn sanitize_image_mime(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "image/jpeg" | "image/jpg" => "image/jpeg",
        "image/webp" => "image/webp",
        "image/gif" => "image/gif",
        _ => "image/png",
    }
}

fn validate_reference_images(references: &[ReferenceImageInput]) -> Result<(), String> {
    if references.len() > MAX_REFERENCE_IMAGES {
        return Err(locale::text([
            "Too many reference images (maximum 4)",
            "参考图数量过多（最多 4 张）",
            "参照画像が多すぎます（最大 4 枚）",
            "Demasiadas imágenes de referencia (máximo 4)",
            "Trop d’images de référence (4 maximum)",
        ])
        .into());
    }
    for img in references {
        if img.data_base64.is_empty()
            || img.data_base64.len() as u64 > (MAX_IMAGE_BYTES * 4 / 3) + 64
        {
            return Err(locale::text([
                "Each reference image must be smaller than 32 MB",
                "单张参考图大小不能超过 32 MB",
                "参照画像は 1 枚あたり 32 MB 未満にしてください",
                "Cada imagen de referencia debe pesar menos de 32 MB",
                "Chaque image de référence doit peser moins de 32 Mo",
            ])
            .into());
        }
    }
    Ok(())
}

fn build_openai_images_multipart(
    model: &str,
    prompt: &str,
    references: &[ReferenceImageInput],
    aspect_ratio: &str,
    opts: OpenAiImagesOptions,
) -> Result<(String, Vec<u8>), String> {
    let boundary = "----VTubeLeafImageBoundary7MA4YWxkTrZu0gW";
    let mut body = Vec::new();
    let push_text = |buf: &mut Vec<u8>, name: &str, val: &str| {
        buf.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        buf.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n").as_bytes(),
        );
        buf.extend_from_slice(val.as_bytes());
        buf.extend_from_slice(b"\r\n");
    };
    if !model.is_empty() {
        push_text(&mut body, "model", model);
    }
    push_text(&mut body, "prompt", prompt);
    if let Some(fmt) = opts.response_format {
        push_text(&mut body, "response_format", fmt);
    }
    if opts.include_size {
        push_text(&mut body, "size", aspect_to_openai_size(aspect_ratio));
    }

    let field_name = if references.len() > 1 {
        "image[]"
    } else {
        "image"
    };
    for (idx, img) in references.iter().enumerate() {
        let raw = BASE64
            .decode(img.data_base64.as_bytes())
            .map_err(|_| "Invalid reference image base64".to_owned())?;
        let mime = sanitize_image_mime(&img.mime_type);
        let ext = match mime {
            "image/jpeg" => "jpg",
            "image/webp" => "webp",
            "image/gif" => "gif",
            _ => "png",
        };
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            format!(
                "Content-Disposition: form-data; name=\"{field_name}\"; filename=\"ref_{idx}.{ext}\"\r\nContent-Type: {mime}\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend_from_slice(&raw);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    Ok((format!("multipart/form-data; boundary={boundary}"), body))
}

fn extract_gemini_parts(body: &Value) -> ExtractedParts {
    let mut out = ExtractedParts::default();
    if let Some(candidates) = body.get("candidates").and_then(Value::as_array) {
        for candidate in candidates {
            let Some(parts) = candidate
                .get("content")
                .and_then(|c| c.get("parts"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            for part in parts {
                push_part_object(part, &mut out);
            }
        }
    }
    out
}

fn build_gemini_payload(
    prompt: &str,
    references: &[ReferenceImageInput],
    aspect_ratio: &str,
    output_layers: bool,
) -> Value {
    let mut parts: Vec<Value> = Vec::with_capacity(references.len() + 1);
    for img in references {
        parts.push(json!({
            "inlineData": {
                "mimeType": img.mime_type,
                "data": img.data_base64,
            }
        }));
    }
    parts.push(json!({ "text": prompt }));

    let mut image_config = serde_json::Map::new();
    if !aspect_ratio.trim().is_empty() {
        image_config.insert(
            "aspectRatio".into(),
            Value::String(aspect_ratio.trim().into()),
        );
    }
    if output_layers {
        image_config.insert("outputLayers".into(), Value::Bool(true));
    }

    json!({
        "contents": [{ "role": "user", "parts": parts }],
        "generationConfig": {
            "responseModalities": ["TEXT", "IMAGE"],
            "imageConfig": Value::Object(image_config),
        }
    })
}

async fn read_response_bytes_capped(
    mut response: reqwest::Response,
    max_bytes: u64,
    err_too_large: &str,
    err_read: &str,
) -> Result<Vec<u8>, String> {
    if response.content_length().is_some_and(|len| len > max_bytes) {
        return Err(err_too_large.to_owned());
    }
    let initial = response
        .content_length()
        .map(|len| (len as usize).min(1024 * 1024))
        .unwrap_or(0);
    let mut buf = Vec::with_capacity(initial);
    while let Some(chunk) = response.chunk().await.map_err(|_| err_read.to_owned())? {
        if (buf.len() as u64).saturating_add(chunk.len() as u64) > max_bytes {
            return Err(err_too_large.to_owned());
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

fn response_too_large_msg() -> &'static str {
    locale::text([
        "AI response exceeds maximum size",
        "AI 响应体积超过上限",
        "AI の応答が上限サイズを超えています",
        "La respuesta de la IA supera el tamaño máximo",
        "La réponse de l’IA dépasse la taille maximale",
    ])
}

fn response_read_failed_msg() -> &'static str {
    locale::text([
        "Could not read the AI response",
        "无法读取 AI 接口返回内容",
        "AI の応答を読み込めませんでした",
        "No se pudo leer la respuesta de la IA",
        "Impossible de lire la réponse de l’IA",
    ])
}

async fn send_ai_request(
    client: &reqwest::Client,
    endpoint: &ResolvedEndpoint,
    api_key: &str,
    payload: &Value,
    timeout: Duration,
) -> Result<(reqwest::StatusCode, Value), String> {
    let mut req = client.post(&endpoint.url).timeout(timeout);
    if !api_key.is_empty() {
        req = match endpoint.protocol {
            ApiProtocol::Gemini => req.header("x-goog-api-key", api_key),
            ApiProtocol::OpenAiChat | ApiProtocol::OpenAiImages => {
                req.header("Authorization", format!("Bearer {api_key}"))
            }
        };
    }
    let response = req.json(payload).send().await.map_err(|error| {
        format!(
            "{}{}",
            locale::text([
                "AI request failed: ",
                "AI 接口请求失败：",
                "AI リクエストに失敗しました：",
                "Error en la solicitud de IA: ",
                "Échec de la requête IA : ",
            ]),
            redact_secret(&error.without_url().to_string(), api_key, 200)
        )
    })?;
    let status = response.status();
    let bytes = read_response_bytes_capped(
        response,
        MAX_RESPONSE_BYTES,
        response_too_large_msg(),
        response_read_failed_msg(),
    )
    .await?;
    let body: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| {
        json!({
            "error": {
                "message": String::from_utf8_lossy(&bytes).chars().take(240).collect::<String>()
            }
        })
    });
    Ok((status, body))
}

async fn send_raw_multipart_request(
    client: &reqwest::Client,
    endpoint: &ResolvedEndpoint,
    api_key: &str,
    content_type: &str,
    raw_body: Vec<u8>,
    timeout: Duration,
) -> Result<(reqwest::StatusCode, Value), String> {
    let mut req = client
        .post(&endpoint.url)
        .timeout(timeout)
        .header("Content-Type", content_type);
    if !api_key.is_empty() {
        req = req.header("Authorization", format!("Bearer {api_key}"));
    }
    let response = req.body(raw_body).send().await.map_err(|error| {
        format!(
            "{}{}",
            locale::text([
                "AI request failed: ",
                "AI 接口请求失败：",
                "AI リクエストに失敗しました：",
                "Error en la solicitud de IA: ",
                "Échec de la requête IA : ",
            ]),
            redact_secret(&error.without_url().to_string(), api_key, 200)
        )
    })?;
    let status = response.status();
    let bytes = read_response_bytes_capped(
        response,
        MAX_RESPONSE_BYTES,
        response_too_large_msg(),
        response_read_failed_msg(),
    )
    .await?;
    let body: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| {
        json!({
            "error": {
                "message": String::from_utf8_lossy(&bytes).chars().take(240).collect::<String>()
            }
        })
    });
    Ok((status, body))
}

async fn fetch_remote_image_part(
    client: &reqwest::Client,
    url: &str,
    allowed_local_origin: Option<&OriginKey>,
    timeout: Duration,
) -> Result<GeneratedImagePart, String> {
    if url.len() > 8192 || url.chars().any(char::is_control) {
        return Err(locale::text([
            "Unsupported image URL",
            "不支持的图片地址",
            "サポートされていない画像 URL です",
            "URL de imagen no compatible",
            "URL d’image non prise en charge",
        ])
        .into());
    }
    let parsed = reqwest::Url::parse(url).map_err(|_| {
        locale::text([
            "Unsupported image URL",
            "不支持的图片地址",
            "サポートされていない画像 URL です",
            "URL de imagen no compatible",
            "URL d’image non prise en charge",
        ])
    })?;
    validate_asset_url(&parsed, allowed_local_origin, true)?;
    let response = client
        .get(parsed)
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| {
            format!(
                "{}{}",
                locale::text([
                    "Image download failed: ",
                    "图片下载失败：",
                    "画像のダウンロードに失敗しました：",
                    "Error al descargar la imagen: ",
                    "Échec du téléchargement de l’image : ",
                ]),
                redact_secret(&e.without_url().to_string(), "", 160)
            )
        })?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status().as_u16()));
    }
    let bytes = read_response_bytes_capped(
        response,
        MAX_IMAGE_BYTES,
        locale::text([
            "Remote image exceeds 32 MB",
            "远程图片超过 32 MB",
            "リモート画像が 32 MB を超えています",
            "La imagen remota supera los 32 MB",
            "L’image distante dépasse 32 Mo",
        ]),
        locale::text([
            "Could not read remote image bytes",
            "无法读取远程图片内容",
            "リモート画像を読み込めませんでした",
            "No se pudo leer la imagen remota",
            "Impossible de lire l’image distante",
        ]),
    )
    .await?;
    if bytes.is_empty() {
        return Err(locale::text([
            "Remote image is empty",
            "远程图片为空",
            "リモート画像が空です",
            "La imagen remota está vacía",
            "L’image distante est vide",
        ])
        .into());
    }
    let mime_type = sniff_image_mime(&bytes).map(str::to_owned).ok_or_else(|| {
        locale::text([
            "Remote URL did not return a valid image",
            "远程地址未返回有效图片",
            "リモート URL から有効な画像が返されませんでした",
            "La URL remota no devolvió una imagen válida",
            "L’URL distante n’a pas renvoyé d’image valide",
        ])
        .to_owned()
    })?;
    Ok(GeneratedImagePart {
        mime_type,
        data_base64: BASE64.encode(&bytes),
    })
}

fn summarize_no_image_body(body: &Value, text: &str, api_key: &str) -> String {
    let clean_text = redact_secret(text, api_key, 180);
    if !clean_text.trim().is_empty() {
        return format!(" ({})", clean_text.trim());
    }
    let mut hints = Vec::new();
    if let Some(obj) = body.as_object() {
        let top_keys: Vec<String> = obj
            .keys()
            .take(8)
            .map(|k| redact_secret(k, api_key, 32))
            .collect();
        if !top_keys.is_empty() {
            hints.push(format!("keys=[{}]", top_keys.join(",")));
        }
    }
    if let Some(msg) = body
        .pointer("/choices/0/message")
        .and_then(Value::as_object)
    {
        let msg_keys: Vec<String> = msg
            .keys()
            .take(8)
            .map(|k| redact_secret(k, api_key, 32))
            .collect();
        if !msg_keys.is_empty() {
            hints.push(format!("message=[{}]", msg_keys.join(",")));
        }
        if let Some(content) = msg.get("content") {
            let kind = match content {
                Value::Null => "null".to_owned(),
                Value::String(s) => format!("str({})", s.len()),
                Value::Array(a) => format!("arr({})", a.len()),
                Value::Object(_) => "obj".to_owned(),
                _ => "other".to_owned(),
            };
            hints.push(format!("content={kind}"));
        }
    }
    if let Some(reason) = body
        .pointer("/choices/0/finish_reason")
        .or_else(|| body.pointer("/candidates/0/finishReason"))
        .and_then(Value::as_str)
    {
        hints.push(format!("finish={}", redact_secret(reason, api_key, 40)));
    }
    if hints.is_empty() {
        String::new()
    } else {
        format!(" [{}]", redact_secret(&hints.join("; "), api_key, 220))
    }
}

fn validate_inline_images(images: Vec<GeneratedImagePart>) -> Vec<GeneratedImagePart> {
    let mut valid = Vec::with_capacity(images.len().min(MAX_EXTRACTED_IMAGES));
    let mut total_bytes: u64 = 0;
    for part in images {
        if valid.len() >= MAX_EXTRACTED_IMAGES {
            break;
        }
        let Ok(raw) = BASE64.decode(part.data_base64.as_bytes()) else {
            continue;
        };
        let size = raw.len() as u64;
        if size == 0
            || size > MAX_IMAGE_BYTES
            || total_bytes.saturating_add(size) > MAX_RESPONSE_BYTES
        {
            continue;
        }
        let Some(mime) = sniff_image_mime(&raw) else {
            continue;
        };
        total_bytes += size;
        valid.push(GeneratedImagePart {
            mime_type: mime.to_owned(),
            data_base64: part.data_base64,
        });
    }
    valid
}

struct AiImageRequest {
    base_url: String,
    api_key: String,
    model: String,
    prompt: String,
    reference_images: Vec<ReferenceImageInput>,
    output_layers: bool,
    aspect_ratio: Option<String>,
    protocol: Option<String>,
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn ai_generate_image(
    window: WebviewWindow,
    base_url: String,
    api_key: String,
    model: String,
    prompt: String,
    reference_images: Vec<ReferenceImageInput>,
    output_layers: bool,
    aspect_ratio: Option<String>,
    protocol: Option<String>,
) -> Result<AiImageResponse, String> {
    require_main(&window)?;
    execute_ai_image_request(AiImageRequest {
        base_url,
        api_key,
        model,
        prompt,
        reference_images,
        output_layers,
        aspect_ratio,
        protocol,
    })
    .await
}

async fn execute_ai_image_request(req: AiImageRequest) -> Result<AiImageResponse, String> {
    let AiImageRequest {
        base_url,
        api_key,
        model,
        prompt,
        reference_images,
        output_layers,
        aspect_ratio,
        protocol,
    } = req;
    if prompt.trim().is_empty() || prompt.len() > 8000 {
        return Err(locale::text([
            "Prompt must be between 1 and 8000 characters",
            "提示词长度需在 1 到 8000 字之间",
            "プロンプトは 1〜8000 文字で入力してください",
            "El prompt debe tener entre 1 y 8000 caracteres",
            "Le prompt doit contenir entre 1 et 8000 caractères",
        ])
        .into());
    }
    validate_reference_images(&reference_images)?;
    let endpoint = validate_endpoint(
        &base_url,
        &model,
        protocol.as_deref(),
        !reference_images.is_empty(),
    )?;
    let api_key = api_key.trim().to_owned();
    let key_invalid = (api_key.is_empty() && !endpoint.is_local)
        || api_key.len() > 512
        || api_key.chars().any(char::is_control);
    if key_invalid {
        return Err(locale::text([
            "Enter a valid API key first",
            "请先填写有效的 API Key",
            "先に有効な API キーを入力してください",
            "Introduce primero una clave de API válida",
            "Saisissez d’abord une clé API valide",
        ])
        .into());
    }
    let aspect = aspect_ratio.unwrap_or_else(|| "3:4".into());

    let _ = rustls::crypto::ring::default_provider().install_default();
    let deadline = Instant::now() + Duration::from_secs(180);
    let remaining_timeout = |cap_secs: u64| -> Result<Duration, String> {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(locale::text([
                "AI request timed out",
                "AI 请求超时",
                "AI リクエストがタイムアウトしました",
                "La solicitud de IA agotó el tiempo de espera",
                "La requête IA a expiré",
            ])
            .into());
        }
        Ok(left.min(Duration::from_secs(cap_secs)))
    };

    // Authenticated provider client never follows redirects so credentials (including custom
    // headers like x-goog-api-key) and reference artwork cannot leak to another origin.
    let api_client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| {
            locale::text([
                "Could not initialize HTTP client",
                "无法初始化网络客户端",
                "HTTP クライアントを初期化できません",
                "No se pudo inicializar el cliente HTTP",
                "Impossible d’initialiser le client HTTP",
            ])
        })?;

    // Separate credential-free client for generated image downloads; enforces strict public-IP
    // checks on every redirect hop (allowing local HTTP only for the exact configured gateway origin).
    let allowed_local_origin = if endpoint.is_local {
        endpoint.origin.clone()
    } else {
        None
    };
    let redirect_local_origin = allowed_local_origin.clone();
    let asset_client = reqwest::Client::builder()
        .timeout(Duration::from_secs(45))
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= 5 {
                return attempt.stop();
            }
            if validate_asset_url(attempt.url(), redirect_local_origin.as_ref(), true).is_ok() {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()
        .map_err(|_| {
            locale::text([
                "Could not initialize HTTP client",
                "无法初始化网络客户端",
                "HTTP クライアントを初期化できません",
                "No se pudo inicializar el cliente HTTP",
                "Impossible d’initialiser le client HTTP",
            ])
        })?;

    let active_endpoint = endpoint;
    let mut used_native_layers = output_layers && active_endpoint.protocol == ApiProtocol::Gemini;
    let mut images_opts = OpenAiImagesOptions::default();
    let payload = match active_endpoint.protocol {
        ApiProtocol::Gemini => {
            build_gemini_payload(&prompt, &reference_images, &aspect, used_native_layers)
        }
        ApiProtocol::OpenAiChat => {
            build_openai_payload(&active_endpoint.model, &prompt, &reference_images)
        }
        ApiProtocol::OpenAiImages => build_openai_images_payload(
            &active_endpoint.model,
            &prompt,
            &reference_images,
            &aspect,
            images_opts,
        ),
    };
    let (mut status, mut body) = send_ai_request(
        &api_client,
        &active_endpoint,
        &api_key,
        &payload,
        remaining_timeout(120)?,
    )
    .await?;

    // Older Gemini image models reject `outputLayers`; fall back cleanly once when HTTP 400 occurs.
    if used_native_layers && status.as_u16() == 400 {
        used_native_layers = false;
        let fallback = build_gemini_payload(&prompt, &reference_images, &aspect, false);
        let retry = send_ai_request(
            &api_client,
            &active_endpoint,
            &api_key,
            &fallback,
            remaining_timeout(120)?,
        )
        .await?;
        status = retry.0;
        body = retry.1;
    }

    // For OpenAI Images (/generations and /edits), adapt seamlessly across gateways that require
    // `response_format: "url"`, OpenAI gpt-image-* JSON schemas, and classic multipart endpoints.
    if active_endpoint.protocol == ApiProtocol::OpenAiImages {
        let mut tried = vec![images_opts];
        for _ in 0..4 {
            if status.is_success() {
                break;
            }
            let err_msg = body
                .pointer("/error/message")
                .or_else(|| body.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let Some(next_opts) = next_openai_images_retry(
                images_opts,
                status.as_u16(),
                err_msg,
                !reference_images.is_empty(),
            ) else {
                break;
            };
            if tried.contains(&next_opts) {
                break;
            }
            tried.push(next_opts);
            images_opts = next_opts;
            let retry = if images_opts.images_format == ImagesFieldFormat::Multipart {
                let (ct, raw) = build_openai_images_multipart(
                    &active_endpoint.model,
                    &prompt,
                    &reference_images,
                    &aspect,
                    images_opts,
                )?;
                send_raw_multipart_request(
                    &api_client,
                    &active_endpoint,
                    &api_key,
                    &ct,
                    raw,
                    remaining_timeout(120)?,
                )
                .await?
            } else {
                let alt = build_openai_images_payload(
                    &active_endpoint.model,
                    &prompt,
                    &reference_images,
                    &aspect,
                    images_opts,
                );
                send_ai_request(
                    &api_client,
                    &active_endpoint,
                    &api_key,
                    &alt,
                    remaining_timeout(120)?,
                )
                .await?
            };
            status = retry.0;
            body = retry.1;
        }
    }

    if !status.is_success() {
        let message = body
            .pointer("/error/message")
            .or_else(|| body.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("Unknown API error");
        let safe_message = redact_secret(message, &api_key, 300);
        return Err(format!("HTTP {}: {safe_message}", status.as_u16()));
    }

    let mut extracted = extract_parts_for_protocol(active_endpoint.protocol, &body);
    extracted.images = validate_inline_images(extracted.images);

    let mut fetch_errors = Vec::new();
    for url in extracted.remote_urls.into_iter().take(MAX_EXTRACTED_IMAGES) {
        if extracted.images.len() >= MAX_EXTRACTED_IMAGES {
            break;
        }
        let step_timeout = match remaining_timeout(45) {
            Ok(t) => t,
            Err(err) => {
                fetch_errors.push(err);
                break;
            }
        };
        match fetch_remote_image_part(
            &asset_client,
            &url,
            allowed_local_origin.as_ref(),
            step_timeout,
        )
        .await
        {
            Ok(part) => extracted.images.push(part),
            Err(err) => fetch_errors.push(err),
        }
    }

    let text = extracted.texts.join("\n");
    if extracted.images.is_empty() {
        let detail = if !fetch_errors.is_empty() {
            format!(" ({})", redact_secret(&fetch_errors[0], &api_key, 200))
        } else {
            summarize_no_image_body(&body, &text, &api_key)
        };
        return Err(format!(
            "{}{detail}",
            locale::text([
                "The AI model returned no images. Try adjusting the prompt or model ID",
                "AI 未返回图片，请调整提示词或检查模型/协议设置",
                "AI モデルから画像が返されませんでした。プロンプトやモデル/プロトコル設定を確認してください",
                "El modelo de IA no devolvió imágenes. Revisa el prompt, el modelo o el protocolo",
                "Le modèle IA n’a renvoyé aucune image. Vérifiez le prompt, le modèle ou le protocole",
            ])
        ));
    }

    Ok(AiImageResponse {
        images: extracted.images,
        text,
        used_native_layers,
    })
}

#[tauri::command]
pub async fn save_leaf2d_model(
    window: WebviewWindow,
    app: tauri::AppHandle,
    files: Vec<GeneratedFileInput>,
) -> Result<ModelInfo, String> {
    require_main(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let decoded = decode_generated_files(files)?;
        let state = app.state::<AppState>();
        state.models.save_generated_leaf2d(decoded, &state.data_dir)
    })
    .await
    .map_err(|_| {
        locale::text([
            "Saving the generated avatar was interrupted",
            "保存生成角色任务中断",
            "生成キャラクターの保存が中断されました",
            "Se interrumpió el guardado del avatar generado",
            "L’enregistrement de l’avatar généré a été interrompu",
        ])
    })?
}

#[tauri::command]
pub async fn update_leaf2d_model(
    window: WebviewWindow,
    app: tauri::AppHandle,
    id: String,
    document_json: String,
) -> Result<ModelInfo, String> {
    require_main(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state
            .models
            .update_leaf2d_document(&id, document_json.as_bytes(), &state.data_dir)
    })
    .await
    .map_err(|_| {
        locale::text([
            "Updating the Leaf2D avatar was interrupted",
            "保存角色骨骼调整任务中断",
            "Leaf2D キャラクターの更新が中断されました",
            "Se interrumpió la actualización del avatar Leaf2D",
            "La mise à jour de l’avatar Leaf2D a été interrompue",
        ])
    })?
}

fn check_file_and_ancestor_paths<'a>(
    paths: impl IntoIterator<Item = &'a str>,
) -> Result<(), String> {
    let mut files = BTreeSet::new();
    let mut dirs = BTreeSet::new();
    for resource in paths {
        validate_leaf2d_resource_path(resource)?;
        let lower = resource.to_lowercase();
        if !files.insert(lower.clone()) || dirs.contains(&lower) {
            return Err(locale::text([
                "Duplicate or conflicting file path in model package",
                "模型包中包含重复或冲突的文件路径",
                "モデルパッケージに重複または競合するファイルパスがあります",
                "Ruta de archivo duplicada o en conflicto en el paquete del modelo",
                "Chemin de fichier en double ou en conflit dans le pack du modèle",
            ])
            .into());
        }
        let mut cursor = lower.as_str();
        while let Some((parent, _)) = cursor.rsplit_once('/') {
            if files.contains(parent) {
                return Err(locale::text([
                    "Duplicate or conflicting file path in model package",
                    "模型包中包含重复或冲突的文件路径",
                    "モデルパッケージに重複または競合するファイルパスがあります",
                    "Ruta de archivo duplicada o en conflicto en el paquete del modelo",
                    "Chemin de fichier en double ou en conflit dans le pack du modèle",
                ])
                .into());
            }
            dirs.insert(parent.to_owned());
            cursor = parent;
        }
    }
    Ok(())
}

fn preflight_generated_files(files: &[GeneratedFileInput]) -> Result<(), String> {
    if files.is_empty() || files.len() > MAX_EXPORT_FILES {
        return Err(locale::text([
            "Invalid number of model files for export",
            "待导出的模型文件数量无效",
            "エクスポートするモデルファイル数が無効です",
            "Número de archivos de modelo no válido para exportar",
            "Nombre de fichiers de modèle invalide pour l’exportation",
        ])
        .into());
    }
    check_file_and_ancestor_paths(files.iter().map(|f| f.path.as_str()))?;
    let mut est_total: u64 = 0;
    for item in files {
        let est_size = ((item.data_base64.len() as u64) * 3) / 4;
        if est_size > MAX_EXPORT_FILE_BYTES
            || est_total.saturating_add(est_size) > MAX_EXPORT_TOTAL_BYTES
        {
            return Err(locale::text([
                "Model package is too large to export",
                "模型包体积过大，无法导出",
                "モデルパッケージが大きすぎるためエクスポートできません",
                "El paquete del modelo es demasiado grande para exportarlo",
                "Le pack du modèle est trop volumineux pour être exporté",
            ])
            .into());
        }
        est_total += est_size;
    }
    Ok(())
}

fn decode_generated_files(
    files: Vec<GeneratedFileInput>,
) -> Result<Vec<(String, Vec<u8>)>, String> {
    preflight_generated_files(&files)?;
    let mut decoded = Vec::with_capacity(files.len());
    let mut total: u64 = 0;
    for item in files {
        let bytes = BASE64.decode(item.data_base64.as_bytes()).map_err(|_| {
            locale::text([
                "Invalid generated model file encoding",
                "生成模型资源编码无效",
                "生成されたモデルファイルのエンコードが無効です",
                "Codificación no válida del archivo del modelo generado",
                "Encodage invalide du fichier du modèle généré",
            ])
        })?;
        let size = bytes.len() as u64;
        if size > MAX_EXPORT_FILE_BYTES || total.saturating_add(size) > MAX_EXPORT_TOTAL_BYTES {
            return Err(locale::text([
                "Model package is too large to export",
                "模型包体积过大，无法导出",
                "モデルパッケージが大きすぎるためエクスポートできません",
                "El paquete del modelo es demasiado grande para exportarlo",
                "Le pack du modèle est trop volumineux pour être exporté",
            ])
            .into());
        }
        total += size;
        decoded.push((item.path, bytes));
    }
    Ok(decoded)
}

fn sanitize_zip_slug(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('_');
    if trimmed.is_empty() {
        "Leaf2DModel".into()
    } else {
        trimmed.chars().take(48).collect()
    }
}

#[cfg(test)]
pub fn build_leaf2d_zip_bytes(
    root_folder: &str,
    files: &[(String, Vec<u8>)],
) -> Result<Vec<u8>, String> {
    if files.is_empty() || files.len() > MAX_EXPORT_FILES {
        return Err(locale::text([
            "Invalid number of model files for export",
            "待导出的模型文件数量无效",
            "エクスポートするモデルファイル数が無効です",
            "Número de archivos de modelo no válido para exportar",
            "Nombre de fichiers de modèle invalide pour l’exportation",
        ])
        .into());
    }
    check_file_and_ancestor_paths(files.iter().map(|(r, _)| r.as_str()))?;
    let slug = sanitize_zip_slug(root_folder);
    let mut total: u64 = 0;
    let mut cursor = std::io::Cursor::new(Vec::<u8>::new());
    {
        let mut writer = ZipWriter::new(&mut cursor);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (resource, bytes) in files {
            let size = bytes.len() as u64;
            if size > MAX_EXPORT_FILE_BYTES || total.saturating_add(size) > MAX_EXPORT_TOTAL_BYTES {
                return Err(locale::text([
                    "Model package is too large to export",
                    "模型包体积过大，无法导出",
                    "モデルパッケージが大きすぎるためエクスポートできません",
                    "El paquete del modelo es demasiado grande para exportarlo",
                    "Le pack du modèle est trop volumineux pour être exporté",
                ])
                .into());
            }
            total += size;
            let entry_name = format!("{slug}/{resource}");
            writer.start_file(entry_name, options).map_err(|_| {
                locale::text([
                    "Could not create ZIP archive entry",
                    "无法写入 ZIP 压缩包条目",
                    "ZIP アーカイブ項目を作成できません",
                    "No se pudo crear la entrada del archivo ZIP",
                    "Impossible de créer l’entrée de l’archive ZIP",
                ])
            })?;
            writer.write_all(bytes).map_err(|_| {
                locale::text([
                    "Could not write model file into ZIP archive",
                    "无法将模型文件写入 ZIP 压缩包",
                    "モデルファイルを ZIP に書き込めません",
                    "No se pudo escribir el archivo del modelo en el ZIP",
                    "Impossible d’écrire le fichier du modèle dans le ZIP",
                ])
            })?;
        }
        writer.finish().map_err(|_| {
            locale::text([
                "Could not finalize ZIP archive",
                "无法完成 ZIP 压缩包打包",
                "ZIP アーカイブを完了できません",
                "No se pudo finalizar el archivo ZIP",
                "Impossible de finaliser l’archive ZIP",
            ])
        })?;
    }
    Ok(cursor.into_inner())
}

#[tauri::command]
pub async fn replace_leaf2d_model(
    window: WebviewWindow,
    app: tauri::AppHandle,
    id: String,
    files: Vec<GeneratedFileInput>,
) -> Result<ModelInfo, String> {
    require_main(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let decoded = decode_generated_files(files)?;
        let state = app.state::<AppState>();
        state
            .models
            .replace_leaf2d_model(&id, decoded, &state.data_dir)
    })
    .await
    .map_err(|_| {
        locale::text([
            "Updating the Leaf2D avatar was interrupted",
            "保存角色修改任务中断",
            "Leaf2D キャラクターの更新が中断されました",
            "Se interrumpió la actualización del avatar Leaf2D",
            "La mise à jour de l’avatar Leaf2D a été interrompue",
        ])
    })?
}

#[tauri::command]
pub async fn export_leaf2d_zip(
    window: WebviewWindow,
    app: tauri::AppHandle,
    name: String,
    files: Vec<GeneratedFileInput>,
) -> Result<bool, String> {
    require_main(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        preflight_generated_files(&files)?;
        let slug = sanitize_zip_slug(&name);
        // Choose destination first so canceling incurs zero decoding/compression work.
        let Some(selected) = app
            .dialog()
            .file()
            .set_title(locale::text([
                "Export Live2D model package (ZIP)",
                "导出 Live2D 模型包（ZIP）",
                "Live2D モデルパッケージ（ZIP）をエクスポート",
                "Exportar paquete de modelo Live2D (ZIP)",
                "Exporter le pack de modèle Live2D (ZIP)",
            ]))
            .set_file_name(format!("{slug}.zip"))
            .add_filter("Leaf2D ZIP Archive", &["zip"])
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = selected.into_path().map_err(|_| {
            locale::text([
                "Can only export to a local file",
                "仅支持导出到本机文件",
                "ローカルファイルにのみエクスポートできます",
                "Solo se puede exportar a un archivo local",
                "L’exportation n’est possible que vers un fichier local",
            ])
        })?;
        let parent = path.parent().ok_or_else(|| {
            locale::text([
                "Invalid export destination",
                "导出路径无效",
                "エクスポート先が無効です",
                "Destino de exportación no válido",
                "Destination d’exportation invalide",
            ])
        })?;
        let mut staging = tempfile::NamedTempFile::new_in(parent).map_err(|_| {
            locale::text([
                "Could not create export file",
                "无法创建导出文件",
                "エクスポートファイルを作成できません",
                "No se pudo crear el archivo de exportación",
                "Impossible de créer le fichier d’exportation",
            ])
        })?;
        {
            let mut writer = ZipWriter::new(staging.as_file_mut());
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            let mut total: u64 = 0;
            for item in files {
                let bytes = BASE64.decode(item.data_base64.as_bytes()).map_err(|_| {
                    locale::text([
                        "Invalid generated model file encoding",
                        "生成模型资源编码无效",
                        "生成されたモデルファイルのエンコードが無効です",
                        "Codificación no válida del archivo del modelo generado",
                        "Encodage invalide du fichier du modèle généré",
                    ])
                })?;
                let size = bytes.len() as u64;
                if size > MAX_EXPORT_FILE_BYTES
                    || total.saturating_add(size) > MAX_EXPORT_TOTAL_BYTES
                {
                    return Err(locale::text([
                        "Model package is too large to export",
                        "模型包体积过大，无法导出",
                        "モデルパッケージが大きすぎるためエクスポートできません",
                        "El paquete del modelo es demasiado grande para exportarlo",
                        "Le pack du modèle est trop volumineux pour être exporté",
                    ])
                    .into());
                }
                total += size;
                let entry_name = format!("{slug}/{}", item.path);
                writer.start_file(entry_name, options).map_err(|_| {
                    locale::text([
                        "Could not create ZIP archive entry",
                        "无法写入 ZIP 压缩包条目",
                        "ZIP アーカイブ項目を作成できません",
                        "No se pudo crear la entrada del archivo ZIP",
                        "Impossible de créer l’entrée de l’archive ZIP",
                    ])
                })?;
                writer.write_all(&bytes).map_err(|_| {
                    locale::text([
                        "Could not write model file into ZIP archive",
                        "无法将模型文件写入 ZIP 压缩包",
                        "モデルファイルを ZIP に書き込めません",
                        "No se pudo escribir el archivo del modelo en el ZIP",
                        "Impossible d’écrire le fichier du modèle dans le ZIP",
                    ])
                })?;
            }
            writer.finish().map_err(|_| {
                locale::text([
                    "Could not finalize ZIP archive",
                    "无法完成 ZIP 压缩包打包",
                    "ZIP アーカイブを完了できません",
                    "No se pudo finalizar el archivo ZIP",
                    "Impossible de finaliser l’archive ZIP",
                ])
            })?;
        }
        staging.persist(&path).map_err(|_| {
            locale::text([
                "Could not save export file",
                "无法保存导出文件",
                "エクスポートファイルを保存できません",
                "No se pudo guardar el archivo de exportación",
                "Impossible d’enregistrer le fichier d’exportation",
            ])
        })?;
        Ok(true)
    })
    .await
    .map_err(|_| {
        locale::text([
            "Exporting the model archive was interrupted",
            "导出模型包任务中断",
            "モデルアーカイブのエクスポートが中断されました",
            "Se interrumpió la exportación del paquete del modelo",
            "L’exportation de l’archive du modèle a été interrompue",
        ])
    })?
}

fn read_local_image_paths(paths: Vec<std::path::PathBuf>) -> Result<Vec<PickedImageFile>, String> {
    if paths.len() > MAX_PICKED_FILES {
        return Err(locale::text([
            "Select at most 16 image files at once",
            "一次最多选择 16 张图片",
            "一度に選択できる画像は最大 16 枚です",
            "Selecciona como máximo 16 imágenes a la vez",
            "Sélectionnez au maximum 16 images à la fois",
        ])
        .into());
    }
    let mut results = Vec::with_capacity(paths.len());
    for path in paths {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp") {
            continue;
        }
        let file = fs::File::open(&path).map_err(|_| {
            locale::text([
                "Could not read the selected image",
                "无法读取所选图片",
                "選択した画像を読み込めません",
                "No se pudo leer la imagen seleccionada",
                "Impossible de lire l’image sélectionnée",
            ])
        })?;
        let meta = file.metadata().map_err(|_| {
            locale::text([
                "Could not inspect the selected image",
                "无法读取所选图片",
                "選択した画像を確認できません",
                "No se pudo comprobar la imagen seleccionada",
                "Impossible de vérifier l’image sélectionnée",
            ])
        })?;
        if !meta.is_file() || meta.len() > MAX_IMAGE_BYTES {
            return Err(locale::text([
                "Each image must be smaller than 32 MB",
                "单张图片大小不能超过 32 MB",
                "1 枚の画像は 32 MB 未満である必要があります",
                "Cada imagen debe pesar menos de 32 MB",
                "Chaque image doit peser moins de 32 Mo",
            ])
            .into());
        }
        let mut bytes = Vec::with_capacity((meta.len() as usize).min(1024 * 1024));
        file.take(MAX_IMAGE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| {
                locale::text([
                    "Could not read the selected image",
                    "无法读取所选图片",
                    "選択した画像を読み込めません",
                    "No se pudo leer la imagen seleccionada",
                    "Impossible de lire l’image sélectionnée",
                ])
            })?;
        if bytes.len() as u64 > MAX_IMAGE_BYTES {
            return Err(locale::text([
                "Each image must be smaller than 32 MB",
                "单张图片大小不能超过 32 MB",
                "1 枚の画像は 32 MB 未満である必要があります",
                "Cada imagen debe pesar menos de 32 MB",
                "Chaque image doit peser moins de 32 Mo",
            ])
            .into());
        }
        let Some(detected_mime) = sniff_image_mime(&bytes) else {
            continue;
        };
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("layer.png")
            .to_owned();
        results.push(PickedImageFile {
            name,
            mime_type: detected_mime.to_owned(),
            data_base64: BASE64.encode(&bytes),
        });
    }
    Ok(results)
}

#[tauri::command]
pub async fn read_image_paths(
    window: WebviewWindow,
    paths: Vec<String>,
) -> Result<Vec<PickedImageFile>, String> {
    require_main(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let buf_paths = paths.into_iter().map(std::path::PathBuf::from).collect();
        read_local_image_paths(buf_paths)
    })
    .await
    .map_err(|_| {
        locale::text([
            "Reading dropped images was interrupted",
            "读取拖入图片任务中断",
            "ドロップされた画像の読み込みが中断されました",
            "Se interrumpió la lectura de imágenes arrastradas",
            "La lecture des images déposées a été interrompue",
        ])
    })?
}

#[tauri::command]
pub async fn choose_image_files(
    window: WebviewWindow,
    app: tauri::AppHandle,
    multiple: bool,
) -> Result<Vec<PickedImageFile>, String> {
    require_main(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let dialog = app
            .dialog()
            .file()
            .set_title(locale::text([
                "Select character image(s)",
                "选择角色图片",
                "キャラクター画像を選択",
                "Seleccionar imágenes de personaje",
                "Sélectionner des images de personnage",
            ]))
            .add_filter(
                "Images (PNG / JPEG / WebP)",
                &["png", "jpg", "jpeg", "webp"],
            );

        let picked = if multiple {
            dialog.blocking_pick_files().unwrap_or_default()
        } else {
            dialog
                .blocking_pick_file()
                .map(|file| vec![file])
                .unwrap_or_default()
        };

        let mut paths = Vec::with_capacity(picked.len());
        for entry in picked {
            let path = entry.into_path().map_err(|_| {
                locale::text([
                    "Only local image files are supported",
                    "仅支持选择本机图片文件",
                    "ローカルの画像ファイルのみ対応しています",
                    "Solo se admiten archivos de imagen locales",
                    "Seuls les fichiers image locaux sont pris en charge",
                ])
            })?;
            paths.push(path);
        }
        read_local_image_paths(paths)
    })
    .await
    .map_err(|_| {
        locale::text([
            "Image selection was interrupted",
            "图片选择任务中断",
            "画像の選択が中断されました",
            "Se interrumpió la selección de imágenes",
            "La sélection d’images a été interrompue",
        ])
    })?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn validates_gemini_openai_chat_and_openai_images_endpoints() {
        let gemini = validate_endpoint(
            "https://generativelanguage.googleapis.com/v1beta/",
            "models/gemini-nano-banana-3",
            None,
            false,
        )
        .unwrap();
        assert_eq!(gemini.protocol, ApiProtocol::Gemini);
        assert_eq!(
            gemini.url,
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent"
        );

        let openrouter = validate_endpoint(
            "https://openrouter.ai/api/v1",
            "google/gemini-nano-banana-3",
            Some("auto"),
            false,
        )
        .unwrap();
        assert_eq!(openrouter.protocol, ApiProtocol::OpenAiChat);
        assert_eq!(
            openrouter.url,
            "https://openrouter.ai/api/v1/chat/completions"
        );
        assert_eq!(openrouter.model, "google/gemini-nano-banana-3");

        // Auto-detect local /v1 as standard OpenAI Images gateway.
        let local_v1_gen =
            validate_endpoint("http://127.0.0.1:8080/v1", "", Some("auto"), false).unwrap();
        assert_eq!(local_v1_gen.protocol, ApiProtocol::OpenAiImages);
        assert_eq!(
            local_v1_gen.url,
            "http://127.0.0.1:8080/v1/images/generations"
        );

        let local_v1_edit = validate_endpoint(
            "http://127.0.0.1:8080/v1",
            "provider/nano-banana-3",
            Some("auto"),
            true,
        )
        .unwrap();
        assert_eq!(local_v1_edit.protocol, ApiProtocol::OpenAiImages);
        assert_eq!(local_v1_edit.url, "http://127.0.0.1:8080/v1/images/edits");

        // Auto-detect local standard OpenAI Images gateway from /v1/images with optional blank model.
        let local_img_gen =
            validate_endpoint("http://127.0.0.1:8080/v1/images", "", Some("auto"), false).unwrap();
        assert_eq!(local_img_gen.protocol, ApiProtocol::OpenAiImages);
        assert_eq!(
            local_img_gen.url,
            "http://127.0.0.1:8080/v1/images/generations"
        );
        assert!(local_img_gen.model.is_empty());
        assert!(local_img_gen.is_local);

        let local_img_edit = validate_endpoint(
            "http://127.0.0.1:8080/v1/images",
            "provider/nano-banana-3",
            Some("auto"),
            true,
        )
        .unwrap();
        assert_eq!(local_img_edit.protocol, ApiProtocol::OpenAiImages);
        assert_eq!(local_img_edit.url, "http://127.0.0.1:8080/v1/images/edits");
        assert_eq!(local_img_edit.model, "provider/nano-banana-3");

        // Explicit openai-images protocol with standard /v1 base URL.
        let explicit_gen = validate_endpoint(
            "http://127.0.0.1:8080/v1",
            "provider/nano-banana-3",
            Some("openai-images"),
            false,
        )
        .unwrap();
        assert_eq!(explicit_gen.protocol, ApiProtocol::OpenAiImages);
        assert_eq!(
            explicit_gen.url,
            "http://127.0.0.1:8080/v1/images/generations"
        );

        let explicit_edit =
            validate_endpoint("http://127.0.0.1:8080/v1", "", Some("openai-images"), true).unwrap();
        assert_eq!(explicit_edit.url, "http://127.0.0.1:8080/v1/images/edits");

        // Any custom HTTPS /v1 gateway auto-routes to OpenAI Images.
        let custom_v1 = validate_endpoint(
            "https://router.example.com/v1",
            "provider/nano-banana-3",
            Some("auto"),
            false,
        )
        .unwrap();
        assert_eq!(custom_v1.protocol, ApiProtocol::OpenAiImages);
        assert_eq!(
            custom_v1.url,
            "https://router.example.com/v1/images/generations"
        );

        // Local Gemini route (/v1beta) auto-routes to Gemini.
        let local_gemini = validate_endpoint(
            "http://127.0.0.1:8080/proxy/v1beta",
            "google/gemini-nano-banana-3",
            Some("auto"),
            false,
        )
        .unwrap();
        assert_eq!(local_gemini.protocol, ApiProtocol::Gemini);
        assert_eq!(
            local_gemini.url,
            "http://127.0.0.1:8080/proxy/v1beta/models/google/gemini-nano-banana-3:generateContent"
        );

        assert!(validate_endpoint(
            "http://localhost:8080/v1beta",
            "gemini-nano-banana-3",
            None,
            false
        )
        .is_ok());
        assert!(validate_endpoint(
            "http://example.com/v1beta",
            "gemini-nano-banana-3",
            None,
            false
        )
        .is_err());
        assert!(validate_endpoint(
            "https://generativelanguage.googleapis.com/v1beta",
            "../bad",
            None,
            false
        )
        .is_err());
        assert!(validate_endpoint(
            "https://generativelanguage.googleapis.com/v1beta",
            "bad model",
            None,
            false
        )
        .is_err());
    }

    #[test]
    fn extracts_openai_multimod_inline_data_remote_urls_and_images_api() {
        // 1. OpenRouter `message.images` + multimodal `multi_mod_content[].inline_data` + `content[].inline_data` + remote https URL.
        let chat_body = json!({
            "choices": [{
                "message": {
                    "images": [
                        { "image_url": { "url": "data:image/png;base64,QUFB" } },
                        { "image_url": { "url": "https://cdn.example.com/layer1.png" } }
                    ],
                    "multi_mod_content": [
                        { "inline_data": { "mime_type": "image/webp", "data": "QkJC" } }
                    ],
                    "content": [
                        { "type": "text", "text": "![preview](https://cdn.example.com/layer2.png)" },
                        { "inlineData": { "mimeType": "image/jpeg", "data": "Q0ND" } }
                    ]
                }
            }]
        });
        let extracted = extract_openai_parts(&chat_body);
        assert_eq!(extracted.images.len(), 3);
        assert_eq!(extracted.images[0].data_base64, "QUFB");
        assert_eq!(extracted.images[1].mime_type, "image/webp");
        assert_eq!(extracted.images[1].data_base64, "QkJC");
        assert_eq!(extracted.images[2].mime_type, "image/jpeg");
        assert_eq!(extracted.images[2].data_base64, "Q0ND");
        assert_eq!(
            extracted.remote_urls,
            vec![
                "https://cdn.example.com/layer1.png".to_owned(),
                "https://cdn.example.com/layer2.png".to_owned(),
            ]
        );

        // 2. Standard OpenAI Images API `{ data: [{ b64_json, mime_type }, { url }] }`.
        let images_body = json!({
            "data": [
                { "b64_json": "QUFB", "mime_type": "image/png", "revised_prompt": "anime girl" },
                { "url": "https://cdn.example.com/generated.webp" }
            ]
        });
        let img_res = extract_openai_images_parts(&images_body);
        assert_eq!(img_res.images.len(), 1);
        assert_eq!(img_res.images[0].mime_type, "image/png");
        assert_eq!(img_res.images[0].data_base64, "QUFB");
        assert_eq!(
            img_res.remote_urls,
            vec!["https://cdn.example.com/generated.webp".to_owned()]
        );
        assert_eq!(img_res.texts, vec!["anime girl".to_owned()]);

        // 3. Payload builder omits blank model and response_format by default, attaches `images: [...]` for edits,
        //    and adapts cleanly on `response_format must be url`, size, or multipart errors.
        let default_opts = OpenAiImagesOptions::default();
        let gen_payload =
            build_openai_images_payload("", "cute character", &[], "3:4", default_opts);
        assert!(gen_payload.get("model").is_none());
        assert!(gen_payload.get("response_format").is_none());
        assert_eq!(gen_payload["size"], "1024x1536");
        let refs = vec![ReferenceImageInput {
            mime_type: "image/png".into(),
            data_base64: "QUFB".into(),
        }];
        let edit_payload = build_openai_images_payload(
            "provider/nano-banana-3",
            "split",
            &refs,
            "3:4",
            default_opts,
        );
        assert_eq!(edit_payload["model"], "provider/nano-banana-3");
        assert_eq!(
            edit_payload["images"][0]["image_url"],
            "data:image/png;base64,QUFB"
        );

        let retry_url =
            next_openai_images_retry(default_opts, 400, "`response_format` must be `url`", false)
                .unwrap();
        assert_eq!(retry_url.response_format, Some("url"));
        let retry_size =
            next_openai_images_retry(retry_url, 400, "Unsupported size: 1024x1536", false).unwrap();
        assert!(!retry_size.include_size);
        let retry_str_arr =
            next_openai_images_retry(default_opts, 400, "invalid images element", true).unwrap();
        assert_eq!(retry_str_arr.images_format, ImagesFieldFormat::StringArray);
        let retry_multipart =
            next_openai_images_retry(default_opts, 415, "Unsupported Media Type", true).unwrap();
        assert_eq!(retry_multipart.images_format, ImagesFieldFormat::Multipart);
        // JSON-only proxy 415 explicitly asks for JSON, so never flip to multipart.
        assert!(next_openai_images_retry(
            default_opts,
            415,
            "proxy accepts a JSON body only: Send JSON",
            true
        )
        .is_none());

        // 4. Diagnostic summary surfaces upstream text or message keys cleanly.
        let no_img = json!({
            "id": "chat-1",
            "choices": [{ "finish_reason": "stop", "message": { "role": "assistant", "reasoning": "thinking" } }]
        });
        let diag = summarize_no_image_body(&no_img, "", "");
        assert!(diag.contains("message=["));
        assert!(diag.contains("finish=stop"));
        assert_eq!(
            summarize_no_image_body(&no_img, "Model refused", ""),
            " (Model refused)"
        );
        // Secret redaction removes API keys from echoed diagnostics.
        assert!(!summarize_no_image_body(
            &no_img,
            "invalid key sk-super-secret-1234",
            "sk-super-secret-1234"
        )
        .contains("sk-super-secret-1234"));
        // Mixed empty envelope with both data & choices must NOT recurse infinitely.
        let mixed_empty = json!({ "data": [{}], "choices": [{ "message": { "content": "" } }] });
        let extracted_empty = extract_openai_images_parts(&mixed_empty);
        assert!(extracted_empty.images.is_empty());
        assert!(extracted_empty.remote_urls.is_empty());
        // Markdown inline data URI is extracted only once (not duplicated).
        let md_inline = json!({
            "choices": [{ "message": { "content": "![layer](data:image/png;base64,QUFB)" } }]
        });
        let extracted_md = extract_openai_parts(&md_inline);
        assert_eq!(extracted_md.images.len(), 1);
        // 5xx errors must never trigger compatibility retry.
        assert!(
            next_openai_images_retry(default_opts, 500, "multipart internal error", true).is_none()
        );
        // Private-network & non-matching local URLs rejected by asset URL validator.
        let private_url = reqwest::Url::parse("https://169.254.169.254/latest/meta-data").unwrap();
        assert!(validate_asset_url(&private_url, None, false).is_err());
        let local_http = reqwest::Url::parse("http://127.0.0.1:9999/secret.png").unwrap();
        assert!(validate_asset_url(&local_http, None, false).is_err());
        let same_origin = origin_of(&local_http);
        assert!(validate_asset_url(&local_http, same_origin.as_ref(), false).is_ok());
        // File vs ancestor directory conflict rejected in ZIP export.
        assert!(build_leaf2d_zip_bytes(
            "Mori",
            &[
                ("layers".into(), b"file".to_vec()),
                ("layers/head.png".into(), b"\x89PNG\r\n\x1a\n".to_vec()),
            ]
        )
        .is_err());
    }

    #[test]
    fn extracts_multiple_inline_layers_from_gemini_response() {
        let body = json!({
            "candidates": [{
                "content": {
                    "parts": [
                        { "text": "Split into 2 layers" },
                        { "inlineData": { "mimeType": "image/png", "data": "QUFB" } },
                        { "inline_data": { "mime_type": "image/png", "data": "QkJC" } }
                    ]
                }
            }]
        });
        let extracted = extract_gemini_parts(&body);
        assert_eq!(extracted.texts.join("\n"), "Split into 2 layers");
        assert_eq!(extracted.images.len(), 2);
        assert_eq!(extracted.images[0].data_base64, "QUFB");
        assert_eq!(extracted.images[1].data_base64, "QkJC");
    }

    #[test]
    fn builds_valid_leaf2d_zip_and_rejects_unsafe_paths() {
        let files = vec![
            ("Mori.leaf2d.json".into(), b"{\"Version\":1}".to_vec()),
            ("layers/head.png".into(), b"\x89PNG\r\n\x1a\n".to_vec()),
        ];
        let zip_bytes = build_leaf2d_zip_bytes("Mori Studio!", &files).unwrap();
        assert_eq!(&zip_bytes[0..2], b"PK");
        let mut archive = zip::ZipArchive::new(Cursor::new(zip_bytes)).unwrap();
        assert_eq!(archive.len(), 2);
        let names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().to_owned())
            .collect();
        assert!(names.contains(&"Mori_Studio/Mori.leaf2d.json".to_owned()));
        assert!(names.contains(&"Mori_Studio/layers/head.png".to_owned()));

        assert!(
            build_leaf2d_zip_bytes("Mori", &[("../escape.png".into(), b"bad".to_vec())]).is_err()
        );
    }

    #[test]
    fn reads_local_image_paths_filters_non_images_and_enforces_limit() {
        let dir = tempfile::tempdir().unwrap();
        let png = dir.path().join("avatar.png");
        let txt = dir.path().join("notes.txt");
        fs::write(&png, b"\x89PNG\r\n\x1a\n").unwrap();
        fs::write(&txt, b"ignore me").unwrap();

        let loaded = read_local_image_paths(vec![png.clone(), txt]).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].name, "avatar.png");
        assert_eq!(loaded[0].mime_type, "image/png");
        assert!(!loaded[0].data_base64.is_empty());

        let too_many = vec![png; MAX_PICKED_FILES + 1];
        assert!(read_local_image_paths(too_many).is_err());
    }

    #[tokio::test]
    async fn e2e_openai_images_url_retry_and_b64_gateway_flow() {
        use http_body_util::{BodyExt, Full};
        use hyper::{
            body::Bytes, server::conn::http1, service::service_fn, Request, Response, StatusCode,
        };
        use hyper_util::rt::TokioIo;
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let png_bytes: &'static [u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        let png_b64 = BASE64.encode(png_bytes);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let url_gateway_calls = Arc::new(AtomicUsize::new(0));
        let b64_gateway_calls = Arc::new(AtomicUsize::new(0));

        let u_calls = url_gateway_calls.clone();
        let b_calls = b64_gateway_calls.clone();
        let server_b64 = png_b64.clone();
        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let u_calls = u_calls.clone();
                let b_calls = b_calls.clone();
                let server_b64 = server_b64.clone();
                tokio::spawn(async move {
                    let svc = service_fn(move |req: Request<hyper::body::Incoming>| {
                        let u_calls = u_calls.clone();
                        let b_calls = b_calls.clone();
                        let server_b64 = server_b64.clone();
                        async move {
                            let path = req.uri().path().to_owned();
                            if path == "/cdn/out.png" {
                                return Ok::<_, std::convert::Infallible>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header("Content-Type", "image/png")
                                        .body(Full::new(Bytes::from_static(png_bytes)))
                                        .unwrap(),
                                );
                            }
                            let raw = req.into_body().collect().await.unwrap().to_bytes();
                            let body: Value = serde_json::from_slice(&raw).unwrap_or_default();

                            // Simulated strict URL-only OpenAI Images gateway: requires `response_format == "url"`.
                            if path == "/url-gateway/v1/images/generations"
                                || path == "/url-gateway/v1/images/edits"
                            {
                                u_calls.fetch_add(1, Ordering::SeqCst);
                                if body.get("response_format").and_then(Value::as_str)
                                    != Some("url")
                                {
                                    let err = json!({ "error": { "message": "`response_format` must be `url`" } });
                                    return Ok(Response::builder()
                                        .status(StatusCode::BAD_REQUEST)
                                        .header("Content-Type", "application/json")
                                        .body(Full::new(Bytes::from(err.to_string())))
                                        .unwrap());
                                }
                                let ok = json!({
                                    "data": [{ "url": format!("http://{addr}/cdn/out.png") }]
                                });
                                return Ok(Response::builder()
                                    .status(StatusCode::OK)
                                    .header("Content-Type", "application/json")
                                    .body(Full::new(Bytes::from(ok.to_string())))
                                    .unwrap());
                            }

                            // Simulated local OpenAI Images gateway returning b64_json directly.
                            if path == "/v1/images/generations" || path == "/v1/images/edits" {
                                b_calls.fetch_add(1, Ordering::SeqCst);
                                let ok = json!({
                                    "data": [{ "b64_json": server_b64, "mime_type": "image/png" }]
                                });
                                return Ok(Response::builder()
                                    .status(StatusCode::OK)
                                    .header("Content-Type", "application/json")
                                    .body(Full::new(Bytes::from(ok.to_string())))
                                    .unwrap());
                            }

                            Ok(Response::builder()
                                .status(StatusCode::NOT_FOUND)
                                .body(Full::new(Bytes::new()))
                                .unwrap())
                        }
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), svc)
                        .await;
                });
            }
        });

        // Standard /v1 with default model (generations + edits) succeed on 1st try each.
        let b64_gen = execute_ai_image_request(AiImageRequest {
            base_url: format!("http://{addr}/v1"),
            api_key: String::new(),
            model: String::new(),
            prompt: "cute anime girl".into(),
            reference_images: vec![],
            output_layers: false,
            aspect_ratio: Some("3:4".into()),
            protocol: Some("auto".into()),
        })
        .await
        .unwrap();
        assert_eq!(b64_gen.images.len(), 1);
        assert_eq!(b64_gen.images[0].data_base64, png_b64);

        let b64_edit = execute_ai_image_request(AiImageRequest {
            base_url: format!("http://{addr}/v1"),
            api_key: String::new(),
            model: String::new(),
            prompt: "isolate front bangs".into(),
            reference_images: vec![ReferenceImageInput {
                mime_type: "image/png".into(),
                data_base64: png_b64.clone(),
            }],
            output_layers: false,
            aspect_ratio: Some("3:4".into()),
            protocol: Some("auto".into()),
        })
        .await
        .unwrap();
        assert_eq!(b64_edit.images.len(), 1);
        assert_eq!(b64_gateway_calls.load(Ordering::SeqCst), 2);

        // Strict gateway rejects missing response_format with HTTP 400 (`response_format` must be `url`),
        // automatically retries with `response_format: "url"`, fetches the returned image URL, and returns PNG bytes.
        let url_gen = execute_ai_image_request(AiImageRequest {
            base_url: format!("http://{addr}/url-gateway/v1"),
            api_key: "sk-test".into(),
            model: "gemini-nano-banana-3".into(),
            prompt: "cute anime girl".into(),
            reference_images: vec![],
            output_layers: false,
            aspect_ratio: Some("3:4".into()),
            protocol: Some("auto".into()),
        })
        .await
        .unwrap();
        assert_eq!(url_gen.images.len(), 1);
        assert_eq!(url_gen.images[0].mime_type, "image/png");
        assert_eq!(url_gen.images[0].data_base64, png_b64);

        let url_edit = execute_ai_image_request(AiImageRequest {
            base_url: format!("http://{addr}/url-gateway/v1"),
            api_key: "sk-test".into(),
            model: "gemini-nano-banana-3".into(),
            prompt: "isolate front bangs".into(),
            reference_images: vec![ReferenceImageInput {
                mime_type: "image/png".into(),
                data_base64: png_b64.clone(),
            }],
            output_layers: false,
            aspect_ratio: Some("3:4".into()),
            protocol: Some("auto".into()),
        })
        .await
        .unwrap();
        assert_eq!(url_edit.images.len(), 1);
        assert_eq!(url_edit.images[0].data_base64, png_b64);
        assert_eq!(url_gateway_calls.load(Ordering::SeqCst), 4); // 2 initial + 2 auto-retries with response_format=url

        server.abort();
    }
}
