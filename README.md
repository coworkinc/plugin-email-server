# plugin-email-server

Email server: a [Mailflare](https://github.com/coworkinc/mailflare) plugin that sends mail straight to the
recipient's mail server, so no outside mail service or relay is needed.

> **For Docker installs only.** It does not work on Cloudflare Workers, which block port 25, or on Vercel.

Receiving is not part of this plugin: Mailflare's Docker image already receives mail itself. See
[Self-hosting with Docker](https://github.com/coworkinc/mailflare/blob/main/docs/deploy-docker.md).

## Before you start

Other mail providers accept your mail only if all of these are true:

- You own the domain you send from.
- Your server can connect out on port 25. Many hosts block it until you ask.
- Your server has a fixed IP address that is not on a block list. Home connections almost always are.
- That IP has reverse DNS (a PTR record) pointing to your server's name.
- The domain has the DKIM and SPF records below.

## Install

Mailflare 0.7.0 or newer. Add this entry to the `plugins` in `mailflare.config.json`, keeping the ones you have:

```json
{ "plugins": { "email-server": "1.0.0" } }
```

Then build from source and restart. The prebuilt image does not include this plugin.

```bash
docker compose up -d --build
```

## Set up

1. Mailflare's first-run setup asks for an outgoing mail setting. If you have no other mail server, put this
   placeholder in `.env.docker`: `SMTP_URL=smtp://unused.invalid:25`
2. In Mailflare, open the domain and choose **Email server** as its sending provider.
3. The same screen shows the DKIM record. Add it in your domain's DNS:
   - Type `TXT`, name `mailflare._domainkey`, value as shown.
4. Add an SPF record that allows your server, for example `TXT` on the domain: `v=spf1 ip4:203.0.113.10 -all`
5. Ask your host to set reverse DNS for that IP.

Password reset and other system mail use this provider too. `SYSTEM_EMAIL_FROM` chooses their sender.

## What it does

- Looks up the recipient domain's mail servers and tries them in order.
- Uses TLS when the server offers it.
- Signs each message (DKIM). The key is made on first use and kept in Mailflare's file storage.
- Refuses to connect to private or internal addresses.
- Reports a failed send as an error. The server log has the reason.

DNS lookups use Cloudflare's public resolver (`cloudflare-dns.com`).

## Not included yet

- No automatic retry. A temporary refusal (such as greylisting) fails the send.
- No bounce messages.
- If one recipient domain fails, sending again also delivers again to the domains that already got it.

## Development

Clone this repository into `extensions/plugin-email-server` of a Mailflare checkout (a folder with `.git` is
never replaced). Run the tests from Mailflare's folder with `npm test`.

## License

MIT
