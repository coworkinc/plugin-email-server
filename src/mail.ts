import { defineMailConnector, getEmailAddress, type MailHost } from "@mailflare/plugin-sdk/mail";
import { buildMime, envelopeAddress } from "@mailflare/plugin-sdk/mime";
import { deliver } from "./deliver";
import { createKey, SELECTOR, sign, type DkimKey } from "./dkim";

/** One signing key per sender domain, made on first use and kept in object storage. */
async function signingKey(host: MailHost, domain: string): Promise<DkimKey> {
	const path = `email-server/dkim/${domain.toLowerCase()}.json`;
	const saved = await host.bucket.get(path);
	if (saved) return JSON.parse(await saved.text()) as DkimKey;
	const key = await createKey();
	await host.bucket.put(path, JSON.stringify(key));
	return key;
}

export default defineMailConnector<MailHost>({
	provider: "server",
	name: "Email server",
	description: "Send straight to the recipient's mail server (Docker only, outgoing port 25).",
	receives: false,
	sendAs: { methods: ["code"] },
	/** Password resets and other system mail; `SYSTEM_EMAIL_FROM` also works. */
	systemMail: { variable: "SERVER_SYSTEM_EMAIL_FROM" },
	env: [],
	settings: [],
	configure: async (host) => host,
	send: async (host, message) => {
		const sender = getEmailAddress(message.from);
		const domain = sender.slice(sender.lastIndexOf("@") + 1) || "mailflare.local";
		const messageId = message.headers?.["Message-ID"] ?? `<${crypto.randomUUID()}@${domain}>`;
		const recipients = [...message.to, ...(message.cc ?? []), ...(message.bcc ?? [])].map(envelopeAddress);
		await deliver(
			{ clientName: domain, from: envelopeAddress(message.from), to: [...new Set(recipients)], mime: await sign(buildMime(message, messageId), domain, await signingKey(host, domain)) },
			(options) => host.connect(options),
		);
		return { messageId };
	},
	sending: {
		remove: async () => undefined,
		check: async (host, domain) => {
			const key = await signingKey(host, domain.hostname);
			return { ok: true, detail: `Add a TXT record ${SELECTOR}._domainkey.${domain.hostname} with value: v=DKIM1; k=rsa; p=${key.publicKey}` };
		},
	},
	receiving: {
		setup: async () => undefined,
		view: async () => null,
		presence: async () => null,
		remove: async () => undefined,
	},
	routes: {},
	queries: {},
});
