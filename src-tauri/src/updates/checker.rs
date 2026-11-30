//! GitHub release discovery, semver channel selection, and asset/manifest validation.

use semver::Version;
use serde::Deserialize;
use std::collections::HashMap;
use std::time::Duration;

pub const REPO_PATH: &str = "pisceskkk/floating-todo";
pub const RELEASES_URL: &str = "https://github.com/pisceskkk/floating-todo/releases";
pub const RELEASES_ATOM_URL: &str = "https://github.com/pisceskkk/floating-todo/releases.atom";
pub const RELEASES_LATEST_URL: &str = "https://github.com/pisceskkk/floating-todo/releases/latest";
pub const RELEASE_DOWNLOAD_PREFIX: &str =
    "https://github.com/pisceskkk/floating-todo/releases/download/";
pub const MANIFEST_FILENAME: &str = "update-manifest.json";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Release {
    pub tag_name: String,
    pub draft: bool,
    pub prerelease: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedAsset {
    pub name: String,
    pub download_url: String,
    pub sha256: Option<String>,
    pub size: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct UpdateManifest {
    #[serde(default)]
    platforms: HashMap<String, ManifestPlatform>,
}

#[derive(Debug, Deserialize)]
struct ManifestPlatform {
    url: String,
    sha256: Option<String>,
    size: Option<u64>,
    name: Option<String>,
}

pub fn current_platform_key() -> Option<&'static str> {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Some("darwin-aarch64")
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        Some("darwin-x86_64")
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        Some("windows-x86_64")
    }
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        Some("windows-aarch64")
    }
    #[cfg(not(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "aarch64"),
    )))]
    {
        None
    }
}

pub fn is_safe_asset_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains("..")
        && !name.contains('/')
        && !name.contains('\\')
        && !name.bytes().any(|b| b < 0x20 || b == 0x7f)
}

pub fn is_valid_download_url(raw: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(raw) else {
        return false;
    };
    let expected_prefix = format!("/{REPO_PATH}/releases/download/");
    if parsed.scheme() != "https"
        || parsed.host_str() != Some("github.com")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
        || !parsed.path().starts_with(&expected_prefix)
    {
        return false;
    }
    let decoded_path = percent_decode(parsed.path());
    if decoded_path.contains("..") || decoded_path.contains('\\') {
        return false;
    }
    let tail = &decoded_path[expected_prefix.len()..];
    let mut parts = tail.split('/');
    let Some(tag) = parts.next() else {
        return false;
    };
    let Some(file) = parts.next() else {
        return false;
    };
    parts.next().is_none() && !tag.is_empty() && is_safe_asset_name(file)
}

pub fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn extract_tag_from_release_url(url: &str) -> Option<String> {
    let marker = "/releases/tag/";
    let idx = url.find(marker)?;
    let tail = &url[idx + marker.len()..];
    let raw = tail.split(['?', '#', '/']).next()?.trim();
    if raw.is_empty() {
        return None;
    }
    Some(percent_decode(raw))
}

pub fn parse_atom_releases(xml: &str) -> Result<Vec<Release>, String> {
    let doc = roxmltree::Document::parse(xml)
        .map_err(|_| "GitHub 返回了无法识别的更新信息".to_string())?;
    let mut releases = Vec::new();
    for entry in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "entry")
    {
        let mut tag = None;
        for child in entry.children().filter(|n| n.is_element()) {
            if child.tag_name().name() == "link" {
                if let Some(href) = child.attribute("href") {
                    if let Some(t) = extract_tag_from_release_url(href) {
                        tag = Some(t);
                        break;
                    }
                }
            }
        }
        if tag.is_none() {
            if let Some(id_text) = entry
                .children()
                .find(|n| n.is_element() && n.tag_name().name() == "id")
                .and_then(|n| n.text())
            {
                if let Some(last) = id_text.rsplit('/').next() {
                    let trimmed = last.trim();
                    if !trimmed.is_empty() {
                        tag = Some(trimmed.to_string());
                    }
                }
            }
        }
        if let Some(tag_name) = tag {
            let prerelease = Version::parse(tag_name.strip_prefix('v').unwrap_or(&tag_name))
                .map(|v| !v.pre.is_empty())
                .unwrap_or(false);
            releases.push(Release {
                tag_name,
                draft: false,
                prerelease,
            });
        }
    }
    Ok(releases)
}

pub fn select_release<'a>(
    current: &Version,
    releases: &'a [Release],
) -> Option<(Version, &'a Release)> {
    releases
        .iter()
        .filter(|r| !r.draft)
        .filter_map(|r| {
            let version =
                Version::parse(r.tag_name.strip_prefix('v').unwrap_or(&r.tag_name)).ok()?;
            if current.pre.is_empty() && (r.prerelease || !version.pre.is_empty()) {
                return None;
            }
            (version.cmp_precedence(current).is_gt()).then_some((version, r))
        })
        .max_by(|(a, _), (b, _)| a.cmp_precedence(b))
}

pub fn resolve_manifest_asset(manifest_bytes: &[u8], platform_key: &str) -> Option<ResolvedAsset> {
    let manifest: UpdateManifest = serde_json::from_slice(manifest_bytes).ok()?;
    let entry = manifest.platforms.get(platform_key)?;
    if !is_valid_download_url(&entry.url) {
        return None;
    }
    let name = entry
        .name
        .clone()
        .or_else(|| entry.url.rsplit('/').next().map(percent_decode))
        .filter(|s| is_safe_asset_name(s))?;
    let sha256 = entry
        .sha256
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()));
    Some(ResolvedAsset {
        name,
        download_url: entry.url.clone(),
        sha256,
        size: entry.size,
    })
}

fn asset_matches_platform(filename: &str, platform_key: &str) -> bool {
    let lower = filename.to_ascii_lowercase();
    match platform_key {
        "darwin-aarch64" => lower.ends_with("_aarch64.dmg") || lower.ends_with("_arm64.dmg"),
        "darwin-x86_64" => lower.ends_with("_x64.dmg") || lower.ends_with("_x86_64.dmg"),
        "windows-x86_64" => lower.ends_with("_x64-setup.exe"),
        "windows-aarch64" => lower.ends_with("_arm64-setup.exe"),
        _ => false,
    }
}

pub fn parse_expanded_assets_html(
    html: &str,
    tag: &str,
    platform_key: &str,
) -> Option<ResolvedAsset> {
    let prefix = format!("/{REPO_PATH}/releases/download/{tag}/");
    let mut cursor = html;
    while let Some(idx) = cursor.find(&prefix) {
        let rest = &cursor[idx + prefix.len()..];
        let end = rest
            .find(['"', '\'', '<', '>', ' ', '\n', '\r', '?', '#'])
            .unwrap_or(rest.len());
        let raw_name = &rest[..end];
        if !raw_name.is_empty() && !raw_name.contains('/') {
            let decoded_name = percent_decode(raw_name);
            if is_safe_asset_name(&decoded_name)
                && asset_matches_platform(&decoded_name, platform_key)
            {
                let download_url = format!("{RELEASE_DOWNLOAD_PREFIX}{tag}/{raw_name}");
                if is_valid_download_url(&download_url) {
                    return Some(ResolvedAsset {
                        name: decoded_name,
                        download_url,
                        sha256: None,
                        size: None,
                    });
                }
            }
        }
        cursor = &rest[end..];
    }
    None
}

pub fn build_http_client(current: &Version, timeout: Duration) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(format!("floating-todo/{current}"))
        .timeout(timeout)
        .build()
        .map_err(|_| "无法创建更新检查连接".to_string())
}

pub async fn fetch_releases_via_latest_redirect(
    client: &reqwest::Client,
) -> Result<Vec<Release>, String> {
    let response = client
        .get(RELEASES_LATEST_URL)
        .send()
        .await
        .map_err(|_| "无法连接 GitHub，请检查网络后重试".to_string())?;
    let status = response.status();
    if !status.is_success() {
        return Err(match status.as_u16() {
            403 | 429 => "GitHub 请求受限，请稍后重试".to_string(),
            404 => "无法访问更新仓库，请确认仓库已公开".to_string(),
            _ => format!("更新检查失败（HTTP {status}）"),
        });
    }
    let final_url = response.url().as_str();
    let Some(tag_name) = extract_tag_from_release_url(final_url) else {
        return Ok(Vec::new());
    };
    let prerelease = Version::parse(tag_name.strip_prefix('v').unwrap_or(&tag_name))
        .map(|v| !v.pre.is_empty())
        .unwrap_or(false);
    Ok(vec![Release {
        tag_name,
        draft: false,
        prerelease,
    }])
}

pub async fn resolve_asset_for_tag(
    client: &reqwest::Client,
    tag: &str,
    platform_key: &str,
) -> Option<ResolvedAsset> {
    let manifest_url = format!("{RELEASE_DOWNLOAD_PREFIX}{tag}/{MANIFEST_FILENAME}");
    if let Ok(resp) = client.get(&manifest_url).send().await {
        if resp.status().is_success() {
            if let Ok(bytes) = resp.bytes().await {
                if let Some(asset) = resolve_manifest_asset(&bytes, platform_key) {
                    return Some(asset);
                }
            }
        }
    }

    let expanded_url = format!("{RELEASES_URL}/expanded_assets/{tag}");
    if let Ok(resp) = client
        .get(&expanded_url)
        .header("Accept", "text/html")
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(html) = resp.text().await {
                if let Some(asset) = parse_expanded_assets_html(&html, tag, platform_key) {
                    return Some(asset);
                }
            }
        }
    }

    None
}
