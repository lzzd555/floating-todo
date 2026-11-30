//! WebDAV remote sync client with pooled HTTPS transport and strict path/origin validation.

use reqwest::{header, Client, Method};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::OnceLock;
use std::time::Duration;
use tauri::AppHandle;

use crate::credential_store::{self, GetError, SERVICE_WEBDAV};

const MAX_BYTES: usize = 32 * 1024 * 1024;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DavConfig {
    url: String,
    username: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DavResponse {
    status: u16,
    body: String,
    etag: Option<String>,
    entries: Vec<DavEntry>,
}

#[derive(Serialize)]
pub struct DavEntry {
    path: String,
    collection: bool,
}

fn shared_client() -> Result<&'static Client, String> {
    static CLIENT: OnceLock<Result<Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            Client::builder()
                .timeout(Duration::from_secs(30))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|_| "无法创建网络客户端".to_string())
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn is_safe_relative_dav_path(path: &str) -> bool {
    !path.starts_with('/')
        && !path.contains("..")
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_/.".contains(&b))
}

fn base_url(config: &DavConfig) -> Result<reqwest::Url, String> {
    let mut url = reqwest::Url::parse(&config.url).map_err(|_| "WebDAV 地址无效")?;
    if url.scheme() != "https"
        && !(url.scheme() == "http"
            && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")))
    {
        return Err("请使用 HTTPS WebDAV 地址".into());
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("地址不能包含密码、查询参数或片段".into());
    }
    if !url.path().ends_with('/') {
        url.set_path(&format!("{}/", url.path()));
    }
    Ok(url)
}

fn credential_key(config: &DavConfig) -> Result<String, String> {
    let base = base_url(config)?;
    Ok(format!(
        "{:x}",
        Sha256::digest(format!("{}\n{}", base, config.username).as_bytes())
    ))
}

#[tauri::command]
pub async fn sync_set_password(
    app: AppHandle,
    config: DavConfig,
    password: String,
) -> Result<(), String> {
    let key = credential_key(&config)?;
    tokio::task::spawn_blocking(move || {
        credential_store::set_password(&app, SERVICE_WEBDAV, &key, &password)
            .map_err(|e| format!("无法保存 WebDAV 密码：{e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn list_entries(
    body: &str,
    base: &reqwest::Url,
    requested: &reqwest::Url,
) -> Result<Vec<DavEntry>, String> {
    let doc = roxmltree::Document::parse(body).map_err(|_| "WebDAV 目录响应不是有效 XML")?;
    let requested_trimmed = requested.path().trim_end_matches('/');
    let mut entries = Vec::new();
    for response in doc
        .descendants()
        .filter(|n| n.has_tag_name(("DAV:", "response")))
    {
        let Some(href) = response
            .children()
            .find(|n| n.has_tag_name(("DAV:", "href")))
            .and_then(|n| n.text())
        else {
            continue;
        };
        let url = requested.join(href).map_err(|_| "WebDAV 返回了无效路径")?;
        if url.origin() != base.origin()
            || !url.path().starts_with(base.path())
            || url.path().trim_end_matches('/') == requested_trimmed
        {
            continue;
        }
        let collection = response
            .descendants()
            .any(|n| n.has_tag_name(("DAV:", "collection")));
        let path = url.path()[base.path().len()..].to_string();
        // Protocol paths are ASCII UUIDs; reject unexpected names rather than follow arbitrary URLs.
        if is_safe_relative_dav_path(&path) {
            entries.push(DavEntry { path, collection });
        }
    }
    Ok(entries)
}

#[tauri::command]
pub async fn dav_request(
    app: AppHandle,
    config: DavConfig,
    path: String,
    method: String,
    body: Option<String>,
    etag: Option<String>,
) -> Result<DavResponse, String> {
    let key = credential_key(&config)?;
    let password = tokio::task::spawn_blocking(move || {
        credential_store::get_password(&app, SERVICE_WEBDAV, &key)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|err| match err {
        GetError::NoEntry => "无法读取 WebDAV 密码，请重新保存连接设置".to_string(),
        GetError::Other(msg) => format!("读取 WebDAV 密码失败：{msg}"),
    })?;
    request_with_password(config, path, method, body, etag, password).await
}

async fn request_with_password(
    config: DavConfig,
    path: String,
    method: String,
    body: Option<String>,
    etag: Option<String>,
    password: String,
) -> Result<DavResponse, String> {
    let base = base_url(&config)?;
    if !is_safe_relative_dav_path(&path) {
        return Err("同步路径无效".into());
    }
    if !["GET", "PUT", "PROPFIND", "MKCOL"].contains(&method.as_str()) {
        return Err("不支持的 WebDAV 操作".into());
    }
    if body.as_ref().is_some_and(|b| b.len() > MAX_BYTES) {
        return Err("同步文件过大".into());
    }
    let url = base.join(&path).map_err(|_| "同步路径无效")?;
    let client = shared_client()?;
    let mut request = client
        .request(
            Method::from_bytes(method.as_bytes()).map_err(|_| "请求方式无效")?,
            url.clone(),
        )
        .basic_auth(config.username, Some(password));
    if method == "PROPFIND" {
        request = request
            .header("Depth", "1")
            .header(header::CONTENT_TYPE, "application/xml")
            .body("<?xml version=\"1.0\"?><d:propfind xmlns:d=\"DAV:\"><d:prop><d:resourcetype/><d:getetag/></d:prop></d:propfind>");
    } else if let Some(body) = body {
        request = request
            .header(header::CONTENT_TYPE, "application/json")
            .body(body);
    }
    if method == "PUT" {
        request = if let Some(etag) = etag {
            request.header(header::IF_MATCH, etag)
        } else {
            request.header(header::IF_NONE_MATCH, "*")
        };
    }
    let mut response = request
        .send()
        .await
        .map_err(|_| "WebDAV 连接失败或超时，请检查地址与网络")?;
    let status = response.status().as_u16();
    if status == 401 || status == 403 {
        return Err("WebDAV 身份验证失败或无访问权限".into());
    }
    if (300..400).contains(&status) {
        return Err("WebDAV 地址发生重定向，请填写最终 HTTPS 地址".into());
    }
    let etag = response
        .headers()
        .get(header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "读取 WebDAV 响应失败")?
    {
        if bytes.len() + chunk.len() > MAX_BYTES {
            return Err("WebDAV 响应过大".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let body = String::from_utf8(bytes).map_err(|_| "WebDAV 返回了非 UTF-8 内容")?;
    let entries = if method == "PROPFIND" && status == 207 {
        list_entries(&body, &base, &url)?
    } else {
        Vec::new()
    };
    Ok(DavResponse {
        status,
        body,
        etag,
        entries,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dav_paths_stay_within_configured_root_and_skip_self_without_trailing_slash() {
        let base = reqwest::Url::parse("https://example.com/dav/").unwrap();
        let requested = base.join("floating-todo/").unwrap();
        let body = r#"<d:multistatus xmlns:d="DAV:">
          <d:response><d:href>/dav/floating-todo/</d:href></d:response>
          <d:response><d:href>/dav/floating-todo</d:href></d:response>
          <d:response><d:href>/dav/floating-todo/device/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
          <d:response><d:href>https://evil.example/file</d:href></d:response>
        </d:multistatus>"#;
        let entries = list_entries(body, &base, &requested).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "floating-todo/device/");
        assert!(entries[0].collection);
    }

    #[test]
    fn dav_requires_secure_urls_and_rejects_embedded_credentials() {
        for url in [
            "http://example.com/dav/",
            "https://user:secret@example.com/",
            "https://example.com/?password=secret",
        ] {
            assert!(base_url(&DavConfig {
                url: url.into(),
                username: "u".into()
            })
            .is_err());
        }
        assert!(base_url(&DavConfig {
            url: "https://example.com/dav".into(),
            username: "u".into()
        })
        .unwrap()
        .as_str()
        .ends_with("/dav/"));
    }

    #[test]
    fn dav_put_sends_conditional_header_and_reads_response() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut buffer = [0; 1024];
            loop {
                let n = stream.read(&mut buffer).unwrap();
                if n == 0 {
                    break;
                }
                bytes.extend_from_slice(&buffer[..n]);
                if bytes.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let request = String::from_utf8(bytes).unwrap().to_lowercase();
            assert!(request.starts_with("put /dav/batch.json http/1.1"));
            assert!(request.contains("if-none-match: *"));
            assert!(request.contains("authorization: basic "));
            stream
                .write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 2\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n{}")
                .unwrap();
        });
        let result = tauri::async_runtime::block_on(request_with_password(
            DavConfig {
                url: format!("http://{address}/dav/"),
                username: "u".into(),
            },
            "batch.json".into(),
            "PUT".into(),
            Some("{}".into()),
            None,
            "test".into(),
        ))
        .unwrap();
        assert_eq!(result.status, 201);
        assert_eq!(result.body, "{}");
        assert_eq!(result.etag.as_deref(), Some("\"v1\""));
        server.join().unwrap();
    }
}
