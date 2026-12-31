import type { MailSocket, MailSocketOptions } from "@mailflare/plugin-sdk/mail";

const TIMEOUT_MS = 60_000;
const MAX_REPLY = 64 * 1024;
const DNS_URL = "https://cloudflare-dns.com/dns-query";

export type Connect = (options: MailSocketOptions) => Promise<MailSocket>;
export type Lookup = (name: string, type: "MX" | "A" | "AAAA") => Promise<string[]>;

/** A refusal that trying another server will not change. */
export class PermanentDeliveryError extends Error {}

const TYPE_CODE = { A: 1, MX: 15, AAAA: 28 };

export const lookupDns: Lookup = async (name, type) => {
	const response = await fetch(`${DNS_URL}?name=${encodeURIComponent(name)}&type=${type}`, {
		headers: { accept: "application/dns-json" },
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok) throw new Error(`DNS lookup for ${name} failed (${response.status})`);
	const body = (await response.json()) as { Status: number; Answer?: { type: number; data: string }[] };
	if (body.Status === 3) throw new PermanentDeliveryError(`The domain ${name} does not exist`);
	if (body.Status !== 0) throw new Error(`DNS lookup for ${name} failed (status ${body.Status})`);
	return (body.Answer ?? []).filter((answer) => answer.type === TYPE_CODE[type]).map((answer) => answer.data);
};

/** Recipient domains are user input, so never connect to an address inside our own network. */
function isPrivateAddress(address: string): boolean {
	if (address.includes(":")) return /^(::|f[cd]|fe[89ab])/i.test(address);
	const [a, b] = address.split(".").map(Number);
	return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168);
}

async function isPublicHost(host: string, lookup: Lookup): Promise<boolean> {
	if (!/^(?=.*[a-z])[a-z0-9_-]+(\.[a-z0-9_-]+)+$/i.test(host) || /\.(local|localhost|internal)$/i.test(host)) return false;
	const addresses = [...(await lookup(host, "A")), ...(await lookup(host, "AAAA"))];
	return addresses.length > 0 && !addresses.some(isPrivateAddress);
}

/** Mail servers for a domain, best first. A domain with no MX record takes mail itself (RFC 5321 5.1). */
export async function mailHosts(domain: string, lookup: Lookup): Promise<string[]> {
	const records = (await lookup(domain, "MX"))
		.map((data) => {
			const [priority, host = ""] = data.split(/\s+/);
			return { priority: Number(priority), host: host.replace(/\.$/, "") };
		})
		.sort((left, right) => left.priority - right.priority);
	if (!records.length) return [domain];
	const hosts = records.map((record) => record.host).filter(Boolean);
	if (!hosts.length) throw new PermanentDeliveryError(`${domain} does not accept mail`);
	return hosts;
}

async function deliverToHost(host: string, message: Message, connect: Connect): Promise<void> {
	let socket = await connect({ hostname: host, port: 25, tls: "starttls" });
	let reader = socket.readable.getReader();
	let writer = socket.writable.getWriter();
	let buffer = "";
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();

	const readLine = async (): Promise<string> => {
		while (!buffer.includes("\r\n")) {
			if (buffer.length > MAX_REPLY) throw new Error(`${host} sent a line that is too long`);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const result = await Promise.race([
				reader.read(),
				new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${host} did not answer in time`)), TIMEOUT_MS); }),
			]).finally(() => clearTimeout(timer));
			if (result.done) throw new Error(`${host} closed the connection`);
			buffer += decoder.decode(result.value, { stream: true });
		}
		const end = buffer.indexOf("\r\n");
		const line = buffer.slice(0, end);
		buffer = buffer.slice(end + 2);
		return line;
	};

	const expect = async (ok: number[], what: string): Promise<string[]> => {
		const lines: string[] = [];
		let line: string;
		do {
			line = await readLine();
			lines.push(line.slice(4));
			if (lines.length > 100) throw new Error(`${host} sent too long a reply`);
		} while (/^\d{3}-/.test(line));
		const code = Number(line.slice(0, 3));
		if (ok.includes(code)) return lines;
		const text = `${host} refused ${what}: ${code} ${lines.join(" ")}`;
		throw code >= 500 ? new PermanentDeliveryError(text) : new Error(text);
	};

	const command = async (text: string, ok: number[], what: string) => {
		await writer.write(encoder.encode(`${text}\r\n`));
		return expect(ok, what);
	};

	try {
		await expect([220], "the connection");
		const hello = await command(`EHLO ${message.clientName}`, [250], "EHLO");
		if (hello.some((line) => /^STARTTLS\b/i.test(line))) {
			await command("STARTTLS", [220], "STARTTLS");
			reader.releaseLock();
			writer.releaseLock();
			socket = socket.startTls();
			reader = socket.readable.getReader();
			writer = socket.writable.getWriter();
			buffer = "";
			await command(`EHLO ${message.clientName}`, [250], "EHLO");
		}
		await command(`MAIL FROM:<${message.from}>`, [250], "the sender");
		for (const recipient of message.to) await command(`RCPT TO:<${recipient}>`, [250, 251], recipient);
		await command("DATA", [354], "the message");
		const body = message.mime.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
		await writer.write(encoder.encode(`${body}${body.endsWith("\r\n") ? "" : "\r\n"}.\r\n`));
		await expect([250], "the message");
		await writer.write(encoder.encode("QUIT\r\n")).catch(() => undefined);
	} finally {
		await socket.close();
	}
}

export type Message = { clientName: string; from: string; to: string[]; mime: string };

/** Delivers to every recipient domain. One failing domain does not stop the others; all failures are reported. */
export async function deliver(message: Message, connect: Connect, lookup: Lookup = lookupDns): Promise<void> {
	const domains = new Map<string, string[]>();
	for (const address of [message.from, ...message.to]) {
		if (!/^[^\s<>@]+@[^\s<>@]+$/.test(address)) throw new PermanentDeliveryError(`Invalid email address: ${address}`);
	}
	for (const recipient of message.to) {
		const domain = recipient.slice(recipient.lastIndexOf("@") + 1).toLowerCase();
		domains.set(domain, [...(domains.get(domain) ?? []), recipient]);
	}

	const failures: string[] = [];
	for (const [domain, to] of domains) {
		let last = `No usable mail server for ${domain}`;
		let done = false;
		try {
			for (const host of await mailHosts(domain, lookup)) {
				try {
					if (!(await isPublicHost(host, lookup))) continue;
					await deliverToHost(host, { ...message, to }, connect);
					done = true;
					break;
				} catch (error) {
					if (error instanceof PermanentDeliveryError) throw error;
					last = error instanceof Error ? error.message : String(error);
				}
			}
		} catch (error) {
			last = error instanceof Error ? error.message : String(error);
		}
		if (!done) failures.push(last);
	}
	if (failures.length) throw new Error(`Delivery failed. ${failures.join("; ")}`);
}
