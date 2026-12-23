// Runs before `npm start` so a fresh clone needs exactly one command.
// Installs dependencies only when they are missing.
import { existsSync } from 'node:fs';
import { execSync } from 'node:child_process';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Node 22.13+ is required (found ${process.versions.node}).`);
  process.exit(1);
}

if (!existsSync(new URL('../node_modules/.package-lock.json', import.meta.url))) {
  console.log('First run: installing dependencies...');
  execSync('npm install --no-audit --no-fund', { stdio: 'inherit' });
}
