import { rmSync } from 'node:fs';

rmSync(new URL('.data', import.meta.url), { recursive: true, force: true });
console.log('Removed the sample orders, the record and the demo identity.');
