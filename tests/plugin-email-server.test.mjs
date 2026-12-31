import assert from "node:assert/strict";
import test from "node:test";
import { createHash, createPublicKey, verify } from "node:crypto";
import { bundle, fakeSocket } from "../../../tests/helpers/plugin-bundle.mjs";

const { deliver, mailHosts, sign, createKey, canonicalHeader, canonicalBody } = await bundle("email-server", `
	export { deliver, mailHosts } from "./extensions/plugin-email-server/src/deliver.ts";
	export { sign, createKey, canonicalHeader, canonicalBody } from "./extensions/plugin-email-server/src/dkim.ts";
`);

function server({ rcpt = "250 ok" } = {}) {
	let inData = false;
	const fake = fakeSocket({
		greeting: "220 hi\r\n",
		respond(text) {
			if (inData) { inData = false; return "250 queued\r\n"; }
			if (text.startsWith("EHLO")) return "250-STARTTLS\r\n250 ok\r\n";
			if (text.startsWith("STARTTLS")) return "220 go\r\n";
			if (text.startsWith("DATA")) { inData = true; return "354 go\r\n"; }
			if (text.startsWith("RCPT")) return `${rcpt}\r\n`;
			return text.startsWith("QUIT") ? "" : "250 ok\r\n";
		},
	});
	return fake;
}
const lookup = (mx, address = "203.0.113.5") => async (name, type) => (type === "MX" ? mx : type === "A" ? [address] : []);
const message = { clientName: "a.com", from: "me@a.com", to: ["you@b.com"], mime: "Subject: hi\r\n\r\n.dot\r\n" };

test("MX records are tried by priority", async () => {
	assert.deepEqual(await mailHosts("b.com", lookup(["20 two.b.com.", "10 one.b.com."])), ["one.b.com", "two.b.com"]);
	assert.deepEqual(await mailHosts("b.com", lookup([])), ["b.com"]);
	await assert.rejects(mailHosts("b.com", lookup(["0 ."])), /does not accept mail/);
});

test("delivers over STARTTLS and escapes leading dots", async () => {
	const fake = server();
	await deliver(message, async () => fake.socket, lookup(["10 mx.b.com."]));
	assert.equal(fake.state.upgraded, 1);
	assert.ok(fake.sent.some((chunk) => chunk.includes("\r\n..dot\r\n")));
});

test("falls back to the next server", async () => {
	const fake = server();
	const tried = [];
	await deliver(message, async ({ hostname }) => {
		tried.push(hostname);
		if (hostname === "one.b.com") throw new Error("down");
		return fake.socket;
	}, lookup(["10 one.b.com.", "20 two.b.com."]));
	assert.deepEqual(tried, ["one.b.com", "two.b.com"]);
});

test("reports a refused recipient", async () => {
	const fake = server({ rcpt: "550 no such user" });
	await assert.rejects(deliver(message, async () => fake.socket, lookup(["10 mx.b.com."])), /550 no such user/);
});

test("never connects to a private address or takes a broken address", async () => {
	const connect = async () => assert.fail("connected");
	await assert.rejects(deliver(message, connect, lookup(["10 mx.b.com."], "192.168.1.2")), /No usable mail server/);
	await assert.rejects(deliver({ ...message, to: ["a@b.com>\r\nDATA"] }, connect, lookup([])), /Invalid email address/);
});

test("canonicalizes as RFC 6376 3.4.5 does", () => {
	assert.equal(canonicalHeader("A", " X"), "a:X");
	assert.equal(canonicalHeader("B ".trim(), " Y\t\r\n\tZ  "), "b:Y Z");
	assert.equal(canonicalBody(" C \r\nD \t E\r\n\r\n\r\n"), " C\r\nD E\r\n");
});

test("signature verifies with the published key", async () => {
	const key = await createKey();
	const signed = await sign("From: <me@a.com>\nTo: <you@b.com>\nSubject: hi\n\nbody\n", "a.com", key);
	const [line, ...rest] = signed.split("\r\n");
	const value = line.slice(line.indexOf(":") + 1);
	assert.match(value, /d=a\.com; s=mailflare;.*h=from:to:subject;/);
	assert.match(value, new RegExp(`bh=${createHash("sha256").update("body\r\n").digest("base64").replace(/\+/g, "\\+")};`));
	const at = value.indexOf(" b=") + 3;
	const data = [...rest.slice(0, 3).map((header) => canonicalHeader(header.split(":")[0], header.slice(header.indexOf(":") + 1))), canonicalHeader("dkim-signature", value.slice(0, at))].join("\r\n");
	const publicKey = createPublicKey({ key: Buffer.from(key.publicKey, "base64"), format: "der", type: "spki" });
	assert.ok(verify("sha256", Buffer.from(data), publicKey, Buffer.from(value.slice(at), "base64")));
});
