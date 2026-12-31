/**
 * Write a release's version into every file that carries it.
 *
 *   node scripts/set-version.js <version> [last release tag]
 *
 * Runs twice per release from the same commit: before the images are built, so
 * they show the version they ship as, and in semantic-release, which commits the
 * result. Anything it changes must be listed in release.config.js under assets.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const [version, lastTag = ''] = process.argv.slice(2);

if (!/^\d+\.\d+\.\d+/.test(version || '')) {
    console.error('Usage: node scripts/set-version.js <version> [last release tag]');
    process.exit(1);
}

const run = (command, ...args) => execFileSync(command, args, { cwd: root, stdio: 'inherit' });

for (const project of ['api', 'ui/pantry-ui', 'rpi-kiosk/bridge']) {
    run('npm', 'version', version, '--prefix', project, '--no-git-tag-version', '--allow-same-version');
}

for (const name of ['environment.ts', 'environment.development.ts', 'environment.production.ts']) {
    const file = path.join(root, 'ui/pantry-ui/src/environments', name);
    const before = fs.readFileSync(file, 'utf8');
    if (!/appVersion: '.*'/.test(before)) throw new Error(`No appVersion in ${name}`);
    fs.writeFileSync(file, before.replace(/appVersion: '.*'/g, `appVersion: '${version}'`));
}

run('node', 'rpi-kiosk/scripts/bump-scale-version.js', lastTag);
