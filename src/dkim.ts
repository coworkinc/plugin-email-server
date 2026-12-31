/** DKIM signing (RFC 6376), rsa-sha256 with relaxed/relaxed canonicalization. */

export const SELECTOR = "mailflare";

const SIGNED = ["from", "to", "cc", "subject", "date", "message-id", "mime-version", "content-type"];
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

export type DkimKey = { privateKey: string; publicKey: string };

const encoder = new TextEncoder();
const toBase64 = (buffer: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)));
const fromBase64 = (value: string) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));

export async function createKey(): Promise<DkimKey> {
	const pair = (await crypto.subtle.generateKey({ ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"])) as CryptoKeyPair;
	return {
		privateKey: toBase64((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer),
		publicKey: toBase64((await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer),
	};
}

export function canonicalHeader(name: string, value: string): string {
	return `${name.toLowerCase()}:${value.replace(/\r\n(?=[ \t])/g, "").replace(/[ \t]+/g, " ").trim()}`;
}

export function canonicalBody(body: string): string {
	const text = body.replace(/[ \t]+/g, " ").replace(/ (?=\r\n|$)/g, "").replace(/(\r\n)*$/, "");
	return text ? `${text}\r\n` : "";
}

/** Returns the message, with CRLF line ends, behind its DKIM-Signature header. */
export async function sign(mime: string, domain: string, key: DkimKey): Promise<string> {
	const message = mime.replace(/\r?\n/g, "\r\n");
	const split = message.indexOf("\r\n\r\n");
	const headers = message.slice(0, split).split(/\r\n(?![ \t])/).map((line) => {
		const colon = line.indexOf(":");
		return { name: line.slice(0, colon).toLowerCase(), value: line.slice(colon + 1) };
	});
	const signed = SIGNED.flatMap((name) => headers.filter((header) => header.name === name).slice(0, 1));
	const bodyHash = toBase64(await crypto.subtle.digest("SHA-256", encoder.encode(canonicalBody(message.slice(split + 4)))));
	const signature = `v=1; a=rsa-sha256; c=relaxed/relaxed; d=${domain}; s=${SELECTOR}; t=${Math.floor(Date.now() / 1000)}; h=${signed.map((header) => header.name).join(":")}; bh=${bodyHash}; b=`;
	const data = [...signed.map((header) => canonicalHeader(header.name, header.value)), canonicalHeader("DKIM-Signature", signature)].join("\r\n");
	const imported = await crypto.subtle.importKey("pkcs8", fromBase64(key.privateKey), RSA, false, ["sign"]);
	const result = toBase64(await crypto.subtle.sign(RSA, imported, encoder.encode(data)));
	return `DKIM-Signature: ${signature}${result}\r\n${message}`;
}
