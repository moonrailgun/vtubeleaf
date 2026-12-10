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
    io::{Cursor, Write as _},
    time::Duration,
};
use tauri::{Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

const MAX_IMAGE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_RESPONSE_BYTES: u64 = 96 * 1024 * 1024;
const MAX_REFERENCE_IMAGES: usize = 4;
const MAX_PICKED_FILES: usize = 16;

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
    url.starts_with("https://")
        || url.starts_with("http://127.0.0.1")
        || url.starts_with("http://localhost")
}

fn is_local_http_url(url: &str) -> bool {
    url.starts_with("http://127.0.0.1") || url.starts_with("http://localhost")
}

fn validate_endpoint(
    base_url: &str,
    model: &str,
    protocol_hint: Option<&str>,
    has_references: bool,
) -> Result<ResolvedEndpoint, String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    if !is_allowed_http_url(trimmed) || trimmed.len() > 512 || trimmed.chars().any(char::is_control)
    {
        return Err(locale::text([
            "API base URL must use https:// (or local http://localhost)",
            "API 地址必须使用 https://（或本机 http://localhost）",
            "API のベース URL は https://（またはローカルの http://localhost）である必要があります",
            "La URL base de la API debe usar https:// (o http://localhost local)",
            "L’URL de base de l’API doit utiliser https:// (ou http://localhost local)",
        ])
        .into());
    }
    let is_local = is_local_http_url(trimmed);
    let lower = trimmed.to_ascii_lowercase();
    let hint = protocol_hint.unwrap_or("auto").trim().to_ascii_lowercase();

    let protocol = match hint.as_str() {
        "openai-images" | "images" => ApiProtocol::OpenAiImages,
        "openai-chat" | "openai" | "chat" => ApiProtocol::OpenAiChat,
        "gemini" => ApiProtocol::Gemini,
        _ => {
            if lower.ends_with("/chat/completions") || lower.contains("openrouter.ai") {
                ApiProtocol::OpenAiChat
            } else if lower.ends_with("/images")
                || lower.ends_with("/images/generations")
                || lower.ends_with("/images/edits")
                || (lower.ends_with("/v1") && !lower.contains("googleapis.com"))
            {
                ApiProtocol::OpenAiImages
            } else {
                ApiProtocol::Gemini
            }
        }
    };

    match protocol {
        ApiProtocol::OpenAiImages => {
            let clean_model = validate_model_id(model, true)?;
            let stripped = if lower.ends_with("/images/generations") {
                &trimmed[..trimmed.len() - "/generations".len()]
            } else if lower.ends_with("/images/edits") {
                &trimmed[..trimmed.len() - "/edits".len()]
            } else {
                trimmed
            };
            let images_root = if stripped.to_ascii_lowercase().ends_with("/images") {
                stripped.to_owned()
            } else {
                format!("{stripped}/images")
            };
            let url = if has_references {
                format!("{images_root}/edits")
            } else {
                format!("{images_root}/generations")
            };
            Ok(ResolvedEndpoint {
                url,
                model: clean_model,
                protocol,
                is_local,
            })
        }
        ApiProtocol::OpenAiChat => {
            let clean_model = validate_model_id(model, is_local)?;
            let url = if lower.ends_with("/chat/completions") {
                trimmed.to_owned()
            } else {
                format!("{trimmed}/chat/completions")
            };
            Ok(ResolvedEndpoint {
                url,
                model: clean_model,
                protocol,
                is_local,
            })
        }
        ApiProtocol::Gemini => {
            let clean_model = validate_model_id(model, false)?;
            let gemini_model = clean_model
                .strip_prefix("models/")
                .unwrap_or(&clean_model)
                .to_owned();
            let url = if lower.ends_with(":generatecontent") {
                trimmed.to_owned()
            } else if lower.ends_with("/models") {
                format!("{trimmed}/{gemini_model}:generateContent")
            } else {
                format!("{trimmed}/models/{gemini_model}:generateContent")
            };
            Ok(ResolvedEndpoint {
                url,
                model: gemini_model,
                protocol,
                is_local,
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

fn push_uri_or_url(uri: &str, out: &mut ExtractedParts) {
    let trimmed = uri
        .trim()
        .trim_matches(|c| matches!(c, '<' | '>' | '"' | '\'' | '`'));
    if let Some(part) = parse_data_uri(trimmed) {
        out.images.push(part);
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
        out.images.push(inline);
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
            out.images.push(GeneratedImagePart {
                mime_type: mime.to_owned(),
                data_base64: cleaned,
            });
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
                out.images.push(img);
            } else if !data.trim().is_empty() {
                let cleaned: String = data.chars().filter(|c| !c.is_whitespace()).collect();
                let mime = part
                    .get("mime_type")
                    .or_else(|| part.get("mimeType"))
                    .and_then(Value::as_str)
                    .filter(|m| m.starts_with("image/"))
                    .unwrap_or_else(|| sniff_base64_mime(&cleaned));
                out.images.push(GeneratedImagePart {
                    mime_type: mime.to_owned(),
                    data_base64: cleaned,
                });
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
            out.images.push(img);
            found_any = true;
        }
        rest = &tail[end..];
    }
    // 2. Markdown image links: ![alt](https://...) or ![alt](http://127.0.0.1...)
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
        let before_count = out.images.len() + out.remote_urls.len();
        push_uri_or_url(candidate, out);
        if out.images.len() + out.remote_urls.len() > before_count {
            found_any = true;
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

fn extract_openai_images_parts(body: &Value) -> ExtractedParts {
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
    if out.images.is_empty() && out.remote_urls.is_empty() {
        if body.get("choices").is_some() {
            return extract_openai_parts(body);
        }
        if body.get("candidates").is_some() {
            return extract_gemini_parts(body);
        }
    }
    out
}

fn extract_openai_parts(body: &Value) -> ExtractedParts {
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
    if out.images.is_empty() && out.remote_urls.is_empty() && body.get("data").is_some() {
        return extract_openai_images_parts(body);
    }
    out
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

#[derive(Clone, Copy)]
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
        if has_references {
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

async fn send_ai_request(
    client: &reqwest::Client,
    endpoint: &ResolvedEndpoint,
    api_key: &str,
    payload: &Value,
) -> Result<(reqwest::StatusCode, Value), String> {
    let mut req = client.post(&endpoint.url);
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
            error.without_url()
        )
    })?;
    let status = response.status();
    if response
        .content_length()
        .is_some_and(|len| len > MAX_RESPONSE_BYTES)
    {
        return Err("AI response exceeds maximum size".into());
    }
    let bytes = response.bytes().await.map_err(|_| {
        locale::text([
            "Could not read the AI response",
            "无法读取 AI 接口返回内容",
            "AI の応答を読み込めませんでした",
            "No se pudo leer la respuesta de la IA",
            "Impossible de lire la réponse de l’IA",
        ])
    })?;
    if bytes.len() as u64 > MAX_RESPONSE_BYTES {
        return Err("AI response exceeds maximum size".into());
    }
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
) -> Result<(reqwest::StatusCode, Value), String> {
    let mut req = client
        .post(&endpoint.url)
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
            error.without_url()
        )
    })?;
    let status = response.status();
    if response
        .content_length()
        .is_some_and(|len| len > MAX_RESPONSE_BYTES)
    {
        return Err("AI response exceeds maximum size".into());
    }
    let bytes = response.bytes().await.map_err(|_| {
        locale::text([
            "Could not read the AI response",
            "无法读取 AI 接口返回内容",
            "AI の応答を読み込めませんでした",
            "No se pudo leer la respuesta de la IA",
            "Impossible de lire la réponse de l’IA",
        ])
    })?;
    if bytes.len() as u64 > MAX_RESPONSE_BYTES {
        return Err("AI response exceeds maximum size".into());
    }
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
) -> Result<GeneratedImagePart, String> {
    if !is_allowed_http_url(url) || url.len() > 8192 || url.chars().any(char::is_control) {
        return Err("Unsupported image URL".into());
    }
    let response = client
        .get(url)
        .timeout(Duration::from_secs(45))
        .send()
        .await
        .map_err(|e| format!("Image URL fetch failed: {}", e.without_url()))?;
    if !response.status().is_success() {
        return Err(format!("Image URL HTTP {}", response.status().as_u16()));
    }
    if response
        .content_length()
        .is_some_and(|len| len > MAX_IMAGE_BYTES)
    {
        return Err("Remote image exceeds 32 MB".into());
    }
    let header_mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .map(str::trim)
        .filter(|m| m.starts_with("image/"))
        .map(str::to_owned);
    let bytes = response
        .bytes()
        .await
        .map_err(|_| "Could not read remote image bytes".to_owned())?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err("Remote image size invalid".into());
    }
    let mime_type = sniff_image_mime(&bytes)
        .map(str::to_owned)
        .or(header_mime)
        .ok_or_else(|| "Remote URL did not return an image".to_owned())?;
    Ok(GeneratedImagePart {
        mime_type,
        data_base64: BASE64.encode(&bytes),
    })
}

fn summarize_no_image_body(body: &Value, text: &str) -> String {
    let clean_text: String = text
        .chars()
        .filter(|c| !c.is_control() || *c == ' ')
        .take(180)
        .collect();
    if !clean_text.trim().is_empty() {
        return format!(" ({})", clean_text.trim());
    }
    let mut hints = Vec::new();
    if let Some(obj) = body.as_object() {
        let top_keys: Vec<&str> = obj.keys().take(8).map(String::as_str).collect();
        if !top_keys.is_empty() {
            hints.push(format!("keys=[{}]", top_keys.join(",")));
        }
    }
    if let Some(msg) = body
        .pointer("/choices/0/message")
        .and_then(Value::as_object)
    {
        let msg_keys: Vec<&str> = msg.keys().take(8).map(String::as_str).collect();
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
        hints.push(format!("finish={reason}"));
    }
    if hints.is_empty() {
        String::new()
    } else {
        format!(" [{}]", hints.join("; "))
    }
}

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
    execute_ai_image_request(
        base_url,
        api_key,
        model,
        prompt,
        reference_images,
        output_layers,
        aspect_ratio,
        protocol,
    )
    .await
}

async fn execute_ai_image_request(
    base_url: String,
    api_key: String,
    model: String,
    prompt: String,
    reference_images: Vec<ReferenceImageInput>,
    output_layers: bool,
    aspect_ratio: Option<String>,
    protocol: Option<String>,
) -> Result<AiImageResponse, String> {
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
    let allow_local_redirect = endpoint.is_local;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= 5 {
                return attempt.stop();
            }
            let next = attempt.url().as_str();
            let allowed =
                next.starts_with("https://") || (allow_local_redirect && is_local_http_url(next));
            if allowed {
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
    let (mut status, mut body) =
        send_ai_request(&client, &active_endpoint, &api_key, &payload).await?;

    // Older Gemini image models reject `outputLayers`; fall back cleanly once when HTTP 400 occurs.
    if used_native_layers && status.as_u16() == 400 {
        used_native_layers = false;
        let fallback = build_gemini_payload(&prompt, &reference_images, &aspect, false);
        let retry = send_ai_request(&client, &active_endpoint, &api_key, &fallback).await?;
        status = retry.0;
        body = retry.1;
    }

    // For OpenAI Images (/generations and /edits), adapt seamlessly across gateways that require
    // `response_format: "url"`, OpenAI gpt-image-* JSON schemas, and classic multipart endpoints.
    if active_endpoint.protocol == ApiProtocol::OpenAiImages {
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
            images_opts = next_opts;
            let retry = if images_opts.images_format == ImagesFieldFormat::Multipart {
                let (ct, raw) = build_openai_images_multipart(
                    &active_endpoint.model,
                    &prompt,
                    &reference_images,
                    &aspect,
                    images_opts,
                )?;
                send_raw_multipart_request(&client, &active_endpoint, &api_key, &ct, raw).await?
            } else {
                let alt = build_openai_images_payload(
                    &active_endpoint.model,
                    &prompt,
                    &reference_images,
                    &aspect,
                    images_opts,
                );
                send_ai_request(&client, &active_endpoint, &api_key, &alt).await?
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
        let safe_message: String = message
            .chars()
            .filter(|c| !c.is_control())
            .take(300)
            .collect();
        return Err(format!("HTTP {}: {safe_message}", status.as_u16()));
    }

    let mut extracted = match active_endpoint.protocol {
        ApiProtocol::Gemini => extract_gemini_parts(&body),
        ApiProtocol::OpenAiChat => extract_openai_parts(&body),
        ApiProtocol::OpenAiImages => extract_openai_images_parts(&body),
    };

    let mut fetch_errors = Vec::new();
    for url in extracted.remote_urls.into_iter().take(6) {
        if extracted.images.len() >= 6 {
            break;
        }
        match fetch_remote_image_part(&client, &url).await {
            Ok(part) => extracted.images.push(part),
            Err(err) => fetch_errors.push(err),
        }
    }

    let text = extracted.texts.join("\n");
    if extracted.images.is_empty() {
        let detail = if !fetch_errors.is_empty() {
            format!(" ({})", fetch_errors[0])
        } else {
            summarize_no_image_body(&body, &text)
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

fn decode_generated_files(
    files: Vec<GeneratedFileInput>,
) -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut decoded = Vec::with_capacity(files.len());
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

pub fn build_leaf2d_zip_bytes(
    root_folder: &str,
    files: &[(String, Vec<u8>)],
) -> Result<Vec<u8>, String> {
    if files.is_empty() || files.len() > 256 {
        return Err(locale::text([
            "Invalid number of model files for export",
            "待导出的模型文件数量无效",
            "エクスポートするモデルファイル数が無効です",
            "Número de archivos de modelo no válido para exportar",
            "Nombre de fichiers de modèle invalide pour l’exportation",
        ])
        .into());
    }
    let slug = sanitize_zip_slug(root_folder);
    let mut seen = BTreeSet::new();
    let mut total: u64 = 0;
    let mut cursor = Cursor::new(Vec::<u8>::new());
    {
        let mut writer = ZipWriter::new(&mut cursor);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (resource, bytes) in files {
            validate_leaf2d_resource_path(resource)?;
            if !seen.insert(resource.to_lowercase()) {
                return Err(locale::text([
                    "Duplicate file path in model export",
                    "导出模型包含重复路径",
                    "エクスポートするモデルに重複したパスがあります",
                    "Ruta de archivo duplicada en la exportación del modelo",
                    "Chemin de fichier en double lors de l’exportation du modèle",
                ])
                .into());
            }
            let size = bytes.len() as u64;
            if size > 64 * 1024 * 1024 || total.saturating_add(size) > 256 * 1024 * 1024 {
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
        let decoded = decode_generated_files(files)?;
        let slug = sanitize_zip_slug(&name);
        let zip_bytes = build_leaf2d_zip_bytes(&slug, &decoded)?;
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
        staging.write_all(&zip_bytes).map_err(|_| {
            locale::text([
                "Could not write export file",
                "无法写入导出文件",
                "エクスポートファイルに書き込めません",
                "No se pudo escribir el archivo de exportación",
                "Impossible d’écrire le fichier d’exportation",
            ])
        })?;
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
        let mime_type = match ext.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            _ => continue,
        }
        .to_owned();
        let meta = fs::metadata(&path).map_err(|_| {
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
        let bytes = fs::read(&path).map_err(|_| {
            locale::text([
                "Could not read the selected image",
                "无法读取所选图片",
                "選択した画像を読み込めません",
                "No se pudo leer la imagen seleccionada",
                "Impossible de lire l’image sélectionnée",
            ])
        })?;
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("layer.png")
            .to_owned();
        results.push(PickedImageFile {
            name,
            mime_type,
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
        let diag = summarize_no_image_body(&no_img, "");
        assert!(diag.contains("message=["));
        assert!(diag.contains("finish=stop"));
        assert_eq!(
            summarize_no_image_body(&no_img, "Model refused"),
            " (Model refused)"
        );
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
        let b64_gen = execute_ai_image_request(
            format!("http://{addr}/v1"),
            String::new(),
            String::new(),
            "cute anime girl".into(),
            vec![],
            false,
            Some("3:4".into()),
            Some("auto".into()),
        )
        .await
        .unwrap();
        assert_eq!(b64_gen.images.len(), 1);
        assert_eq!(b64_gen.images[0].data_base64, png_b64);

        let b64_edit = execute_ai_image_request(
            format!("http://{addr}/v1"),
            String::new(),
            String::new(),
            "isolate front bangs".into(),
            vec![ReferenceImageInput {
                mime_type: "image/png".into(),
                data_base64: png_b64.clone(),
            }],
            false,
            Some("3:4".into()),
            Some("auto".into()),
        )
        .await
        .unwrap();
        assert_eq!(b64_edit.images.len(), 1);
        assert_eq!(b64_gateway_calls.load(Ordering::SeqCst), 2);

        // Strict gateway rejects missing response_format with HTTP 400 (`response_format` must be `url`),
        // automatically retries with `response_format: "url"`, fetches the returned image URL, and returns PNG bytes.
        let url_gen = execute_ai_image_request(
            format!("http://{addr}/url-gateway/v1"),
            "sk-test".into(),
            "gemini-nano-banana-3".into(),
            "cute anime girl".into(),
            vec![],
            false,
            Some("3:4".into()),
            Some("auto".into()),
        )
        .await
        .unwrap();
        assert_eq!(url_gen.images.len(), 1);
        assert_eq!(url_gen.images[0].mime_type, "image/png");
        assert_eq!(url_gen.images[0].data_base64, png_b64);

        let url_edit = execute_ai_image_request(
            format!("http://{addr}/url-gateway/v1"),
            "sk-test".into(),
            "gemini-nano-banana-3".into(),
            "isolate front bangs".into(),
            vec![ReferenceImageInput {
                mime_type: "image/png".into(),
                data_base64: png_b64.clone(),
            }],
            false,
            Some("3:4".into()),
            Some("auto".into()),
        )
        .await
        .unwrap();
        assert_eq!(url_edit.images.len(), 1);
        assert_eq!(url_edit.images[0].data_base64, png_b64);
        assert_eq!(url_gateway_calls.load(Ordering::SeqCst), 4); // 2 initial + 2 auto-retries with response_format=url

        server.abort();
    }
}
