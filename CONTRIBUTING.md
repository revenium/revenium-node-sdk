# Contributing

Thank you for your interest in contributing to @revenium/middleware!

## Getting Started

1. Fork the repository and create a feature branch
2. Install dependencies: `npm install`
3. Make your changes following existing code patterns
4. Run tests: `npm test`
5. Build: `npm run build`
6. Submit a pull request with a clear description

## What to Contribute

- Bug fixes and improvements
- New provider integrations
- Documentation updates
- Test coverage improvements

## Development Setup

```bash
git clone https://github.com/YOUR-USERNAME/revenium-node-sdk.git
cd revenium-node-sdk

npm install

npm test

npm run build
```

## Code Guidelines

- Follow the existing TypeScript code style
- Use async/await for asynchronous operations
- Keep provider implementations consistent with existing patterns

## Pull Request Guidelines

- Keep changes focused and atomic
- Include tests for new functionality
- Update documentation if needed
- Ensure all tests pass before submitting
- Write clear commit messages

## Releasing

Releases are published to npm only by the `Publish` workflow (`.github/workflows/publish.yml`) in `revenium/revenium-node-sdk`. Do not run `npm publish` from a laptop.

1. Merge the release pull request, with the new `version` in `package.json` and its `CHANGELOG.md` entry, into `main` of `revenium/revenium-node-sdk`, and wait for CI to pass on the merge commit.
2. Push the tag `v<version>` on that merge commit, for example `git tag v2.4.0 <merge-commit> && git push origin v2.4.0`. Stop here: the workflow does the rest.

The workflow then:

- fails before building when the tag does not match `version` in `package.json`, when it points at a commit that is not on `main`, or when `package.json` declares runtime dependencies;
- installs with `npm ci`, builds, and packs the package once;
- scans the packed package and `package-lock.json` with the shared Revenium malware scan, and stops when the scan finds a threat or cannot finish, for example with outdated virus definitions;
- publishes to npm with trusted publishing, without a stored token, only when the package has the exact checksum the scan recorded as clean, so npm attaches provenance to it;
- creates the GitHub Release `v<version>` with the scan report `report.json` attached.

A version that npm already has cannot be published again, so a tag pushed after a manual `npm publish` fails at the upload.

A pull request that changes the workflow, and every manual run from the Actions tab, rehearses the build and the scan without publishing. A manual run with `inject_eicar` packs the harmless EICAR anti-virus test file into the package, and the scan must then fail.

The workflow depends on settings outside this repository:

- npm: `@revenium/middleware` has a trusted publisher for the organization `revenium`, the repository `revenium-node-sdk`, the workflow `publish.yml` and the environment `npm`, requires two-factor authentication, and disallows tokens. Renaming the workflow file or the environment makes npm refuse the upload.
- GitHub: `revenium/revenium-node-sdk` has an environment `npm` with required reviewers, limited to `v*` tags, and a ruleset that keeps `v*` tags from being moved or deleted.

## Questions?

- Check existing issues first
- For bugs: Create an issue with reproduction steps
- For questions: Email support@revenium.io

## Security

For security vulnerabilities, please follow our [Security Policy](SECURITY.md) - do not create public issues.

## License

By contributing, you agree your contributions will be licensed under the MIT License.
