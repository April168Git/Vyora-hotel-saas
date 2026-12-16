import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const proxy = { '/api': process.env.API_URL ?? 'http://localhost:3000' };
// .trycloudflare.com = temporary link from start-windows-share.bat; PUBLIC_HOST = your own domain (public-host.txt)
const allowedHosts = ['.trycloudflare.com', ...(process.env.PUBLIC_HOST ? [process.env.PUBLIC_HOST] : [])];
export default defineConfig({ plugins: [react()], server: { proxy, allowedHosts }, preview: { proxy, allowedHosts } });
