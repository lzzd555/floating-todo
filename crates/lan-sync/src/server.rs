//! Axum HTTP RPC server, request rate/concurrency limiting, and unified RPC dispatch.

use axum::{
    extract::{ConnectInfo, DefaultBodyLimit, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use std::{
    net::{Ipv4Addr, SocketAddr},
    time::Duration,
};

use crate::crypto::PROTOCOL;
use crate::state::RemoteOrigin;
use crate::transport::{Result, MAX_BODY};
use crate::Node;

type HttpResponse = std::result::Result<Json<Value>, (StatusCode, String)>;

impl Node {
    pub(crate) fn handle_rpc(
        &self,
        origin: RemoteOrigin,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value> {
        match path {
            "/hello" => Ok(json!({
                "protocol": PROTOCOL,
                "id": self.id,
                "name": self.name
            })),
            "/pair/start" => {
                let v = body.ok_or("缺少请求体")?;
                self.handle_pair_start(origin, v)
            }
            "/pair/finish" => {
                let v = body.ok_or("缺少请求体")?;
                self.handle_pair_finish(v)
            }
            "/read" => {
                let v = body.ok_or("缺少请求体")?;
                self.handle_read(v)
            }
            _ => Err("不支持的请求路径".into()),
        }
    }
}

pub(crate) fn build_router(node: Node) -> Router {
    Router::new()
        .route("/hello", get(hello))
        .route("/pair/start", post(pair_start))
        .route("/pair/finish", post(pair_finish))
        .route("/read", post(read))
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .layer(middleware::from_fn_with_state(node.clone(), limit_request))
        .with_state(node)
}

fn map_response(v: Result<Value>) -> HttpResponse {
    v.map(Json).map_err(|e| (StatusCode::BAD_REQUEST, e))
}

async fn hello(State(n): State<Node>) -> Json<Value> {
    Json(
        n.handle_rpc(RemoteOrigin::Ip(Ipv4Addr::LOCALHOST.into()), "/hello", None)
            .unwrap_or_else(|_| json!({})),
    )
}

async fn pair_start(
    State(n): State<Node>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Json(v): Json<Value>,
) -> HttpResponse {
    map_response(n.handle_rpc(RemoteOrigin::Ip(addr.ip()), "/pair/start", Some(v)))
}

async fn pair_finish(State(n): State<Node>, Json(v): Json<Value>) -> HttpResponse {
    map_response(n.handle_rpc(
        RemoteOrigin::Ip(Ipv4Addr::LOCALHOST.into()),
        "/pair/finish",
        Some(v),
    ))
}

async fn read(State(n): State<Node>, Json(v): Json<Value>) -> HttpResponse {
    map_response(n.handle_rpc(
        RemoteOrigin::Ip(Ipv4Addr::LOCALHOST.into()),
        "/read",
        Some(v),
    ))
}

async fn limit_request(
    State(n): State<Node>,
    request: Request,
    next: Next,
) -> axum::response::Response {
    let Ok(_permit) = n.permits.clone().try_acquire_owned() else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    match tokio::time::timeout(Duration::from_secs(5), next.run(request)).await {
        Ok(r) => r,
        Err(_) => StatusCode::REQUEST_TIMEOUT.into_response(),
    }
}
