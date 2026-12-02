# VPS Cloud Generator

Web app (Bahasa Indonesia) untuk membuat VPS dari browser:

- **Railway** — project + service dari image Ubuntu/Debian, OpenSSH terpasang
  otomatis, password root, dan TCP proxy untuk akses `ssh root@host -p port`.
- **Wokku Cloud** — app Debian + web terminal (ttyd) dari repo
  [wokku-vps-terminal](https://github.com/jinsool496/wokku-vps-terminal),
  password root lewat config var `ROOT_PASSWORD`.
- **Token** Railway/Wokku milik pengunjung disimpan hanya di localStorage
  browser pengunjung — server tidak menyimpan token apa pun.
- **Generator SSH Key** Ed25519 (via `ssh-keygen`), dengan opsi pasang
  public key langsung ke akun Wokku.

## Menjalankan

```bash
npm start          # node server.js, dengarkan $PORT (default 8080)
```

Atau build Dockerfile yang tersedia. Variabel lingkungan opsional:

| Nama | Default | Fungsi |
| --- | --- | --- |
| `PORT` | `8080` | Port HTTP server |
| `RAILWAY_API_URL` | `https://backboard.railway.com/graphql/v2` | Endpoint GraphQL Railway |
| `WOKKU_API_URL` | `https://wokku.cloud/api/v1` | Base URL REST API Wokku |
| `TERMINAL_REPO` | `jinsool496/wokku-vps-terminal` | Repo workload web terminal untuk VPS Wokku |

## API (semua POST JSON, balasan `{ok, ...}` / `{ok:false, error}`)

- `/api/verify` `{provider, token}` — verifikasi token Railway/Wokku.
- `/api/ssh-key/generate` `{label, wokku_token}` — buat keypair Ed25519,
  opsional upload public key ke Wokku (`POST /ssh_keys`).
- `/api/vps/create` `{provider, token, image, name, password}`.
- `/api/vps/list` `{provider, token}`.
- `/api/vps/delete` `{provider, token, id}`.
