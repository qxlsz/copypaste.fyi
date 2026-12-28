use copypaste::{server::handlers::build_rocket, MemoryPasteStore};
use rocket::{http::Status, local::blocking::Client};
use std::sync::Arc;

// Keep process-wide stats settings isolated from parallel public-route tests.
#[test]
fn anonymous_stats_follow_public_stats_setting() {
    for (value, expected) in [("false", Status::Unauthorized), ("true", Status::Ok)] {
        std::env::set_var("COPYPASTE_PUBLIC_STATS", value);
        let client = Client::tracked(build_rocket(Arc::new(MemoryPasteStore::new()))).unwrap();
        for path in ["/api/stats/summary", "/api/stats/traffic"] {
            assert_eq!(client.get(path).dispatch().status(), expected);
        }
    }
}
