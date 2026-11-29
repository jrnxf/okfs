//! The file itself, with ranges and revalidation.

use std::fs::Metadata;
use std::io::SeekFrom;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::http::header::{self, HeaderMap, HeaderValue};
use axum::http::{Response, StatusCode};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

use crate::paths::{self, Resolved};

/// Sent with every type a browser may run script from. With it, a served page gets
/// an origin of its own and can never act as the app, in a frame or opened directly.
pub const SANDBOX: &str = "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms";

const READ_BUFFER: usize = 64 * 1024;

/// The query parameter of a framed page's address that holds its token (`ui/src/state.ts`). Only the preview's
/// frame sends it, so an HTML page asked for with it gets the stand-in storage, and one asked for without it, to
/// download, edit or show as code, comes as it is on disk.
pub const STATE_PARAM: &str = "okfs-state";

/// The script put at the top of a framed HTML page, before the page's own: a `localStorage` the preview keeps for
/// the page. See `stand_in.js`.
const STAND_IN: &str = include_str!("stand_in.js");

/// The largest page that gets the stand-in, which is read whole to put it in. A larger one comes as it is.
const LONGEST_STAND_IN_PAGE: u64 = 16 * 1024 * 1024;

/// True when a request's query carries a framed page's token.
pub fn framed(query: Option<&str>) -> bool {
    query.is_some_and(|query| query.split('&').any(|pair| pair.split('=').next() == Some(STATE_PARAM)))
}

/// Where the stand-in goes in a page: after a byte order mark, blank space, comments and the doctype, so the page
/// keeps its standards mode, and before anything else. A script before `<html>` and `<head>` is put in the head.
fn stand_in_at(page: &[u8]) -> usize {
    let mut at = if page.starts_with(b"\xEF\xBB\xBF") { 3 } else { 0 };
    loop {
        while page.get(at).is_some_and(u8::is_ascii_whitespace) {
            at += 1;
        }
        let rest = &page[at..];
        if rest.starts_with(b"<!--") {
            match rest.windows(3).position(|end| end == b"-->") {
                Some(end) => {
                    at += end + 3;
                    continue;
                }
                None => return at,
            }
        }
        if rest.len() >= 9 && rest[..9].eq_ignore_ascii_case(b"<!doctype") {
            return rest
                .iter()
                .position(|&byte| byte == b'>')
                .map_or(page.len(), |end| at + end + 1);
        }
        return at;
    }
}

/// The page with the stand-in put in, or `None` for a page in UTF-16, where ASCII text would break it.
fn with_stand_in(page: &[u8]) -> Option<Vec<u8>> {
    if page.starts_with(b"\xFF\xFE") || page.starts_with(b"\xFE\xFF") {
        return None;
    }
    let at = stand_in_at(page);
    let mut out = Vec::with_capacity(page.len() + STAND_IN.len() + 20);
    out.extend_from_slice(&page[..at]);
    out.extend_from_slice(b"<script>");
    out.extend_from_slice(STAND_IN.as_bytes());
    out.extend_from_slice(b"</script>");
    out.extend_from_slice(&page[at..]);
    Some(out)
}

/// The type sent for a file name, and whether a browser could run script from it.
pub fn content_type(name: &str) -> (String, bool) {
    let guess = mime_guess::from_path(name).first_or_octet_stream();
    let (top, sub) = (guess.type_().as_str(), guess.subtype().as_str());
    let active = matches!(sub, "html" | "xhtml+xml" | "svg+xml" | "xml") || guess.suffix().is_some_and(|s| s == "xml");
    // Source and notes open as text in the browser instead of downloading.
    let readable = matches!(
        paths::extension(name).as_str(),
        "toml" | "yaml" | "yml" | "sh" | "log" | "lock"
    );
    let plain = (top == "text" && !matches!(sub, "html" | "css" | "javascript" | "xml" | "csv" | "plain" | "vtt"))
        || (readable && !active);
    let mime = if plain {
        "text/plain".to_owned()
    } else {
        guess.essence_str().to_owned()
    };
    let text = mime.starts_with("text/") || matches!(mime.as_str(), "application/json" | "application/javascript");
    (if text { format!("{mime}; charset=utf-8") } else { mime }, active)
}

/// One byte range, both ends included.
#[derive(Debug, PartialEq)]
enum Range {
    /// No usable range was asked for: send everything.
    Whole,
    Part(u64, u64),
    /// The range starts past the end.
    Unsatisfiable,
}

fn parse_range(value: &str, len: u64) -> Range {
    let Some(spec) = value.trim().strip_prefix("bytes=") else {
        return Range::Whole;
    };
    // Several ranges in one request are answered with the whole file, which is allowed.
    let Some((first, last)) = spec.split_once('-').filter(|_| !spec.contains(',')) else {
        return Range::Whole;
    };
    let (first, last) = (first.trim(), last.trim());
    if first.is_empty() {
        return match last.parse::<u64>() {
            Ok(0) => Range::Unsatisfiable,
            Ok(_) if len == 0 => Range::Unsatisfiable,
            Ok(suffix) => Range::Part(len.saturating_sub(suffix), len - 1),
            Err(_) => Range::Whole,
        };
    }
    let Ok(first) = first.parse::<u64>() else {
        return Range::Whole;
    };
    if first >= len {
        return Range::Unsatisfiable;
    }
    match last.parse::<u64>() {
        Ok(last) if last < first => Range::Whole,
        Ok(last) => Range::Part(first, last.min(len - 1)),
        Err(_) if last.is_empty() => Range::Part(first, len - 1),
        Err(_) => Range::Whole,
    }
}

fn header_str(headers: &HeaderMap, name: header::HeaderName) -> Option<&str> {
    headers.get(name)?.to_str().ok()
}

fn etag_matches(list: &str, etag: &str) -> bool {
    list.split(',').any(|tag| tag.trim() == "*" || same_etag(tag, etag))
}

/// The content codings a proxy that compresses okfs's answers adds to their tags: Caddy's
/// `encode` and Apache's `mod_deflate` send `"tag"` as `"tag-zstd"` or `"tag-gzip"`, and take
/// only some of them off the tags a request sends back.
const CODINGS: [&str; 4] = ["-gzip", "-zstd", "-br", "-deflate"];

/// A tag as okfs sent it: without `W/`, and without a coding a proxy added to it. okfs's own
/// tags are two hex numbers, so a coding's name never ends one.
fn plain_etag(tag: &str) -> String {
    let tag = tag.trim().trim_start_matches("W/");
    let Some(inner) = tag.strip_prefix('"').and_then(|rest| rest.strip_suffix('"')) else {
        return tag.to_owned();
    };
    let inner = CODINGS
        .iter()
        .find_map(|coding| inner.strip_suffix(coding))
        .unwrap_or(inner);
    format!("\"{inner}\"")
}

/// The tag a file is sent with, from its time and its size. A write that replaces a file has to
/// name the tag of the file it read.
pub fn etag(meta: &Metadata) -> String {
    let stamp = meta
        .modified()
        .unwrap_or(UNIX_EPOCH)
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    format!("\"{:x}-{:x}\"", stamp.as_nanos(), meta.len())
}

/// True when a tag a request names, `If-Match` style, is the file's: weak and strong are alike,
/// and so is a tag a compressing proxy added its coding to.
pub fn same_etag(asked: &str, etag: &str) -> bool {
    plain_etag(asked) == etag
}

/// Answers a request for a file that has already been resolved inside the served folder. A `framed` HTML page, one
/// the preview shows, gets the stand-in storage, whole and never from a cache, as each frame's address is new.
pub async fn serve(found: Resolved, request: &HeaderMap, framed: bool) -> std::io::Result<Response<Body>> {
    let len = found.meta.len();
    let (mime, active) = content_type(paths::file_name(&found.rel));
    if framed
        && mime.starts_with("text/html")
        && len <= LONGEST_STAND_IN_PAGE
        && let Some(page) = with_stand_in(&tokio::fs::read(&found.abs).await?)
    {
        return Ok(Response::builder()
            .header(header::CONTENT_TYPE, mime)
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::CONTENT_SECURITY_POLICY, SANDBOX)
            .header(header::REFERRER_POLICY, "no-referrer")
            .header(header::CONTENT_LENGTH, HeaderValue::from(page.len()))
            .body(Body::from(page))
            .expect("a valid response"));
    }
    let modified = found.meta.modified().unwrap_or(UNIX_EPOCH);
    let stamp = modified.duration_since(UNIX_EPOCH).unwrap_or_default();
    let etag = etag(&found.meta);
    // HTTP dates carry whole seconds.
    let modified = UNIX_EPOCH + std::time::Duration::from_secs(stamp.as_secs());
    let last_modified = httpdate::fmt_http_date(modified);

    let mut response = Response::builder()
        .header(header::ETAG, &etag)
        .header(header::LAST_MODIFIED, &last_modified)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-cache");
    let since = |name| header_str(request, name).and_then(|date| httpdate::parse_http_date(date).ok());
    let unchanged = match header_str(request, header::IF_NONE_MATCH) {
        Some(tags) => etag_matches(tags, &etag),
        None => since(header::IF_MODIFIED_SINCE).is_some_and(|date: SystemTime| modified <= date),
    };
    if unchanged {
        return Ok(response
            .status(StatusCode::NOT_MODIFIED)
            .body(Body::empty())
            .expect("a valid response"));
    }

    response = response.header(header::CONTENT_TYPE, mime);
    if active {
        // No referrer: a framed page's address carries its state token (`okfs-state`), and the page it links to
        // must not read it from `document.referrer`.
        response = response
            .header(header::CONTENT_SECURITY_POLICY, SANDBOX)
            .header(header::REFERRER_POLICY, "no-referrer");
    }

    // A range only counts while the file is still the one the reader has part of.
    let current = match header_str(request, header::IF_RANGE) {
        Some(validator) if validator.starts_with('"') || validator.starts_with("W/") => validator == etag,
        Some(date) => httpdate::parse_http_date(date).is_ok_and(|date| date == modified),
        None => true,
    };
    let range = match header_str(request, header::RANGE).filter(|_| current) {
        Some(value) => parse_range(value, len),
        None => Range::Whole,
    };
    let (status, first, count) = match range {
        Range::Whole => (StatusCode::OK, 0, len),
        Range::Part(first, last) => {
            response = response.header(header::CONTENT_RANGE, format!("bytes {first}-{last}/{len}"));
            (StatusCode::PARTIAL_CONTENT, first, last - first + 1)
        }
        Range::Unsatisfiable => {
            return Ok(response
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{len}"))
                .body(Body::empty())
                .expect("a valid response"));
        }
    };

    let mut file = tokio::fs::File::open(&found.abs).await?;
    if first > 0 {
        file.seek(SeekFrom::Start(first)).await?;
    }
    let body = Body::from_stream(ReaderStream::with_capacity(file.take(count), READ_BUFFER));
    Ok(response
        .status(status)
        .header(header::CONTENT_LENGTH, HeaderValue::from(count))
        .body(body)
        .expect("a valid response"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_follow_the_rules() {
        assert_eq!(parse_range("bytes=0-9", 100), Range::Part(0, 9));
        assert_eq!(parse_range("bytes=90-", 100), Range::Part(90, 99));
        assert_eq!(parse_range("bytes=-10", 100), Range::Part(90, 99));
        assert_eq!(parse_range("bytes=-500", 100), Range::Part(0, 99));
        assert_eq!(parse_range("bytes=50-5000", 100), Range::Part(50, 99));
        assert_eq!(parse_range("bytes=100-", 100), Range::Unsatisfiable);
        assert_eq!(parse_range("bytes=-0", 100), Range::Unsatisfiable);
        assert_eq!(parse_range("bytes=0-", 0), Range::Unsatisfiable);
        assert_eq!(parse_range("bytes=9-0", 100), Range::Whole);
        assert_eq!(parse_range("bytes=0-1,5-6", 100), Range::Whole);
        assert_eq!(parse_range("lines=0-1", 100), Range::Whole);
    }

    #[test]
    fn the_stand_in_goes_after_the_doctype_and_before_the_page() {
        let at = |page: &str| stand_in_at(page.as_bytes());
        assert_eq!(at("<!doctype html><title>a</title>"), 15);
        assert_eq!(at("<!DOCTYPE html>\n<html>"), 15);
        assert_eq!(at("\u{feff}  <!-- made by a tool -->\n<!doctype html><p>"), 44);
        assert_eq!(at("<html><script>x()</script>"), 0);
        assert_eq!(at("  \n<p>no doctype"), 3);
        assert_eq!(at("<!-- never ends"), 0);
        assert_eq!(at("<!doctype html"), 14);
        assert_eq!(at(""), 0);
    }

    #[test]
    fn the_stand_in_is_one_whole_script_and_a_utf_16_page_gets_none() {
        assert!(!STAND_IN.to_ascii_lowercase().contains("</script"));
        let page = String::from_utf8(with_stand_in(b"<!doctype html><p>hi").unwrap()).unwrap();
        assert!(page.starts_with("<!doctype html><script>// Put at the top"), "{page}");
        assert!(page.ends_with("</script><p>hi"), "{page}");
        assert!(with_stand_in(b"\xFF\xFE<\x00").is_none());
        assert!(with_stand_in(b"\xFE\xFF\x00<").is_none());
    }

    #[test]
    fn only_an_address_with_a_token_is_framed() {
        assert!(framed(Some("okfs-state=abc")));
        assert!(framed(Some("v=1&okfs-state=abc")));
        assert!(framed(Some("okfs-state")));
        assert!(!framed(Some("okfs-states=abc")));
        assert!(!framed(Some("x=okfs-state")));
        assert!(!framed(None));
    }

    #[test]
    fn script_bearing_types_are_marked_active() {
        for name in ["a.html", "a.htm", "a.svg", "a.xhtml", "a.xml"] {
            assert!(content_type(name).1, "{name}");
        }
        for name in ["a.txt", "a.png", "a.pdf", "a.js", "a.rs", "a.json"] {
            assert!(!content_type(name).1, "{name}");
        }
        assert_eq!(content_type("main.rs").0, "text/plain; charset=utf-8");
        assert_eq!(content_type("a.toml").0, "text/plain; charset=utf-8");
        assert_eq!(content_type("a.bin").0, "application/octet-stream");
    }
}
