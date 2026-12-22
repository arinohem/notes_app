//! Receives the answer of the Dropbox sign-in. Dropbox sends the user's
//! browser to http://localhost:47823/?code=...&state=...; for the duration of
//! a sign-in, this module listens there, on this computer only.
//! PORT is part of the address registered in the Dropbox App Console.

use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{Manager, State};

const PORT: u16 = 47823;
const WAIT: Duration = Duration::from_secs(10 * 60);

#[derive(Default)]
pub struct SignIn {
    listeners: Mutex<Vec<TcpListener>>,
    attempt: AtomicU64, // a newer attempt ends the older one
}

/// Start listening. Called before the browser opens, so no answer is missed.
#[tauri::command]
pub async fn sign_in_listen(sign_in: State<'_, SignIn>) -> Result<(), String> {
    sign_in.attempt.fetch_add(1, Ordering::SeqCst);
    sign_in.listeners.lock().unwrap().clear();
    let deadline = Instant::now() + Duration::from_secs(3);
    let v4 = loop {
        // An earlier attempt may need a moment to let go of the port.
        match TcpListener::bind((Ipv4Addr::LOCALHOST, PORT)) {
            Ok(l) => break l,
            Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => return Err(format!("Port {PORT} is in use by another program ({e})")),
        }
    };
    let mut listeners = vec![v4];
    // Browsers may try IPv6 first for "localhost"; not every PC has it.
    listeners.extend(TcpListener::bind((Ipv6Addr::LOCALHOST, PORT)));
    for l in &listeners {
        l.set_nonblocking(true).map_err(|e| e.to_string())?;
    }
    *sign_in.listeners.lock().unwrap() = listeners;
    Ok(())
}

/// Wait for the browser. Returns the query string of the answer, or null if
/// a newer attempt replaced this one.
#[tauri::command]
pub async fn sign_in_wait(app: tauri::AppHandle, sign_in: State<'_, SignIn>, state: String) -> Result<Option<String>, String> {
    let attempt = sign_in.attempt.load(Ordering::SeqCst);
    let listeners = std::mem::take(&mut *sign_in.listeners.lock().unwrap());
    let handle = app.clone();
    let answer = tauri::async_runtime::spawn_blocking(move || {
        let sign_in = handle.state::<SignIn>();
        let deadline = Instant::now() + WAIT;
        while Instant::now() < deadline {
            if sign_in.attempt.load(Ordering::SeqCst) != attempt {
                return Ok(None);
            }
            for l in &listeners {
                match l.accept() {
                    Ok((stream, _)) => {
                        if let Some(query) = answer_browser(stream, &state) {
                            return Ok(Some(query));
                        }
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => {}
                    Err(_) => {} // that connection failed; keep waiting
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        Err("No answer from Dropbox within 10 minutes. Please try again.".to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    if answer.is_some() {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }
    Ok(answer)
}

fn answer_browser(mut stream: TcpStream, state: &str) -> Option<String> {
    stream.set_nonblocking(false).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(1))).ok()?;
    stream.set_write_timeout(Some(Duration::from_secs(1))).ok()?;
    let mut request = Vec::new();
    let mut buf = [0u8; 2048];
    while !request.windows(4).any(|w| w == b"\r\n\r\n") && request.len() < 16 * 1024 {
        match stream.read(&mut buf) {
            Ok(n) if n > 0 => request.extend_from_slice(&buf[..n]),
            _ => break,
        }
    }
    let query = matching_query(&String::from_utf8_lossy(&request), state);
    let (status, text) = match query {
        Some(_) => ("200 OK", "Dropbox has answered. You can close this tab and go back to Notes."),
        None => ("404 Not Found", "This page is only used while Notes connects to Dropbox."),
    };
    let body = format!("<!doctype html><meta charset=\"utf-8\"><title>Notes</title><body style=\"font:18px system-ui;margin:15vh auto;max-width:30em;text-align:center\"><p>{text}</p>");
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    query
}

/// The query of "GET /?...", only if it carries the state of this sign-in:
/// anything else that calls the port is ignored.
fn matching_query(request: &str, state: &str) -> Option<String> {
    let query = request.lines().next()?.strip_prefix("GET /?")?.split(' ').next()?;
    let ours = !state.is_empty() && query.split('&').any(|p| p.strip_prefix("state=") == Some(state));
    ours.then(|| query.to_string())
}

#[cfg(test)]
mod tests {
    use super::matching_query;

    #[test]
    fn accepts_only_the_answer_to_this_sign_in() {
        let q = |r: &str| matching_query(r, "abc");
        assert_eq!(q("GET /?code=x&state=abc HTTP/1.1\r\n\r\n").as_deref(), Some("code=x&state=abc"));
        assert_eq!(q("GET /?error=access_denied&state=abc HTTP/1.1\r\n").as_deref(), Some("error=access_denied&state=abc"));
        assert_eq!(q("GET /?code=x&state=abcd HTTP/1.1\r\n"), None);
        assert_eq!(q("GET /?code=x HTTP/1.1\r\n"), None);
        assert_eq!(q("GET /favicon.ico HTTP/1.1\r\n"), None);
        assert_eq!(q(""), None);
        assert_eq!(matching_query("GET /?code=x&state= HTTP/1.1\r\n", ""), None);
    }
}
