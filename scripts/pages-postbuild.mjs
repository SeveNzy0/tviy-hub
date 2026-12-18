// GitHub Pages has no SPA rewrites: serve index.html for unknown paths (/my-bookings, /payment/success).
import { copyFile, writeFile } from 'node:fs/promises';
await copyFile('dist/pages/index.html', 'dist/pages/404.html');
await writeFile('dist/pages/.nojekyll', '');
