#![cfg(feature = "embedded-ui")]

use std::{sync::Arc, time::Duration};

use agent_witness_server::{
    broker::{BrokerConfig, BrokerHandle},
    remote::{MemoryPairingStore, PairingService, SessionConfig},
    web,
};
use axum::{
    body::{Body, to_bytes},
    http::{
        Request, StatusCode,
        header::{CACHE_CONTROL, CONTENT_TYPE, ETAG, IF_NONE_MATCH},
    },
};
use bytes::Bytes;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;

#[tokio::test]
async fn serves_the_embedded_application_with_cache_validation() {
    let (_local_requests, incoming_requests) = mpsc::channel(1);
    let (wakes, _wake_requests) = mpsc::unbounded_channel();
    let (broker, broker_task) = BrokerHandle::spawn(
        BrokerConfig {
            request_timeout: Duration::from_secs(1),
            max_pending_requests: 1,
        },
        incoming_requests,
        wakes,
    );
    let pairing = PairingService::open(Arc::new(MemoryPairingStore::new()))
        .await
        .unwrap();
    let app = web::router(
        SessionConfig {
            broker: broker.clone(),
            pairing: Arc::new(pairing),
            vapid_public_key: Bytes::from_static(&[4; 65]),
            remote_capacity: 1,
            shutdown: CancellationToken::new(),
        },
        1024,
        Some("https://public@example.com/1".into()),
    );

    let index = app
        .clone()
        .oneshot(Request::get("/").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(index.status(), StatusCode::OK);
    assert_eq!(index.headers()[CONTENT_TYPE], "text/html");
    assert_eq!(index.headers()[CACHE_CONTROL], "no-cache");
    assert_eq!(index.headers()["x-content-type-options"], "nosniff");
    let index = to_bytes(index.into_body(), usize::MAX).await.unwrap();
    let index = str::from_utf8(&index).unwrap();
    assert!(index.contains(r#"rel="icon" type="image/svg+xml" href="/icons/icon.svg""#));
    assert!(index.contains(r#"rel="apple-touch-icon" href="/icons/apple-touch-icon.png""#));
    assert!(index.contains(r#"rel="manifest" href="/manifest.webmanifest""#));
    assert!(index.contains(r#"{"sentryDsn": "https://public@example.com/1"}"#));
    assert!(!index.contains("__AGENT_WITNESS_SENTRY_DSN__"));
    let asset_path = attribute(index, "src=\"");

    let manifest = app
        .clone()
        .oneshot(
            Request::get("/manifest.webmanifest")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(manifest.status(), StatusCode::OK);
    assert_eq!(
        manifest.headers()[CONTENT_TYPE],
        "application/manifest+json"
    );
    assert_eq!(manifest.headers()[CACHE_CONTROL], "no-cache");
    let manifest_body = to_bytes(manifest.into_body(), usize::MAX).await.unwrap();
    let manifest_json: serde_json::Value = serde_json::from_slice(&manifest_body).unwrap();
    let icons = manifest_json["icons"]
        .as_array()
        .expect("manifest must declare icons");
    assert!(
        icons
            .iter()
            .any(|icon| icon["sizes"] == "192x192" && icon["type"] == "image/png")
    );
    assert!(
        icons
            .iter()
            .any(|icon| icon["sizes"] == "512x512" && icon["type"] == "image/png")
    );
    for icon in icons {
        let src = icon["src"].as_str().expect("icon src must be a string");
        let expected_type = icon["type"].as_str().expect("icon type must be a string");
        let response = app
            .clone()
            .oneshot(Request::get(src).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[CONTENT_TYPE], expected_type);
        assert_eq!(response.headers()[CACHE_CONTROL], "no-cache");
        assert!(
            !to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap()
                .is_empty()
        );
    }

    for (path, expected_type) in [
        ("/icons/icon.svg", "image/svg+xml"),
        ("/icons/apple-touch-icon.png", "image/png"),
    ] {
        let response = app
            .clone()
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[CONTENT_TYPE], expected_type);
        assert_eq!(response.headers()[CACHE_CONTROL], "no-cache");
    }

    let missing_icon = app
        .clone()
        .oneshot(
            Request::get("/icons/missing.png")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(missing_icon.status(), StatusCode::NOT_FOUND);

    let service_worker = app
        .clone()
        .oneshot(
            Request::get("/service-worker.js")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(service_worker.status(), StatusCode::OK);
    assert_eq!(service_worker.headers()[CONTENT_TYPE], "text/javascript");
    assert_eq!(service_worker.headers()[CACHE_CONTROL], "no-cache");

    let head = app
        .clone()
        .oneshot(Request::head("/").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(head.status(), StatusCode::OK);
    assert!(
        to_bytes(head.into_body(), usize::MAX)
            .await
            .unwrap()
            .is_empty()
    );

    let asset = app
        .clone()
        .oneshot(Request::get(asset_path).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(asset.status(), StatusCode::OK);
    assert_eq!(asset.headers()[CONTENT_TYPE], "text/javascript");
    assert_eq!(
        asset.headers()[CACHE_CONTROL],
        "public, max-age=31536000, immutable"
    );
    let etag = asset.headers()[ETAG].clone();
    assert!(
        !to_bytes(asset.into_body(), usize::MAX)
            .await
            .unwrap()
            .is_empty()
    );

    let unchanged = app
        .clone()
        .oneshot(
            Request::get(asset_path)
                .header(IF_NONE_MATCH, etag)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unchanged.status(), StatusCode::NOT_MODIFIED);
    assert!(
        to_bytes(unchanged.into_body(), usize::MAX)
            .await
            .unwrap()
            .is_empty()
    );

    let missing = app
        .clone()
        .oneshot(
            Request::get("/assets/missing.js")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);

    let api = app
        .oneshot(Request::get("/api/agent").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_ne!(
        api.headers().get(CONTENT_TYPE),
        Some(&"text/html".parse().unwrap())
    );

    broker.shutdown().await;
    broker_task.await.unwrap();
}

fn attribute<'a>(html: &'a str, prefix: &str) -> &'a str {
    let start = html.find(prefix).expect("attribute must exist") + prefix.len();
    let end = html[start..]
        .find('"')
        .map(|offset| start + offset)
        .expect("attribute must be terminated");

    &html[start..end]
}
