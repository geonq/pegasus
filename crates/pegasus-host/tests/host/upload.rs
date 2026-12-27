use super::*;

#[tokio::test(flavor = "multi_thread")]
async fn phone_upload_stores_one_file_per_chat_behind_the_gate_and_refuses_oversize() {
    let state = std::env::temp_dir().join(format!("pegasus-host-upload-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&state);
    let root = state.join("agent").join("sessions");
    std::fs::create_dir_all(&root).unwrap();
    let ep = endpoint("upload");
    let _host = spawn(&ep, &root, 600);
    let mut c = connect(&ep).await;
    let port = { let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap(); l.local_addr().unwrap().port() };
    let token = "u".repeat(40);
    let ok = call(&mut c, 1, "remote.serve", json!({"port": port, "allowedOrigins": ["file://"],
        "clients": [{"id": "phone-1", "tokenSha256": sha256_hex(&token)}, {"id": "mac-1", "tokenSha256": sha256_hex(&"m".repeat(40))}]})).await;
    assert!(ok.get("result").is_some(), "{ok}");
    let auth = format!("Host: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n");
    let chat = "X-Pegasus-Workspace: w1\r\nX-Pegasus-Session: s1\r\n";
    let post = |name: &str| format!("POST /v1/phone/upload HTTP/1.1\r\n{auth}{chat}X-Pegasus-Name: {name}\r\nContent-Type: application/octet-stream\r\n");

    let (status, body) = http(port, &post("..%2F..%2FR%C3%A9sum%C3%A9.pdf"), "%PDF-1.7 bytes").await;
    assert_eq!(status, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    let stored = std::path::PathBuf::from(v["result"]["fsPath"].as_str().unwrap());
    assert_eq!(v["result"]["name"], "Résumé.pdf");
    assert_eq!(v["result"]["sizeBytes"], 14);
    assert_eq!(std::fs::read_to_string(&stored).unwrap(), "%PDF-1.7 bytes");
    let chat_dir = state.join("phone-uploads").join("0ad1c48e6e21887a17cbe05484b50b5a");
    assert_eq!(stored.parent().unwrap().parent().unwrap().canonicalize().unwrap(), chat_dir.canonicalize().unwrap());

    let (_, again) = http(port, &post("R%C3%A9sum%C3%A9.pdf"), "second").await;
    let second: Value = serde_json::from_str(&again).unwrap();
    assert_ne!(second["result"]["fsPath"], v["result"]["fsPath"], "a second upload never overwrites the first");

    let big = format!("POST /v1/phone/upload HTTP/1.1\r\n{auth}{chat}X-Pegasus-Name: big.bin\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", 100 * 1024 * 1024 + 1);
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(big.as_bytes()).await.unwrap();
        s.shutdown().await.unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out).await;
        assert!(out.starts_with("HTTP/1.1 413"), "{out}");
    }
    assert_eq!(http(port, &post("empty.txt"), "").await.0, 400);
    let nameless = format!("POST /v1/phone/upload HTTP/1.1\r\n{auth}{chat}");
    assert_eq!(http(port, &nameless, "x").await.0, 400);
    let none = format!("POST /v1/phone/upload HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{chat}X-Pegasus-Name: a.txt\r\n");
    assert_eq!(http(port, &none, "x").await.0, 401);
    let origin = format!("POST /v1/phone/upload HTTP/1.1\r\n{auth}Origin: https://evil.example\r\n{chat}X-Pegasus-Name: a.txt\r\n");
    assert_eq!(http(port, &origin, "x").await.0, 403);
    let mac = post("a.txt").replace(&token, &"m".repeat(40));
    assert_eq!(http(port, &mac, "x").await.0, 403, "only a paired phone uploads");
    let stored = || std::fs::read_dir(&chat_dir).unwrap().count();
    assert_eq!(stored(), 2, "refused uploads leave nothing behind");

    {
        use tokio::io::AsyncWriteExt;
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(format!("{}Content-Length: 1000\r\n\r\npartial", post("cut.bin")).as_bytes()).await.unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while stored() < 3 && Instant::now() < deadline { tokio::time::sleep(Duration::from_millis(20)).await; }
        assert_eq!(stored(), 3, "the upload started");
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    while stored() > 2 && Instant::now() < deadline { tokio::time::sleep(Duration::from_millis(20)).await; }
    assert_eq!(stored(), 2, "a cut connection leaves nothing behind");
    let _ = std::fs::remove_dir_all(&state);
}
