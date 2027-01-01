//! A streamed Responses answer is a run of events, each with the next
//! `sequence_number`; OpenAI's schema requires it, and a strict client refuses
//! an event without one (Goose: "missing field `sequence_number`"). Into the
//! upstream's stream the proxy writes events of its own: the output DLP's held
//! text and tool-call arguments, a judge's or governance note, a refusal's
//! tail, a chaos run's cut. Each is built where it is written, with no number.
//!
//! `EventNumbers` sits on the response body of a Responses client and numbers
//! them: an event keeps its number while that is higher than the last one
//! sent, and gets the last plus one otherwise. So the upstream's events pass
//! untouched until the proxy adds one, and the numbers always rise.

use axum::body::Bytes;
use futures_util::{Stream, StreamExt};
use serde_json::Value;

#[derive(Default)]
pub struct EventNumbers {
    last: Option<u64>,
}

impl EventNumbers {
    /// `inner`, its events numbered.
    pub fn apply<S, E>(mut self, inner: S) -> impl Stream<Item = Result<Bytes, E>> + Send + 'static
    where
        S: Stream<Item = Result<Bytes, E>> + Send + 'static,
        E: Send + 'static,
    {
        inner.map(move |item| {
            item.map(|b| crate::chat_chunks::rewrite_lines(b, |piece| self.line(piece)))
        })
    }

    /// The line numbered, when it is a whole `data:` line of an event whose
    /// number has to change; `None` to keep it.
    fn line(&mut self, piece: &str) -> Option<String> {
        if !piece.ends_with('\n') {
            return None;
        }
        let data = piece.strip_prefix("data:")?.trim();
        let mut event: Value = serde_json::from_str(data).ok()?;
        let fields = event.as_object_mut()?;
        fields.get("type")?.as_str()?;
        let own = fields.get("sequence_number").and_then(Value::as_u64);
        let next = self.last.map_or(0, |last| last + 1);
        let number = own.unwrap_or(next).max(next);
        self.last = Some(number);
        if own == Some(number) {
            return None;
        }
        fields.insert("sequence_number".into(), number.into());
        Some(format!("data: {}\n", serde_json::to_string(&event).ok()?))
    }
}

/// A whole stream the proxy wrote itself, its events numbered from 0.
pub fn numbered(stream: String) -> String {
    let mut numbers = EventNumbers::default();
    stream
        .split_inclusive('\n')
        .map(|piece| numbers.line(piece).unwrap_or_else(|| piece.to_string()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(number: Option<u64>) -> String {
        match number {
            Some(n) => format!("data: {{\"type\":\"response.x\",\"sequence_number\":{n}}}\n\n"),
            None => "data: {\"type\":\"response.x\"}\n\n".to_string(),
        }
    }

    fn numbers(stream: &str) -> Vec<u64> {
        stream
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l.strip_prefix("data:")?.trim()).ok())
            .filter_map(|v| v["sequence_number"].as_u64())
            .collect()
    }

    #[test]
    fn an_event_the_proxy_adds_is_numbered_and_the_rest_follow_it() {
        let stream = [Some(0), Some(1), None, None, Some(2), Some(9)].map(event);
        assert_eq!(numbers(&numbered(stream.concat())), [0, 1, 2, 3, 4, 9]);
    }

    #[test]
    fn a_stream_of_the_proxys_own_counts_from_0() {
        let stream = [None, None, None].map(event);
        assert_eq!(numbers(&numbered(stream.concat())), [0, 1, 2]);
    }

    #[test]
    fn what_needs_no_number_passes_as_it_was() {
        let stream =
            "event: response.x\ndata: {\"z\":1, \"type\":\"response.x\",\"sequence_number\":4}\n\n\
             : ping\ndata: [DONE]\n\ndata: {\"error\":{}}\n\ndata: {\"type\":\"cut";
        assert_eq!(numbered(stream.to_string()), stream);
    }
}
