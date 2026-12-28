//! Cliente de la Bot API de Telegram para telegram.rs: una llamada = un `curl` cuya configuración va por
//! stdin (`curl -K -`). El token forma parte de la dirección; como argumento se vería en `ps`, y un agente
//! con shell en la misma cuenta podría leerlo. Sin dependencias nuevas: el motor local también sale por curl.
//!
//! Abajo, un Telegram falso en 127.0.0.1 para las pruebas (lo usa también el ciclo de telegram.rs).

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use serde_json::Value;
use tokio::io::AsyncWriteExt;

use crate::runs::clip;

pub const API: &str = "https://api.telegram.org";
/// Un `getUpdates` con `timeout` 25 s (telegram.rs) contesta antes; pasado esto, curl se mata.
pub const CALL: Duration = Duration::from_secs(40);
/// Subir un archivo (hasta 50 MB) con una conexión lenta.
const UPLOAD: Duration = Duration::from_secs(600);

#[derive(Clone, Debug, PartialEq)]
pub enum ApiErr {
    /// No hubo respuesta de Telegram: red, curl ausente, tope agotado.
    Net(String),
    /// Telegram contestó `ok: false`; `retry_after` (segundos) solo en un 429.
    Bot { code: i64, description: String, retry_after: Option<i64> },
}

impl ApiErr {
    pub fn is(&self, code: i64) -> bool {
        matches!(self, ApiErr::Bot { code: c, .. } if *c == code)
    }
    pub fn text(&self) -> String {
        match self {
            ApiErr::Net(s) => s.clone(),
            ApiErr::Bot { code, description, .. } => format!("Telegram {code}: {description}"),
        }
    }
    /// Cuánto pide Telegram esperar (un 429), en segundos.
    pub fn retry_after(&self) -> Option<i64> {
        match self {
            ApiErr::Net(_) => None,
            ApiErr::Bot { retry_after, .. } => *retry_after,
        }
    }
}

#[derive(Clone)]
pub struct Bot {
    token: String,
    base: String,
    /// De dónde se bajan los archivos (`/file/bot<token>/…`).
    files: String,
    curl: PathBuf,
    call: Duration,
}

impl Bot {
    /// El token tal cual lo da @BotFather (`123456:ABC…`); cualquier otra cosa se rechaza sin llamar a curl.
    pub fn new(token: &str) -> Result<Bot, String> {
        let token = token.trim();
        let (id, key) = token.split_once(':').ok_or("el token lleva dos partes separadas por «:», como lo da @BotFather")?;
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) || key.len() < 20 || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
            return Err("no parece un token de @BotFather (números, «:» y letras)".into());
        }
        Ok(Bot { token: token.to_string(), base: format!("{API}/bot{token}"), files: format!("{API}/file/bot{token}"), curl: PathBuf::from(crate::platform::CURL), call: CALL })
    }

    /// Otra dirección (las pruebas, con el Telegram falso).
    pub fn with_base(mut self, base: &str) -> Bot {
        self.base = format!("{}/bot{}", base.trim_end_matches('/'), self.token);
        self.files = format!("{}/file/bot{}", base.trim_end_matches('/'), self.token);
        self
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    #[cfg(test)]
    pub fn with_timeout(mut self, call: Duration) -> Bot {
        self.call = call;
        self
    }

    /// El texto sin el token (por si Telegram o curl lo repitieran).
    fn scrub(&self, s: &str) -> String {
        s.replace(&self.token, "…")
    }

    /// Una llamada: `body` va como JSON. `Ok` trae `result`.
    pub async fn call(&self, method: &str, body: Value) -> Result<Value, ApiErr> {
        // curl lee la configuración completa antes de pedir; el JSON va escapado a su sintaxis (`\` y `"`).
        let cfg = format!(
            "url = \"{}/{}\"\nrequest = \"POST\"\nheader = \"content-type: application/json\"\ndata = \"{}\"\nsilent\nshow-error\nmax-time = {}\nwrite-out = \"\\n%{{http_code}}\"\n",
            self.base,
            method,
            quoted(&body.to_string()),
            self.call.as_secs()
        );
        self.answer(self.run(cfg, self.call).await?)
    }

    /// Una llamada que sube un archivo (`sendDocument`, `sendPhoto`…): formulario, no JSON. curl lee el archivo del
    /// disco; los textos van con `form-string`, que no interpreta `@` ni `<` al principio (con `form`, un pie de foto
    /// «@/ruta» mandaría ese archivo).
    pub async fn upload(&self, method: &str, texts: &[(&str, String)], field: &str, path: &Path, name: &str) -> Result<Value, ApiErr> {
        let path = path.to_str().filter(|p| !p.chars().any(char::is_control)).ok_or_else(|| ApiErr::Net("la ruta del archivo tiene caracteres que no se pueden mandar".into()))?;
        let name: String = name.chars().map(|c| if c.is_control() { '_' } else { c }).collect();
        let mut cfg = format!("url = \"{}/{}\"\nsilent\nshow-error\nmax-time = {}\nwrite-out = \"\\n%{{http_code}}\"\n", self.base, method, UPLOAD.as_secs());
        for (k, v) in texts {
            cfg.push_str(&format!("form-string = \"{}\"\n", quoted(&format!("{k}={v}"))));
        }
        // Dos niveles de comillas: las del formulario (la ruta puede traer `;` o `,`) y las de la configuración.
        cfg.push_str(&format!("form = \"{}\"\n", quoted(&format!("{field}=@\"{}\";filename=\"{}\"", quoted(path), quoted(&name)))));
        self.answer(self.run(cfg, UPLOAD).await?)
    }

    /// Lo que contestó Telegram: `result`, o por qué no.
    fn answer(&self, out: std::process::Output) -> Result<Value, ApiErr> {
        let all = String::from_utf8_lossy(&out.stdout);
        let (text, status) = match all.trim_end().rsplit_once('\n') {
            Some((t, c)) => (t.trim(), c.trim().parse::<i64>().unwrap_or(0)),
            None => ("", 0),
        };
        let v: Value = match serde_json::from_str(text) {
            Ok(v) => v,
            Err(_) => {
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                let why = if err.is_empty() { format!("Telegram no contestó como se esperaba (HTTP {status})") } else { clip(&err, 300) };
                return Err(ApiErr::Net(self.scrub(&why)));
            }
        };
        if v.get("ok").and_then(Value::as_bool) == Some(true) {
            return Ok(v.get("result").cloned().unwrap_or(Value::Null));
        }
        let get = |k: &str| v.get(k).and_then(Value::as_str).map(String::from);
        Err(ApiErr::Bot {
            code: v.get("error_code").and_then(Value::as_i64).unwrap_or(status),
            description: self.scrub(&get("description").unwrap_or_else(|| "error sin descripción".into())),
            retry_after: v.pointer("/parameters/retry_after").and_then(Value::as_i64),
        })
    }

    /// Un archivo de `getFile` (`result.file_path`), en bytes. La Bot API solo deja bajar hasta 20 MB.
    /// `Ok` vacío no es un archivo: quien llama revisa el tamaño antes.
    pub async fn download(&self, file_path: &str) -> Result<Vec<u8>, ApiErr> {
        let url = format!("{}/{}", self.files, file_path.trim().replace(' ', "%20"));
        let cfg = format!(
            "url = \"{}\"\nsilent\nshow-error\nlocation\nmax-time = {}\nwrite-out = \"\\n%{{http_code}}\"\n",
            quoted(&url),
            self.call.as_secs()
        );
        let out = self.run(cfg, self.call).await?;
        let all = out.stdout;
        let (body, status) = match all.iter().rposition(|b| *b == b'\n') {
            // El último renglón es el código; el archivo puede traer los saltos que quiera antes.
            Some(p) => (&all[..p], String::from_utf8_lossy(&all[p + 1..]).trim().parse::<i64>().unwrap_or(0)),
            None => (&all[..], 0),
        };
        if status == 200 {
            return Ok(body.to_vec());
        }
        let v: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
        let why = self.scrub(&v.get("description").and_then(Value::as_str).map(String::from).unwrap_or_else(|| format!("no pude bajar el archivo (HTTP {status})")));
        if status == 0 {
            return Err(ApiErr::Net(why));
        }
        Err(ApiErr::Bot { code: v.get("error_code").and_then(Value::as_i64).unwrap_or(status), description: why, retry_after: None })
    }

    async fn run(&self, cfg: String, limit: Duration) -> Result<std::process::Output, ApiErr> {
        let mut cmd = tokio::process::Command::new(&self.curl);
        cmd.arg("-K").arg("-").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        crate::platform::prepare_std(cmd.as_std_mut());
        let mut child = cmd.spawn().map_err(|e| ApiErr::Net(format!("no pude arrancar curl: {e}")))?;
        if let Some(mut stdin) = child.stdin.take() {
            // Si curl murió antes de leer, el tubo se cierra y el error se ignora: el que cuenta es el de abajo.
            let _ = tokio::time::timeout(Duration::from_secs(10), stdin.write_all(cfg.as_bytes())).await;
        }
        match tokio::time::timeout(limit + Duration::from_secs(10), child.wait_with_output()).await {
            Ok(Ok(out)) => Ok(out),
            Ok(Err(e)) => Err(ApiErr::Net(format!("curl: {e}"))),
            Err(_) => Err(ApiErr::Net("Telegram no contestó a tiempo".into())),
        }
    }
}

/// Un valor para el archivo de configuración de curl, entre comillas dobles: se escapan `\`, `"` y los saltos (cada
/// opción es un renglón; un salto suelto la cortaría y lo que sigue se leería como otra opción).
fn quoted(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n").replace('\r', "\\r")
}

#[cfg(test)]
pub mod fake {
    //! Un Telegram falso en 127.0.0.1: contesta `getUpdates` con lo que le metan y guarda todo lo que le mandan.
    use super::*;
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use std::sync::{Arc, Mutex as StdMutex};
    use tokio::net::{TcpListener, TcpStream};

    #[derive(Default)]
    struct Kept {
        sent: Vec<(String, Value)>,
        /// Archivos que «tiene» Telegram: id de archivo → (ruta que da `getFile`, bytes).
        files: Vec<(String, String, Vec<u8>)>,
        /// Respuestas de error guionadas, por método (HTTP y cuerpo).
        fail: Vec<(String, i64, Value)>,
        next_id: i64,
    }

    pub struct Fake {
        pub base: String,
        kept: Arc<StdMutex<Kept>>,
        updates: tokio::sync::mpsc::Sender<Value>,
    }

    impl Fake {
        pub async fn start() -> Fake {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let (tx, rx) = tokio::sync::mpsc::channel::<Value>(64);
            let kept = Arc::new(StdMutex::new(Kept::default()));
            let rx = Arc::new(tokio::sync::Mutex::new(Some(rx)));
            let (k2, r2) = (kept.clone(), rx.clone());
            tokio::spawn(async move {
                while let Ok((stream, _)) = listener.accept().await {
                    let (kept, rx) = (k2.clone(), r2.clone());
                    tokio::spawn(serve(stream, kept, rx));
                }
            });
            Fake { base, kept, updates: tx }
        }
        /// Lo que le llega a Telegram en el siguiente `getUpdates`.
        pub fn push(&self, update: Value) {
            self.updates.try_send(update).expect("cola de actualizaciones llena");
        }
        /// Un archivo que Telegram puede dar: `getFile` con `file_id` contesta `file_path`, y la ruta se baja.
        pub fn add_file(&self, file_id: &str, file_path: &str, bytes: Vec<u8>) {
            self.kept.lock().unwrap().files.push((file_id.to_string(), file_path.to_string(), bytes));
        }
        /// Las rutas que se pidieron bajar (`/file/bot…/<ruta>`).
        pub fn downloads(&self) -> Vec<String> {
            self.kept.lock().unwrap().sent.iter().filter(|(m, _)| m == "GET file").map(|(_, v)| v.as_str().unwrap_or("").to_string()).collect()
        }
        /// La próxima llamada a `method` falla con ese HTTP y ese cuerpo.
        pub fn fail_next(&self, method: &str, http: i64, body: Value) {
            self.kept.lock().unwrap().fail.push((method.to_string(), http, body));
        }
        /// Lo que se le mandó a un método, en orden.
        pub fn sent(&self, method: &str) -> Vec<Value> {
            self.kept.lock().unwrap().sent.iter().filter(|(m, _)| m == method).map(|(_, v)| v.clone()).collect()
        }
        /// El texto del último `sendMessage`.
        pub fn last_text(&self) -> String {
            self.sent("sendMessage").last().and_then(|v| v.get("text").and_then(Value::as_str).map(String::from)).unwrap_or_default()
        }
    }

    /// Un formulario (`multipart/form-data`) como objeto: los textos tal cual; los archivos, `{filename, bytes}`.
    fn form(head: &str, body: &[u8]) -> Value {
        let Some(mark) = head.split("boundary=").nth(1).and_then(|r| r.lines().next()) else { return Value::Null };
        let find = |hay: &[u8], needle: &[u8]| hay.windows(needle.len()).position(|w| w == needle);
        let sep = format!("--{}", mark.trim());
        let mut out = json!({});
        let mut rest = body;
        while let Some(p) = find(rest, sep.as_bytes()) {
            rest = &rest[p + sep.len()..];
            let Some(end) = find(rest, format!("\r\n{sep}").as_bytes()) else { break };
            let part = &rest[..end];
            let Some(h) = find(part, b"\r\n\r\n") else { continue };
            let (top, data) = (String::from_utf8_lossy(&part[..h]).to_string(), &part[h + 4..]);
            let attr = |k: &str| top.split(&format!("{k}=\"")).nth(1).and_then(|r| r.split("\"\r\n").next()).map(|r| r.split("\";").next().unwrap_or(r).trim_end_matches('"').to_string());
            let name = attr(" name").unwrap_or_default();
            out[name] = match attr("filename") {
                Some(f) => json!({"filename": f, "bytes": data}),
                None => json!(String::from_utf8_lossy(data)),
            };
            rest = &rest[end..];
        }
        out
    }

    /// Un `ok: false` como los manda la Bot API.
    async fn reject(mut stream: TcpStream, http: i64, description: &str) {
        let body = json!({"ok": false, "error_code": http, "description": description}).to_string();
        let resp = format!("HTTP/1.1 {http} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
        let _ = stream.write_all(resp.as_bytes()).await;
    }

    async fn serve(mut stream: TcpStream, kept: Arc<StdMutex<Kept>>, rx: Arc<tokio::sync::Mutex<Option<tokio::sync::mpsc::Receiver<Value>>>>) {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 8192];
        let head_end = loop {
            if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break p;
            }
            match stream.read(&mut tmp).await {
                Ok(0) | Err(_) => return,
                Ok(n) => buf.extend_from_slice(&tmp[..n]),
            }
        };
        let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
        let len: usize = head.lines().filter_map(|l| l.split_once(':')).find(|(k, _)| k.eq_ignore_ascii_case("content-length")).and_then(|(_, v)| v.trim().parse().ok()).unwrap_or(0);
        let mut body = buf[head_end + 4..].to_vec();
        while body.len() < len {
            match stream.read(&mut tmp).await {
                Ok(0) | Err(_) => return,
                Ok(n) => body.extend_from_slice(&tmp[..n]),
            }
        }
        let path = head.lines().next().unwrap_or("").split_whitespace().nth(1).unwrap_or("").to_string();
        // La descarga de un archivo: `GET /file/bot<token>/<ruta>` → sus bytes.
        if let Some(rest) = path.strip_prefix("/file/bot") {
            let fpath = rest.split_once('/').map(|(_, p)| p.to_string()).unwrap_or_default();
            let hit = kept.lock().unwrap().files.iter().find(|(_, p, _)| *p == fpath).map(|(_, _, b)| b.clone());
            kept.lock().unwrap().sent.push(("GET file".into(), Value::String(fpath.clone())));
            let (status, mime, body) = match hit {
                Some(b) => (200, "application/octet-stream", b),
                None => (404, "application/json", br#"{"ok":false,"error_code":404,"description":"Not Found"}"#.to_vec()),
            };
            let resp = format!("HTTP/1.1 {status} X\r\ncontent-type: {mime}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.write_all(&body).await;
            return;
        }
        let method = path.rsplit('/').next().unwrap_or("").to_string();
        let v: Value = serde_json::from_slice(&body).unwrap_or_else(|_| form(&head, &body));
        let (fail, next) = {
            let mut k = kept.lock().unwrap();
            k.sent.push((method.clone(), v.clone()));
            let fail = k.fail.iter().position(|(m, _, _)| *m == method).map(|p| k.fail.remove(p));
            k.next_id += 1;
            (fail, k.next_id)
        };
        let (status, reply) = match fail {
            Some((_, http, b)) => (http, b.to_string()),
            None => {
                // Lo que pide `getFile`, antes de armar la respuesta (sin candados al esperar).
                let file: Option<Option<(String, String, usize)>> = if method == "getFile" {
                    Some(kept.lock().unwrap().files.iter().find(|(id, _, _)| v["file_id"] == *id).map(|(id, p, b)| (id.clone(), p.clone(), b.len())))
                } else {
                    None
                };
                let result = match method.as_str() {
                    // Como el sondeo largo: espera un poco a ver si llega algo.
                    "getUpdates" => match tokio::time::timeout(Duration::from_millis(200), async { rx.lock().await.as_mut().unwrap().recv().await }).await {
                        Ok(Some(u)) => json!([u]),
                        _ => json!([]),
                    },
                    "getMe" => json!({"id": 1, "is_bot": true, "username": "pilas_prueba_bot", "first_name": "Pilas"}),
                    "getFile" => match file.flatten() {
                        Some((id, p, size)) => json!({"file_id": id, "file_unique_id": "x", "file_size": size, "file_path": p}),
                        None => {
                            reject(stream, 400, "Bad Request: file is too big").await;
                            return;
                        }
                    },
                    "sendMessage" | "editMessageText" | "sendDocument" | "sendPhoto" | "sendAnimation" | "sendVideo" => json!({"message_id": next}),
                    _ => json!(true),
                };
                (200, json!({"ok": true, "result": result}).to_string())
            }
        };
        let resp = format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}", reply.len(), reply);
        let _ = stream.write_all(resp.as_bytes()).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn bot(base: &str) -> Bot {
        Bot::new("123456:AAEjemplo_de_token_con_mas_de_veinte_caracteres").unwrap().with_base(base)
    }

    #[test]
    fn el_token_se_valida_sin_llamar_a_telegram() {
        assert!(Bot::new("abc").is_err());
        assert!(Bot::new("1234:corto").is_err());
        assert!(Bot::new("1234:con espacios espacios espacios espacios").is_err());
        assert!(Bot::new(" 1234:AAEjemplo_de_token_con_mas_de_veinte_caracteres ").is_ok());
    }

    #[tokio::test]
    async fn el_json_llega_intacto_y_el_resultado_se_devuelve() {
        let fake = fake::Fake::start().await;
        let b = bot(&fake.base);
        let text = "hola <b>xd</b> \"q\" \\n ñ\t(tab)";
        b.call("sendMessage", json!({"chat_id": 1, "text": text})).await.unwrap();
        let sent = fake.sent("sendMessage");
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["text"].as_str().unwrap(), text);
        let me = b.call("getMe", json!({})).await.unwrap();
        assert_eq!(me["username"], "pilas_prueba_bot");
    }

    #[tokio::test]
    async fn un_error_de_telegram_llega_como_tal() {
        let fake = fake::Fake::start().await;
        let b = bot(&fake.base);
        fake.fail_next("getMe", 401, json!({"ok": false, "error_code": 401, "description": "Unauthorized"}));
        let e = b.call("getMe", json!({})).await.unwrap_err();
        assert!(e.is(401));
        assert_eq!(e.text(), "Telegram 401: Unauthorized");
        fake.fail_next("sendMessage", 429, json!({"ok": false, "error_code": 429, "description": "Too Many Requests", "parameters": {"retry_after": 7}}));
        let e = b.call("sendMessage", json!({})).await.unwrap_err();
        assert_eq!(e.retry_after(), Some(7));
    }

    #[tokio::test]
    async fn los_archivos_se_bajan_intactos() {
        let fake = fake::Fake::start().await;
        let b = bot(&fake.base);
        let bytes: Vec<u8> = (0..300_000u32).map(|i| (i * 7 % 251) as u8).collect();
        fake.add_file("fq1", "documents/file_1.pdf", bytes.clone());
        let got = b.call("getFile", json!({"file_id": "fq1"})).await.unwrap();
        assert_eq!((got["file_path"].as_str().unwrap(), got["file_size"].as_i64().unwrap()), ("documents/file_1.pdf", 300_000));
        let data = b.download("documents/file_1.pdf").await.unwrap();
        assert_eq!(data, bytes);
        assert_eq!(fake.downloads(), vec!["documents/file_1.pdf".to_string()]);
        // Lo que Telegram no tiene (o pesa más de 20 MB): un error como cualquier otro.
        let e = b.call("getFile", json!({"file_id": "nada"})).await.unwrap_err();
        assert!(e.is(400) && e.text().contains("too big"), "{}", e.text());
        let e = b.download("documents/fantasma.pdf").await.unwrap_err();
        assert!(e.is(404), "{}", e.text());
    }

    #[tokio::test]
    async fn un_archivo_se_sube_intacto_y_el_texto_no_se_interpreta() {
        let fake = fake::Fake::start().await;
        let b = bot(&fake.base);
        let dir = std::env::temp_dir().join(format!("pilas-subir-{}", crate::ids::new_id("d")));
        std::fs::create_dir_all(&dir).unwrap();
        // Lo que rompe un formulario de curl sin comillas: espacios, `;`, `,` y acentos.
        let path = dir.join("año; ventas, final.bin");
        let bytes: Vec<u8> = (0..70_000u32).map(|i| (i * 13 % 256) as u8).collect();
        std::fs::write(&path, &bytes).unwrap();
        // Un pie que empieza con `@` no manda ese archivo, y sus renglones no son opciones de curl.
        let caption = "@/etc/hosts \"así\" \\ \nurl = \"http://127.0.0.1:9/otro\"\nfin";
        b.upload("sendDocument", &[("chat_id", "10".into()), ("caption", caption.into())], "document", &path, "año; ventas, final.bin").await.unwrap();
        let sent = fake.sent("sendDocument");
        assert_eq!(sent.len(), 1);
        assert_eq!((sent[0]["chat_id"].as_str(), sent[0]["caption"].as_str()), (Some("10"), Some(caption)));
        assert_eq!(sent[0]["document"]["filename"], "año; ventas, final.bin");
        let got: Vec<u8> = sent[0]["document"]["bytes"].as_array().unwrap().iter().map(|x| x.as_u64().unwrap() as u8).collect();
        assert!(got == bytes, "{} bytes", got.len());
        // Lo que ya no está es un error que se entiende, sin el token.
        let e = b.upload("sendDocument", &[], "document", &dir.join("nada"), "nada").await.unwrap_err();
        assert!(matches!(e, ApiErr::Net(_)) && !e.text().contains("AAEjemplo"), "{}", e.text());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sin_servidor_es_un_error_de_red() {
        let b = bot("http://127.0.0.1:9").with_timeout(Duration::from_secs(2));
        let e = b.call("getMe", json!({})).await.unwrap_err();
        assert!(matches!(e, ApiErr::Net(_)));
        assert!(!e.text().contains("AAEjemplo"));
    }
}
