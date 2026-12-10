//! Pure input limits for the three IPC commands and the external-open throttle. No Tauri types,
//! so the logic is unit-testable. The webview keeps `__TAURI_INTERNALS__`, so any script on the
//! configured origin can call the commands directly: the JS bridge limits are a convenience and
//! THIS module is the enforcement (ADR-0072). Not compiled where it was written.

use std::collections::VecDeque;

pub const MAX_TITLE_CHARS: usize = 80;
pub const MAX_BODY_CHARS: usize = 200;
pub const MAX_BADGE: u32 = 999;
pub const NOTIFY_MAX_PER_WINDOW: usize = 5;
pub const NOTIFY_WINDOW_MS: u64 = 60_000;
pub const EXTERNAL_MIN_GAP_MS: u64 = 2_000;
pub const EXTERNAL_MAX_PER_WINDOW: usize = 6;
pub const EXTERNAL_WINDOW_MS: u64 = 60_000;

fn is_bidi_override(c: char) -> bool {
    matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
}

/// Plain text: control and bidi override characters become spaces, whitespace collapses, capped.
pub fn sanitize_text(text: &str, max_chars: usize) -> String {
    let spaced: String = text
        .chars()
        .map(|c| if c.is_control() || is_bidi_override(c) { ' ' } else { c })
        .collect();
    spaced.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(max_chars).collect()
}

pub fn clamp_badge(count: f64) -> u32 {
    if count.is_finite() && count > 0.0 { (count as u32).min(MAX_BADGE) } else { 0 }
}

/// Sliding-window limiter. Time is passed in, so tests need no clock.
pub struct RateLimiter {
    max: usize,
    window_ms: u64,
    min_gap_ms: u64,
    hits: VecDeque<u64>,
}

impl RateLimiter {
    pub fn new(max: usize, window_ms: u64, min_gap_ms: u64) -> Self {
        Self { max, window_ms, min_gap_ms, hits: VecDeque::new() }
    }

    /// True and recorded when allowed. A refused call is dropped silently by the caller.
    pub fn allow(&mut self, now_ms: u64) -> bool {
        while let Some(&oldest) = self.hits.front() {
            if now_ms.saturating_sub(oldest) >= self.window_ms { self.hits.pop_front(); } else { break; }
        }
        if let Some(&last) = self.hits.back() {
            if now_ms.saturating_sub(last) < self.min_gap_ms { return false; }
        }
        if self.hits.len() >= self.max { return false; }
        self.hits.push_back(now_ms);
        true
    }
}

pub fn notify_limiter() -> RateLimiter {
    RateLimiter::new(NOTIFY_MAX_PER_WINDOW, NOTIFY_WINDOW_MS, 0)
}

pub fn external_open_limiter() -> RateLimiter {
    RateLimiter::new(EXTERNAL_MAX_PER_WINDOW, EXTERNAL_WINDOW_MS, EXTERNAL_MIN_GAP_MS)
}

/// The Anton health body is fixed: {"status":"ok","version":...,"uptimeSeconds":...}.
pub fn looks_like_anton_health(http_response: &str) -> bool {
    let ok_status = http_response.starts_with("HTTP/1.1 200") || http_response.starts_with("HTTP/1.0 200");
    let body = http_response.split("\r\n\r\n").nth(1).unwrap_or("");
    ok_status && body.contains("\"status\":\"ok\"") && body.contains("\"uptimeSeconds\"")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_controls_and_bidi_and_collapses() {
        assert_eq!(sanitize_text("  Approval\u{0}\u{202E} needed\n ", 80), "Approval needed");
    }

    #[test]
    fn caps_by_code_points() {
        assert_eq!(sanitize_text(&"😀".repeat(90), MAX_TITLE_CHARS).chars().count(), 80);
    }

    #[test]
    fn empty_after_sanitising() {
        assert_eq!(sanitize_text(" \u{7} ", 80), "");
    }

    #[test]
    fn badge_clamps() {
        assert_eq!(clamp_badge(5000.0), 999);
        assert_eq!(clamp_badge(-4.0), 0);
        assert_eq!(clamp_badge(f64::NAN), 0);
        assert_eq!(clamp_badge(2.9), 2);
    }

    #[test]
    fn notify_limit_is_five_per_minute() {
        let mut limiter = notify_limiter();
        assert!((0..5).all(|i| limiter.allow(i)));
        assert!(!limiter.allow(10));
        assert!(limiter.allow(60_000));
    }

    #[test]
    fn external_open_needs_a_gap() {
        let mut limiter = external_open_limiter();
        assert!(limiter.allow(0));
        assert!(!limiter.allow(1_000));
        assert!(limiter.allow(2_000));
    }

    #[test]
    fn health_shape() {
        let good = "HTTP/1.1 200 OK\r\n\r\n{\"status\":\"ok\",\"version\":\"1\",\"uptimeSeconds\":3}";
        assert!(looks_like_anton_health(good));
        assert!(!looks_like_anton_health("HTTP/1.1 200 OK\r\n\r\n<html>"));
        assert!(!looks_like_anton_health("HTTP/1.1 500 X\r\n\r\n{\"status\":\"ok\",\"uptimeSeconds\":1}"));
    }
}
