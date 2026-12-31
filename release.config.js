const releaseNotesGenerator = require('@semantic-release/release-notes-generator');

module.exports = {
    branches: [
        "main"
    ],
    plugins: [
        "@semantic-release/commit-analyzer",
        {
            generateNotes: async (pluginConfig, context) => {
                const notes = await releaseNotesGenerator.generateNotes(pluginConfig, context);
                const dockerUsername = process.env.DOCKERHUB_USERNAME;
                if (dockerUsername) {
                    return `${notes}\n\n### Docker Images\n- [API](https://hub.docker.com/r/${dockerUsername}/pantry-api)\n- [UI](https://hub.docker.com/r/${dockerUsername}/pantry-ui)\n- [Kiosk](https://hub.docker.com/r/${dockerUsername}/pantry-kiosk)`;
                }
                return notes;
            }
        },
        [
            "@semantic-release/exec",
            {
                // Tells release.yml what to build, before anything is published.
                "verifyReleaseCmd": "if [ -n \"$GITHUB_OUTPUT\" ]; then echo \"version=${nextRelease.version}\" >> \"$GITHUB_OUTPUT\"; fi",
                "prepareCmd": "node scripts/set-version.js ${nextRelease.version} ${lastRelease.gitTag}"
            }
        ],
        [
            "@semantic-release/git",
            {
                "assets": [
                    "api/package.json",
                    "api/package-lock.json",
                    "ui/pantry-ui/package.json",
                    "ui/pantry-ui/package-lock.json",
                    "ui/pantry-ui/src/environments/environment.ts",
                    "ui/pantry-ui/src/environments/environment.development.ts",
                    "ui/pantry-ui/src/environments/environment.production.ts",
                    "rpi-kiosk/bridge/package.json",
                    "rpi-kiosk/arduino/scale/scale.ino"
                ],
                "message": "chore(release): ${nextRelease.version} [skip ci]\n\n${nextRelease.notes}"
            }
        ],
        "@semantic-release/github"
    ]
};
