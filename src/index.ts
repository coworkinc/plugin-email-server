import { definePlugin } from "@mailflare/plugin-sdk";

export default definePlugin({
	id: "email-server",
	version: "1.0.0",
	mailflare: ">=0.7.0",
	name: "Email server",
	capabilities: [],
});
