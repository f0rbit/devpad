import cloudflare from "@astrojs/cloudflare";
import sitemap from "@astrojs/sitemap";
import solidJs from "@astrojs/solid-js";
import { defineConfig } from "astro/config";

const site = process.env.SITE_URL ?? "https://devpad.tools";
const api_proxy_target = process.env.API_PROXY_TARGET ?? "http://localhost:3001";

export default defineConfig({
	server: { port: process.env.PORT ? Number(process.env.PORT) : 3000 },
	site,
	output: "server",
	adapter: cloudflare({
		mode: "advanced",
		imageService: "passthrough",
		platformProxy: {
			enabled: true,
		},
	}),
	integrations: [
		solidJs(),
		sitemap({
			customPages: [`${site}/`, `${site}/project`, `${site}/todo`, `${site}/docs`],
		}),
	],
	vite: {
		server: {
			proxy: {
				"/api": {
					target: api_proxy_target,
					changeOrigin: true,
				},
				"/health": {
					target: api_proxy_target,
					changeOrigin: true,
				},
			},
		},
		build: {
			watch: false,
			chunkSizeWarningLimit: 3000,
			sourcemap: false,
		},
		resolve: {
			alias: {
				"@": "/src",
			},
		},
	},
});
