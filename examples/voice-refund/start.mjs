import { fileURLToPath } from 'node:url';
import { startServers } from './src/server.mjs';

try {
  const { toolUrl, pageUrl } = await startServers({
    dir: fileURLToPath(new URL('.data', import.meta.url)),
    secret: process.env.VOICE_REFUND_SECRET,
    toolPort: Number(process.env.TOOL_PORT ?? 8787),
    pagePort: Number(process.env.PAGE_PORT ?? 8788),
  });
  console.log(`Decision page (keep private): ${pageUrl}`);
  console.log(`Voice agent tools (tunnel this one): ${toolUrl}`);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
