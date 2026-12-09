//! Worker-proxied blob download with SHA-256 verification.
//!
//! Large payloads are stored in R2 and handed to agents as a relay-relative,
//! HMAC-signed path (`/v1/blobs/:id?token=...`). The agent fetches it from
//! the **relay's own HTTP origin** — never from `r2.cloudflarestorage.com` —
//! and refuses to spool anything whose SHA-256 does not match `blob_sha256`.

use std::time::Duration;

use sha2::{Digest, Sha256};
use thiserror::Error;
use url::Url;

/// Path prefix of the relay's signed blob route.
pub const RELAY_BLOB_PREFIX: &str = "/v1/blobs/";
/// Response header carrying the relay's own record of the blob digest.
pub const SHA256_HEADER: &str = "x-content-sha256";
/// Direct R2 endpoints are never an acceptable source.
const FORBIDDEN_HOST_SUFFIX: &str = "r2.cloudflarestorage.com";

#[derive(Debug, Error)]
pub enum BlobError {
    #[error("invalid relay url `{0}`")]
    InvalidRelayUrl(String),
    #[error("invalid blob path `{0}`")]
    InvalidPath(String),
    #[error("refusing to fetch blob from forbidden host `{0}`")]
    ForbiddenHost(String),
    #[error("blob request failed: {0}")]
    Request(String),
    #[error("blob request returned HTTP {0}")]
    HttpStatus(u16),
    #[error("blob exceeds the {limit} byte limit")]
    TooLarge { limit: usize },
    #[error("relay blob has no SHA-256 to verify against")]
    MissingChecksum,
    #[error("blob SHA-256 mismatch: expected {expected}, got {actual}")]
    ChecksumMismatch { expected: String, actual: String },
}

impl BlobError {
    /// Short machine-readable reason for `job.ack.fault_reason`.
    pub fn fault_reason(&self) -> &'static str {
        match self {
            BlobError::ChecksumMismatch { .. } => "blob_checksum_mismatch",
            BlobError::MissingChecksum => "blob_checksum_missing",
            BlobError::ForbiddenHost(_) => "blob_host_forbidden",
            BlobError::InvalidPath(_) | BlobError::InvalidRelayUrl(_) => "blob_path_invalid",
            BlobError::TooLarge { .. } => "blob_too_large",
            BlobError::HttpStatus(_) | BlobError::Request(_) => "blob_fetch_failed",
        }
    }
}

/// Lower-case hex SHA-256 of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest.iter() {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// Maps the relay WebSocket URL to its HTTP origin:
/// `ws://host:8787/x` → `http://host:8787/`, `wss://` → `https://`.
pub fn http_origin_from_relay_url(relay_url: &str) -> Result<Url, BlobError> {
    let invalid = || BlobError::InvalidRelayUrl(relay_url.to_string());
    let parsed = Url::parse(relay_url).map_err(|_| invalid())?;
    let scheme = match parsed.scheme() {
        "ws" | "http" => "http",
        "wss" | "https" => "https",
        _ => return Err(invalid()),
    };
    let host = parsed.host_str().ok_or_else(invalid)?;
    let authority = match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    };
    Url::parse(&format!("{scheme}://{authority}/")).map_err(|_| invalid())
}

/// Where a blob comes from, which decides how strictly it is verified.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlobSource {
    /// The relay's signed `/v1/blobs/:id` route. A checksum is mandatory.
    Relay,
    /// A customer-hosted document (`pdf_url` sources). The relay never saw
    /// the bytes, so a checksum is verified only when one is supplied.
    External,
}

/// Downloads and verifies job payloads.
#[derive(Debug, Clone)]
pub struct BlobFetcher {
    relay_origin: Url,
    relay_client: reqwest::Client,
    external_client: reqwest::Client,
    max_bytes: usize,
}

impl BlobFetcher {
    /// Default payload ceiling (64 MiB).
    pub const DEFAULT_MAX_BYTES: usize = 64 * 1024 * 1024;

    pub fn new(relay_url: &str) -> Result<Self, BlobError> {
        Self::with_limits(relay_url, Duration::from_secs(30), Self::DEFAULT_MAX_BYTES)
    }

    pub fn with_limits(
        relay_url: &str,
        timeout: Duration,
        max_bytes: usize,
    ) -> Result<Self, BlobError> {
        let build = |redirects: reqwest::redirect::Policy| {
            reqwest::Client::builder()
                .timeout(timeout)
                .connect_timeout(Duration::from_secs(10))
                .redirect(redirects)
                .user_agent(concat!("spoolgrid-agent/", env!("CARGO_PKG_VERSION")))
                .build()
                .map_err(|e| BlobError::Request(e.to_string()))
        };
        Ok(Self {
            relay_origin: http_origin_from_relay_url(relay_url)?,
            // The relay serves blobs directly; a redirect (for example to a
            // storage endpoint) is never legitimate and is not followed.
            relay_client: build(reqwest::redirect::Policy::none())?,
            external_client: build(reqwest::redirect::Policy::limited(5))?,
            max_bytes,
        })
    }

    pub fn relay_origin(&self) -> &Url {
        &self.relay_origin
    }

    /// Resolves a dispatch `blob_path` to an absolute URL and its source.
    pub fn resolve(&self, blob_path: &str) -> Result<(Url, BlobSource), BlobError> {
        let invalid = || BlobError::InvalidPath(blob_path.to_string());
        let url = if blob_path.starts_with('/') {
            // `//host/...` is a protocol-relative URL that would escape the
            // relay origin, and only the blob route may be requested.
            if blob_path.starts_with("//") || !blob_path.starts_with(RELAY_BLOB_PREFIX) {
                return Err(invalid());
            }
            self.relay_origin.join(blob_path).map_err(|_| invalid())?
        } else {
            let url = Url::parse(blob_path).map_err(|_| invalid())?;
            if !matches!(url.scheme(), "http" | "https") {
                return Err(invalid());
            }
            url
        };

        let host = url.host_str().ok_or_else(invalid)?.to_ascii_lowercase();
        if host == FORBIDDEN_HOST_SUFFIX || host.ends_with(&format!(".{FORBIDDEN_HOST_SUFFIX}")) {
            return Err(BlobError::ForbiddenHost(host));
        }

        let same_origin = url.scheme() == self.relay_origin.scheme()
            && url.host_str() == self.relay_origin.host_str()
            && url.port_or_known_default() == self.relay_origin.port_or_known_default();
        let source = if same_origin && url.path().starts_with(RELAY_BLOB_PREFIX) {
            BlobSource::Relay
        } else if same_origin {
            // Nothing else on the relay origin is a document.
            return Err(invalid());
        } else {
            BlobSource::External
        };
        Ok((url, source))
    }

    /// Downloads `blob_path` and verifies its SHA-256 before returning the
    /// bytes. Nothing is returned (and therefore nothing can be spooled)
    /// when verification fails.
    pub async fn fetch_verified(
        &self,
        blob_path: &str,
        expected_sha256: Option<&str>,
    ) -> Result<Vec<u8>, BlobError> {
        let (url, source) = self.resolve(blob_path)?;
        let client = match source {
            BlobSource::Relay => &self.relay_client,
            BlobSource::External => &self.external_client,
        };
        // The signed token in the query string is the only credential; the
        // agent's API key is deliberately not attached to blob requests.
        let mut response = client
            .get(url)
            .send()
            .await
            .map_err(|e| BlobError::Request(e.without_url().to_string()))?;
        if !response.status().is_success() {
            return Err(BlobError::HttpStatus(response.status().as_u16()));
        }
        if response
            .content_length()
            .is_some_and(|len| len > self.max_bytes as u64)
        {
            return Err(BlobError::TooLarge {
                limit: self.max_bytes,
            });
        }
        let header_sha256 = response
            .headers()
            .get(SHA256_HEADER)
            .and_then(|v| v.to_str().ok())
            .map(|v| v.trim().to_ascii_lowercase());

        let mut bytes: Vec<u8> = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| BlobError::Request(e.without_url().to_string()))?
        {
            if bytes.len() + chunk.len() > self.max_bytes {
                return Err(BlobError::TooLarge {
                    limit: self.max_bytes,
                });
            }
            bytes.extend_from_slice(&chunk);
        }

        let actual = sha256_hex(&bytes);
        let expected = expected_sha256.map(|v| v.trim().to_ascii_lowercase());
        if source == BlobSource::Relay && expected.is_none() && header_sha256.is_none() {
            return Err(BlobError::MissingChecksum);
        }
        // The digest from the authenticated dispatch is authoritative; the
        // response header is checked as well so a mismatch between the two
        // is also caught.
        for candidate in [expected, header_sha256].into_iter().flatten() {
            if candidate != actual {
                return Err(BlobError::ChecksumMismatch {
                    expected: candidate,
                    actual,
                });
            }
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{MockHttpResponse, MockHttpServer};

    const BLOB_TARGET: &str = "/v1/blobs/blob_0a1b2c?token=1893456000000.deadbeef";

    fn label_pdf() -> Vec<u8> {
        let mut bytes = b"%PDF-1.7\n".to_vec();
        bytes.extend((0..4096u32).map(|i| (i % 251) as u8));
        bytes
    }

    fn fetcher(server: &MockHttpServer) -> BlobFetcher {
        // The agent is configured with the relay's WebSocket URL.
        BlobFetcher::new(&server.origin().replace("http://", "ws://")).unwrap()
    }

    #[test]
    fn sha256_matches_known_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn derives_the_http_origin_from_the_relay_url() {
        let origin = |u: &str| http_origin_from_relay_url(u).unwrap().to_string();
        assert_eq!(origin("ws://127.0.0.1:8787"), "http://127.0.0.1:8787/");
        assert_eq!(origin("wss://relay.example.com/some/path?x=1"), "https://relay.example.com/");
        assert_eq!(origin("https://relay.example.com:8443"), "https://relay.example.com:8443/");
        assert!(http_origin_from_relay_url("ftp://relay").is_err());
        assert!(http_origin_from_relay_url("not a url").is_err());
    }

    #[test]
    fn resolves_only_safe_blob_locations() {
        let f = BlobFetcher::new("wss://relay.example.com").unwrap();
        let (url, source) = f.resolve("/v1/blobs/blob_1?token=9.ab").unwrap();
        assert_eq!(url.as_str(), "https://relay.example.com/v1/blobs/blob_1?token=9.ab");
        assert_eq!(source, BlobSource::Relay);

        let (_, source) = f.resolve("https://relay.example.com/v1/blobs/blob_1?token=9.ab").unwrap();
        assert_eq!(source, BlobSource::Relay);

        let (url, source) = f.resolve("https://cdn.customer.example/labels/1.pdf").unwrap();
        assert_eq!(url.host_str(), Some("cdn.customer.example"));
        assert_eq!(source, BlobSource::External);

        // Direct R2 endpoints are refused outright.
        for forbidden in [
            "https://acct.r2.cloudflarestorage.com/bucket/blob_1",
            "https://ACCT.R2.CloudflareStorage.com/bucket/blob_1",
            "https://r2.cloudflarestorage.com/blob_1",
        ] {
            assert!(
                matches!(f.resolve(forbidden), Err(BlobError::ForbiddenHost(_))),
                "{forbidden}"
            );
        }
        // Not fooled by look-alike hosts.
        assert!(f.resolve("https://evil-r2.cloudflarestorage.com.example/x").is_ok());

        for invalid in [
            "//evil.example/v1/blobs/x",
            "/v1/jobs",
            "/etc/passwd",
            "v1/blobs/x",
            "file:///etc/passwd",
            "https://relay.example.com/v1/jobs",
            "",
        ] {
            assert!(
                matches!(f.resolve(invalid), Err(BlobError::InvalidPath(_))),
                "{invalid:?}"
            );
        }
    }

    #[tokio::test]
    async fn fetches_and_verifies_a_relay_blob() {
        let server = MockHttpServer::start().await;
        let body = label_pdf();
        let digest = sha256_hex(&body);
        server.route(
            BLOB_TARGET,
            MockHttpResponse::ok(body.clone())
                .with_header("X-Content-SHA256", &digest)
                .with_header("Cache-Control", "private, no-store"),
        );

        let fetched = fetcher(&server)
            .fetch_verified(BLOB_TARGET, Some(&digest))
            .await
            .unwrap();
        assert_eq!(fetched, body);

        // Upper-case digests from other tooling are accepted.
        let fetched = fetcher(&server)
            .fetch_verified(BLOB_TARGET, Some(&digest.to_ascii_uppercase()))
            .await
            .unwrap();
        assert_eq!(fetched.len(), body.len());

        let requests = server.requests();
        assert_eq!(requests[0].target, BLOB_TARGET, "token must be forwarded verbatim");
        assert!(
            !requests[0].headers.contains_key("authorization"),
            "the API key is never sent to the blob route"
        );
    }

    #[tokio::test]
    async fn rejects_a_tampered_download() {
        let server = MockHttpServer::start().await;
        let original = label_pdf();
        let digest = sha256_hex(&original);
        let mut tampered = original.clone();
        tampered[100] ^= 0x01; // a single flipped bit
        server.route(BLOB_TARGET, MockHttpResponse::ok(tampered.clone()));

        let err = fetcher(&server)
            .fetch_verified(BLOB_TARGET, Some(&digest))
            .await
            .unwrap_err();
        match &err {
            BlobError::ChecksumMismatch { expected, actual } => {
                assert_eq!(expected, &digest);
                assert_eq!(actual, &sha256_hex(&tampered));
            }
            other => panic!("expected checksum mismatch, got {other}"),
        }
        assert_eq!(err.fault_reason(), "blob_checksum_mismatch");
    }

    #[tokio::test]
    async fn rejects_when_the_relay_header_disagrees_with_the_body() {
        let server = MockHttpServer::start().await;
        let body = label_pdf();
        server.route(
            BLOB_TARGET,
            MockHttpResponse::ok(body.clone()).with_header("X-Content-SHA256", &sha256_hex(b"other")),
        );
        // Even though the dispatch digest matches, the inconsistent header fails.
        let err = fetcher(&server)
            .fetch_verified(BLOB_TARGET, Some(&sha256_hex(&body)))
            .await
            .unwrap_err();
        assert!(matches!(err, BlobError::ChecksumMismatch { .. }), "{err}");
    }

    #[tokio::test]
    async fn relay_blobs_require_some_checksum() {
        let server = MockHttpServer::start().await;
        let body = label_pdf();
        server.route(BLOB_TARGET, MockHttpResponse::ok(body.clone()));
        let err = fetcher(&server).fetch_verified(BLOB_TARGET, None).await.unwrap_err();
        assert!(matches!(err, BlobError::MissingChecksum), "{err}");

        // The relay's response header alone is sufficient.
        server.route(
            BLOB_TARGET,
            MockHttpResponse::ok(body.clone()).with_header("X-Content-SHA256", &sha256_hex(&body)),
        );
        assert_eq!(fetcher(&server).fetch_verified(BLOB_TARGET, None).await.unwrap(), body);
    }

    #[tokio::test]
    async fn surfaces_http_errors_and_size_limits() {
        let server = MockHttpServer::start().await;
        server.route(
            "/v1/blobs/expired?token=1.aa",
            MockHttpResponse::status(403, r#"{"error":"BLOB_TOKEN_INVALID"}"#),
        );
        let f = fetcher(&server);
        let err = f.fetch_verified("/v1/blobs/expired?token=1.aa", Some("00")).await.unwrap_err();
        assert!(matches!(err, BlobError::HttpStatus(403)), "{err}");
        let err = f.fetch_verified("/v1/blobs/missing?token=1.aa", Some("00")).await.unwrap_err();
        assert!(matches!(err, BlobError::HttpStatus(404)), "{err}");

        server.route(BLOB_TARGET, MockHttpResponse::ok(label_pdf()));
        let ws_url = server.origin().replace("http://", "ws://");
        let small = BlobFetcher::with_limits(&ws_url, Duration::from_secs(5), 1024).unwrap();
        let err = small.fetch_verified(BLOB_TARGET, Some("00")).await.unwrap_err();
        assert!(matches!(err, BlobError::TooLarge { limit: 1024 }), "{err}");
    }

    #[tokio::test]
    async fn relay_redirects_are_not_followed() {
        let server = MockHttpServer::start().await;
        server.route(
            BLOB_TARGET,
            MockHttpResponse::status(302, "")
                .with_header("Location", "https://acct.r2.cloudflarestorage.com/bucket/blob"),
        );
        let err = fetcher(&server).fetch_verified(BLOB_TARGET, Some("00")).await.unwrap_err();
        assert!(matches!(err, BlobError::HttpStatus(302)), "{err}");
        assert_eq!(server.requests().len(), 1);
    }

    #[tokio::test]
    async fn external_documents_are_verified_only_when_a_digest_is_given() {
        let relay = MockHttpServer::start().await;
        let customer = MockHttpServer::start().await;
        let body = label_pdf();
        customer.route("/labels/1.pdf", MockHttpResponse::ok(body.clone()));
        let url = format!("{}/labels/1.pdf", customer.origin());

        let f = fetcher(&relay);
        assert_eq!(f.fetch_verified(&url, None).await.unwrap(), body);
        assert_eq!(f.fetch_verified(&url, Some(&sha256_hex(&body))).await.unwrap(), body);
        assert!(matches!(
            f.fetch_verified(&url, Some(&sha256_hex(b"different"))).await,
            Err(BlobError::ChecksumMismatch { .. })
        ));
        assert!(relay.requests().is_empty());
    }
}
